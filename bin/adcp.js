#!/usr/bin/env node

/**
 * AdCP CLI Tool
 *
 * Simple command-line utility to call AdCP agents directly
 *
 * Usage:
 *   adcp <protocol> <agent-url> <tool-name> [payload-json] [--auth token]
 *
 * Examples:
 *   adcp mcp https://agent.example.com/mcp get_products '{"brief":"coffee brands"}'
 *   adcp a2a https://agent.example.com list_creative_formats '{}' --auth your_token_here
 *   adcp mcp https://agent.example.com/mcp create_media_buy @payload.json --auth $AGENT_TOKEN
 */

// `--allow-http` is the CLI's single switch for local dev loops. The probe
// policy reads `ADCP_ALLOW_INTERNAL_PROBES` once at module load, so this MUST
// run before any `require('../dist/lib/...')` below — flipping it later has
// no effect on `isInternalProbesAllowed()` / `detectProtocol`'s SSRF gate.
if (process.argv.includes('--allow-http')) {
  process.env.ADCP_ALLOW_INTERNAL_PROBES = '1';
}

const { AdCPClient, detectProtocol, usesDeprecatedAssetsField } = require('../dist/lib/index.js');
const { readFileSync, statSync, openSync, fstatSync, readSync, closeSync, constants: fsConstants } = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const net = require('net');
const { randomBytes } = require('crypto');
const { spawn } = require('child_process');
const { AsyncWebhookHandler } = require('./adcp-async-handler.js');
const {
  getAgent,
  listAgents,
  isAlias,
  interactiveSetup,
  removeAgent,
  getConfigPath,
  saveAgent,
} = require('./adcp-config.js');
const { handleRegistryCommand } = require('./adcp-registry.js');
const { captureStdoutLogs, writeJsonOutput } = require('./adcp-json-stdout.js');
const { printStepHints, countHintsInResult } = require('./adcp-step-hints.js');
const {
  buildComplianceSummaryMarkdown,
  buildStoryboardSummaryMarkdown,
  writeSummaryFile,
  printSoftFailBlock,
  defaultComplianceTimeoutSeconds,
  escapeTerminalControlChars,
  formatJwtExpClaim,
  formatStepSkipLines,
  formatStepVerdictLines,
  formatStoryboardVerdictLines,
  isCoverageUnavailableStep,
  unverifiedSigningCoverage,
  parseRequestSigningFlags,
} = require('./adcp-storyboard-summary.js');

const { scheduleVersionCheck } = require('./adcp-version-check.js');
const {
  formatStoryboardResultsAsJUnit,
  routedStoryboardResultGroup,
} = require('../dist/lib/testing/storyboard/junit.js');
const { ADCP_VERSION, LIBRARY_VERSION } = require('../dist/lib/version.js');
const { sharedLegacyJsonSchemaValidator } = require('../dist/lib/protocols/mcp-schema-validator.js');
const { isAdcpVersionSupported } = require('../dist/lib/utils/adcp-version-config.js');
const { appendBuiltInVersionUnsupportedHint } = require('./adcp-version-unsupported-hint.js');
const { sandboxRunOptions } = require('./adcp-storyboard-sandbox.js');
const {
  createCLIOAuthProvider,
  hasValidOAuthTokens,
  clearOAuthTokens,
  getEffectiveAuthToken,
  createFileOAuthStorage,
  bindAgentStorage,
  NeedsAuthorizationError,
  exchangeClientCredentials,
  ensureClientCredentialsTokens,
  ClientCredentialsExchangeError,
  MissingEnvSecretError,
  toEnvSecretReference,
  discoverAuthorizationRequirements,
} = require('../dist/lib/auth/oauth/index.js');

// Test scenarios available
const TEST_SCENARIOS = [
  'health_check',
  'discovery',
  'create_media_buy',
  'full_sales_flow',
  'creative_sync',
  'creative_inline',
  'creative_flow',
  'signals_flow',
  'error_handling',
  'validation',
  'pricing_edge_cases',
  'temporal_validation',
  'behavior_analysis',
  'response_consistency',
  // v3 protocol scenarios
  'capability_discovery',
  'governance_property_lists',
  'governance_content_standards',
  'si_session_lifecycle',
  'si_availability',
  'campaign_governance',
  'campaign_governance_denied',
  'campaign_governance_conditions',
  'campaign_governance_delivery',
  'seller_governance_context',
];

// Built-in test agent aliases (shared between main CLI and test command)
// Note: These tokens are intentionally public for the AdCP test infrastructure.
// They provide rate-limited access to test agents for SDK development and examples.
const BUILT_IN_AGENTS = {
  'test-mcp': {
    url: 'https://test-agent.adcontextprotocol.org/mcp/',
    protocol: 'mcp',
    auth_token: '1v8tAhASaUYYp4odoQ1PnMpdqNaMiTrCRqYo9OJp6IQ',
    description: 'AdCP public test agent (MCP, with auth)',
  },
  'test-a2a': {
    url: 'https://test-agent.adcontextprotocol.org',
    protocol: 'a2a',
    auth_token: '1v8tAhASaUYYp4odoQ1PnMpdqNaMiTrCRqYo9OJp6IQ',
    description: 'AdCP public test agent (A2A, with auth)',
  },
  'test-no-auth': {
    url: 'https://test-agent.adcontextprotocol.org/mcp/',
    protocol: 'mcp',
    description: 'AdCP public test agent (MCP, no auth - demonstrates errors)',
  },
  'test-a2a-no-auth': {
    url: 'https://test-agent.adcontextprotocol.org',
    protocol: 'a2a',
    description: 'AdCP public test agent (A2A, no auth - demonstrates errors)',
  },
  creative: {
    url: 'https://creative.adcontextprotocol.org/mcp',
    protocol: 'mcp',
    description: 'Official AdCP creative agent (MCP only)',
  },
};

/**
 * Check formats for deprecated assets_required usage
 * Returns array of format IDs using the deprecated field
 */
function checkDeprecatedFormats(formats) {
  if (!formats || !Array.isArray(formats)) return [];

  return formats
    .filter(format => usesDeprecatedAssetsField(format))
    .map(format => format.format_id?.id || format.format_id || format.id || format.name || 'unknown');
}

// Headers the SDK manages itself or that fetch/undici normalize at send time.
// Set lowercase; comparisons must lower the candidate key. Splits the SDK's
// concerns from user routing context:
//   - auth/*: the bearer is owned by --auth (auth always wins).
//   - signature*: RFC 9421 covers these; the signing wrapper at
//     src/lib/protocols/a2a.ts:194-206 generates them per-request.
//   - hop-by-hop: managed by the HTTP runtime; user overrides cause subtle
//     framing bugs in MCP/A2A transports.
const RESERVED_AUTH_HEADER_KEYS = new Set([
  'authorization',
  'x-adcp-auth',
  // RFC 9421 — request-signing layer owns these.
  'signature',
  'signature-input',
  'signature-agent',
  'accept-signature',
  // Hop-by-hop / fetch-managed — overriding causes framing bugs.
  'content-type',
  'content-length',
  'host',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

// RFC 7230 token charset: alnum + !#$%&'*+-.^_`|~. Used for header field names.
const HEADER_NAME_TOKEN = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

/**
 * Parse repeatable --header / -H KEY=VALUE flags. Accepts:
 *   --header KEY=VALUE    --header=KEY=VALUE
 *   -H KEY=VALUE          (short form)
 *
 * Returns:
 *   { customHeaders, consumedTokens } where consumedTokens lists every arg
 *   that should be excluded from positional resolution (the flag tokens
 *   themselves and their KEY=VALUE values). Reserved keys (auth, signing,
 *   hop-by-hop) are dropped with a stderr warning — the SDK owns them.
 */
function parseHeaderFlags(args) {
  const customHeaders = {};
  const consumedTokens = new Set();

  const consumeKv = (raw, source) => {
    const eq = raw.indexOf('=');
    if (eq <= 0) {
      console.error(`ERROR: ${source} requires KEY=VALUE, got: ${raw}\n`);
      process.exit(2);
    }
    const key = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1);
    if (!key) {
      console.error(`ERROR: ${source} requires a non-empty header name\n`);
      process.exit(2);
    }
    // RFC 7230 §3.2.6: a token excludes whitespace and CTLs. Reject anything
    // outside that charset so `-H 'Foo: bar=value'` (key would be "Foo: bar")
    // and Unicode lookalikes like `-H 'Аuthorization=...'` (Cyrillic А) get
    // surfaced at parse time rather than smuggled to the wire.
    if (!HEADER_NAME_TOKEN.test(key)) {
      console.error(`ERROR: ${source} key '${key}' contains characters outside the RFC 7230 token charset\n`);
      process.exit(2);
    }
    // CR/LF/NUL in a header value is the classic header-splitting / request-
    // smuggling shape. undici rejects it at send time, but the CLI is the
    // right place to refuse — clearer error, no half-written config.
    if (/[\r\n\0]/.test(value)) {
      console.error(`ERROR: ${source} value for '${key}' contains CR, LF, or NUL\n`);
      process.exit(2);
    }
    if (RESERVED_AUTH_HEADER_KEYS.has(key.toLowerCase())) {
      console.error(`Warning: ignoring custom ${key} header — reserved for SDK auth/signing/transport.`);
      return;
    }
    customHeaders[key] = value;
  };

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '-H' || tok === '--header') {
      const val = args[i + 1];
      if (val === undefined || val.startsWith('--') || val === '-H') {
        console.error(`ERROR: ${tok} requires a KEY=VALUE pair\n`);
        process.exit(2);
      }
      consumedTokens.add(tok);
      consumedTokens.add(val);
      consumeKv(val, tok);
      i++;
    } else if (tok.startsWith('--header=')) {
      consumedTokens.add(tok);
      consumeKv(tok.slice('--header='.length), '--header');
    } else if (tok.startsWith('-H=')) {
      // Tolerate `-H=KEY=VALUE` even though the documented form is `-H KEY=VALUE`.
      consumedTokens.add(tok);
      consumeKv(tok.slice('-H='.length), '-H');
    }
  }

  return { customHeaders, consumedTokens };
}

/**
 * Merge saved per-agent headers with CLI-supplied headers. CLI wins on key
 * conflict so verify scripts can override one-off values without rewriting
 * the saved alias. Filters reserved keys case-insensitively from BOTH sides
 * so a hand-edited `~/.adcp/config.json` cannot smuggle an `authorization`
 * (lowercase) header that shadows the SDK-supplied `Authorization`.
 */
function mergeHeaders(savedHeaders, cliHeaders) {
  const merged = { ...(savedHeaders || {}), ...(cliHeaders || {}) };
  const filtered = {};
  for (const [key, value] of Object.entries(merged)) {
    if (RESERVED_AUTH_HEADER_KEYS.has(key.toLowerCase())) {
      console.error(`Warning: ignoring saved ${key} header — reserved for SDK auth/signing/transport.`);
      continue;
    }
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

/**
 * Parse `--auth-scheme bearer|basic`. Defaults to `bearer` (preserving the
 * pre-existing CLI contract where `--auth TOKEN` is always a bearer). When
 * the flag is absent, falls back to the `ADCP_AUTH_SCHEME` env var so CI
 * jobs can flip the scheme without rewriting their command line. Returns
 * `null` when neither the flag nor the env var supplied a value — callers
 * use that to defer to a saved alias's `auth_scheme`.
 */
function parseAuthSchemeFlag(args) {
  let value = null;
  let source = null;
  // Long-form: --auth-scheme VALUE
  const longIdx = args.indexOf('--auth-scheme');
  if (longIdx !== -1) {
    if (longIdx + 1 >= args.length || args[longIdx + 1].startsWith('--')) {
      console.error('ERROR: --auth-scheme requires a value (bearer|basic)\n');
      process.exit(2);
    }
    value = args[longIdx + 1];
    source = 'flag';
  }
  // Single-token form: --auth-scheme=VALUE. Security-reviewer L3 from PR #1719
  // flagged that the long-form path treats `--auth-scheme=basic` (no space) as
  // an unknown arg, which silently falls through to env-var lookup. Match the
  // other flags' equals-form by checking for the literal prefix explicitly.
  if (value === null) {
    const eqArg = args.find(a => a.startsWith('--auth-scheme='));
    if (eqArg) {
      value = eqArg.slice('--auth-scheme='.length);
      source = 'flag';
    }
  }
  if (value === null && process.env.ADCP_AUTH_SCHEME) {
    value = process.env.ADCP_AUTH_SCHEME;
    source = 'env';
  }
  if (value === null) return null;
  if (value !== 'bearer' && value !== 'basic') {
    // Name the source in the error so the operator knows whether to fix the
    // flag invocation or the environment variable.
    const sourceLabel = source === 'env' ? 'ADCP_AUTH_SCHEME env var' : '--auth-scheme';
    console.error(`ERROR: ${sourceLabel} must be 'bearer' or 'basic', got: ${value}\n`);
    process.exit(2);
  }
  return value;
}

function readFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length && !args[idx + 1].startsWith('--')) {
    return args[idx + 1];
  }
  const eqArg = args.find(a => a.startsWith(`${flag}=`));
  return eqArg ? eqArg.slice(flag.length + 1) : null;
}

function parseComplianceSelection(args) {
  const complianceVersion = readFlagValue(args, '--compliance-version');
  const complianceDir = readFlagValue(args, '--compliance-dir');
  const schemaRoot = readFlagValue(args, '--schema-root') || readFlagValue(args, '--validator-source');
  const hostedStableLineAlias = readFlagValue(args, '--hosted-stable-line-alias');
  return {
    complianceVersion,
    complianceDir,
    schemaRoot,
    hostedStableLineAlias,
    resolveOptions: {
      ...(complianceVersion && { version: complianceVersion }),
      ...(complianceDir && { complianceDir }),
      ...(schemaRoot && { schemaRoot }),
      ...(hostedStableLineAlias && { hostedStableLineAlias }),
    },
  };
}

/**
 * Warn when `ADCP_AUTH_SCHEME` was set in the environment but the resolved
 * scheme didn't end up applied (because no token / no credential resolved to
 * the request). The inverse case (token without scheme → silent bearer) is
 * the safe direction and gets no warning.
 *
 * Called once per top-level invocation, after auth resolution completes.
 * The check is purely advisory; it doesn't change behavior, just surfaces a
 * likely misconfiguration before the user wonders why their Basic gateway
 * keeps 401ing.
 */
function maybeWarnAuthSchemeIneffective(resolvedAuthToken, resolvedAuthScheme) {
  const envScheme = process.env.ADCP_AUTH_SCHEME;
  if (!envScheme) return;
  if (envScheme !== 'bearer' && envScheme !== 'basic') return; // parse error already exited
  // Effective: a token resolved AND the resolved scheme matches what the env
  // asked for. If we have no token, basic is meaningless; if we have a token
  // but the scheme resolved differently (e.g. saved alias overrode), the env
  // is no-op-shadowed and worth flagging.
  const effective = !!resolvedAuthToken && resolvedAuthScheme === envScheme;
  if (!effective) {
    console.error(
      `Warning: ADCP_AUTH_SCHEME=${envScheme} is set but did not apply ` +
        `(${!resolvedAuthToken ? 'no --auth / saved auth_token resolved' : `resolved scheme is '${resolvedAuthScheme}'`}). ` +
        `Pass --auth (or an alias with credentials) to use the env-supplied scheme.`
    );
  }
}

/**
 * Split a `user:pass` credential string and validate per RFC 7617:
 *   - userid must not contain `:` (a colon would decode ambiguously on the
 *     server, and undici/curl would mis-parse the cached header).
 *   - CR, LF, and non-printable ASCII are rejected — these are the same
 *     header-smuggling shapes parseHeaderFlags refuses on `-H` input.
 *
 * Returns `{ username, password }`. Exits 2 with a stderr message on any
 * validation failure so the failure mode matches the rest of the CLI's
 * argument validation (no half-encoded header reaches the wire).
 */
function decodeBasicCredentials(userpass, source = '--auth') {
  if (typeof userpass !== 'string' || userpass.length === 0) {
    console.error(`ERROR: ${source} value for basic auth must be 'user:pass' (got empty value)\n`);
    process.exit(2);
  }
  const colon = userpass.indexOf(':');
  if (colon === -1) {
    // Don't echo the credential itself — even a length leak is enough to help
    // someone reasoning about the value off-screen. The fix is the same
    // regardless of what they passed in.
    console.error(`ERROR: ${source} basic-auth credential must be in 'user:pass' form (no ':' found)\n`);
    process.exit(2);
  }
  const username = userpass.slice(0, colon);
  const password = userpass.slice(colon + 1);
  if (username.length === 0) {
    console.error(`ERROR: ${source} basic auth username must not be empty\n`);
    process.exit(2);
  }
  if (username.includes(':')) {
    // Impossible from a single-colon split, but kept as a defensive guard
    // in case a future refactor changes the split logic.
    console.error(`ERROR: ${source} basic auth username must not contain ':' (RFC 7617)\n`);
    process.exit(2);
  }
  const badChar = /[\r\n\0]|[^\x20-\x7E]/;
  if (badChar.test(username)) {
    console.error(`ERROR: ${source} basic auth username contains CR, LF, NUL, or non-printable ASCII\n`);
    process.exit(2);
  }
  if (badChar.test(password)) {
    console.error(`ERROR: ${source} basic auth password contains CR, LF, NUL, or non-printable ASCII\n`);
    process.exit(2);
  }
  return { username, password };
}

/**
 * Encode RFC 7617 `Authorization: Basic <base64(user:pass)>` from a validated
 * `{username, password}` pair. Caller MUST have run `decodeBasicCredentials`
 * first — this helper does not re-validate.
 */
function encodeBasicAuthHeader({ username, password }) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/**
 * Inject `Authorization: Basic <base64(user:pass)>` into the header map the
 * CLI hands to the SDK. Called AFTER `mergeHeaders()` runs so the
 * reserved-key filter doesn't strip the injected Authorization. The protocol
 * layer (`src/lib/protocols/mcp.ts` and `protocols/a2a.ts`) spreads
 * `customHeaders` BEFORE SDK-supplied Authorization, so this injected value
 * reaches the wire intact only when the caller has suppressed `auth_token`
 * (the bearer-path overrides Authorization in that case).
 *
 * **Invariant for future contributors**: this MUST be called after
 * `mergeHeaders()` and the bearer-path `auth_token` must be omitted when
 * `useBasicAuth` is true. Moving the injection inside `mergeHeaders()` would
 * silently drop the header (reserved-key filter is case-insensitive on
 * `authorization`). The test at
 * `test/lib/cli-auth-scheme.test.js:'wire test'` is the regression guard —
 * if a refactor moves the injection wrong, that test stops sending Basic.
 *
 * Returns the merged header bag (always defined, even if empty in).
 */
function injectBasicAuthHeader(mergedHeaders, userpass, source = '--auth') {
  const { username, password } = decodeBasicCredentials(userpass, source);
  return { ...(mergedHeaders || {}), Authorization: encodeBasicAuthHeader({ username, password }) };
}

/**
 * Extract human-readable protocol message from conversation
 */
function extractProtocolMessage(conversation, protocol) {
  if (!conversation || conversation.length === 0) return null;

  // Find the last agent response (don't mutate original array)
  const agentResponse = [...conversation].reverse().find(msg => msg.role === 'agent');
  if (!agentResponse || !agentResponse.content) return null;

  if (protocol === 'mcp') {
    // MCP: The content[].text contains the tool response (JSON stringified)
    // This IS the protocol message in MCP
    if (agentResponse.content.content && Array.isArray(agentResponse.content.content)) {
      const textContent = agentResponse.content.content.find(c => c.type === 'text');
      return textContent?.text || null;
    }
    if (agentResponse.content.text) {
      return agentResponse.content.text;
    }
  } else if (protocol === 'a2a') {
    // A2A: Extract human-readable message from task result
    // The message is nested in result.artifacts[0].parts[0].data.message
    const result = agentResponse.content.result;
    if (result && result.artifacts && result.artifacts.length > 0) {
      const artifact = result.artifacts[0];
      if (artifact.parts && artifact.parts.length > 0) {
        const data = artifact.parts[0].data;
        if (data && data.message) {
          return data.message;
        }
      }
    }
    // Fallback: check top-level status message
    if (result && result.status && result.status.message) {
      return result.status.message;
    }
  }

  return null;
}

/**
 * Display agent info - includes capabilities detection for v3.0
 */
async function displayAgentInfo(agentConfig, jsonOutput) {
  const client = new AdCPClient([agentConfig]);
  const agentClient = client.agent(agentConfig.id);
  const info = await agentClient.getAgentInfo();

  // Try to get capabilities (v3.0 feature detection)
  let capabilities = null;
  try {
    if (typeof agentClient.getCapabilities === 'function') {
      capabilities = await agentClient.getCapabilities();
    }
  } catch (e) {
    // Capabilities detection failed - continue without
  }

  if (jsonOutput) {
    // Include capabilities in JSON output
    const output = {
      ...info,
      ...(capabilities && { capabilities }),
    };
    await writeJsonOutput(output);
  } else {
    console.log(`\n📋 Agent Information\n`);
    console.log(`Name: ${info.name}`);
    if (info.description) {
      console.log(`Description: ${info.description}`);
    }
    console.log(`Protocol: ${info.protocol.toUpperCase()}`);
    console.log(`URL: ${info.url}`);

    // Display capabilities if available
    if (capabilities) {
      console.log(`\n🔧 Capabilities:\n`);
      console.log(`   AdCP Version: ${capabilities.version}${capabilities._synthetic ? ' (detected)' : ''}`);
      if (capabilities.protocols && capabilities.protocols.length > 0) {
        console.log(`   Supported Protocols: ${capabilities.protocols.join(', ')}`);
      }
      if (capabilities.features) {
        const features = [];
        if (capabilities.features.supportsCreativeAssignments) features.push('creative_assignments');
        if (capabilities.features.supportsRenders) features.push('renders');
        if (capabilities.features.supportsPropertyListFiltering) features.push('property_list_filtering');
        if (capabilities.features.supportsContentStandards) features.push('content_standards');
        if (features.length > 0) {
          console.log(`   v3.0 Features: ${features.join(', ')}`);
        }
      }
      if (capabilities.extensions && capabilities.extensions.length > 0) {
        console.log(`   Extensions: ${capabilities.extensions.join(', ')}`);
      }
    }

    console.log(`\nAvailable Tools (${info.tools.length}):\n`);

    if (info.tools.length === 0) {
      console.log('No tools found.');
    } else {
      info.tools.forEach((tool, i) => {
        console.log(`${i + 1}. ${tool.name}`);
        if (tool.description) {
          console.log(`   ${tool.description}`);
        }
        if (tool.parameters && tool.parameters.length > 0) {
          console.log(`   Parameters: ${tool.parameters.join(', ')}`);
        }
        console.log('');
      });
    }
  }
}

/**
 * Handle the 'test' subcommand for running agent test scenarios
 */
async function handleTestCommand(args) {
  // Handle --list-scenarios and --help
  if (args.includes('--list-scenarios') || args.includes('--help') || args.includes('-h') || args.length === 0) {
    console.log('\n📋 Available Test Scenarios:\n');
    const descriptions = {
      health_check: 'Basic connectivity check - verify agent responds',
      discovery: 'Test get_products, list_creative_formats, list_authorized_properties',
      create_media_buy: 'Discovery + create a test media buy (sandbox)',
      full_sales_flow: 'Full lifecycle: discovery → create → update → delivery',
      creative_sync: 'Test sync_creatives flow',
      creative_inline: 'Test inline creatives in create_media_buy',
      creative_flow: 'Creative agent: list_formats → build → preview',
      signals_flow: 'Signals agent: get_signals → activate',
      error_handling: 'Verify agent returns proper error responses',
      validation: 'Test schema validation (invalid inputs should be rejected)',
      pricing_edge_cases: 'Test auction vs fixed pricing, min spend, bid_price',
      temporal_validation: 'Test date/time ordering and format validation',
      behavior_analysis: 'Analyze agent behavior: auth, brief relevance, filtering',
      response_consistency: 'Check for schema errors, pagination bugs, data mismatches',
      // v3 protocol scenarios
      capability_discovery: 'Test get_adcp_capabilities and verify v3 protocol support',
      governance_property_lists: 'Test property list CRUD (create, get, update, delete)',
      governance_content_standards: 'Test content standards listing and calibration',
      si_session_lifecycle: 'Test full SI session: initiate → messages → terminate',
      si_availability: 'Quick check for SI offering availability',
      campaign_governance: 'Full governance lifecycle: sync_plans → check → execute → report',
      campaign_governance_denied: 'Denied flow: over-budget, unauthorized market',
      campaign_governance_conditions: 'Conditions flow: apply conditions → re-check',
      campaign_governance_delivery: 'Delivery monitoring with drift detection',
      seller_governance_context: 'Verify seller persists governance_context from media buy lifecycle',
    };

    for (const scenario of TEST_SCENARIOS) {
      console.log(`  ${scenario}`);
      if (descriptions[scenario]) {
        console.log(`    ${descriptions[scenario]}`);
      }
      console.log('');
    }
    console.log('Usage: adcp test <agent> [scenario] [options]\n');
    return;
  }

  // Parse options with bounds checking
  const authIndex = args.indexOf('--auth');
  let authToken = process.env.ADCP_AUTH_TOKEN;
  if (authIndex !== -1) {
    if (authIndex + 1 >= args.length || args[authIndex + 1].startsWith('--')) {
      console.error('ERROR: --auth requires a token value\n');
      process.exit(2);
    }
    authToken = args[authIndex + 1];
  }
  // `--auth-scheme bearer|basic` selects how `--auth` (or the saved alias's
  // auth_token) is sent. Default null → defer to saved alias's `auth_scheme`,
  // then fall back to `bearer`.
  const authScheme = parseAuthSchemeFlag(args);

  // adcp-client#1612: accept `--transport` as an alias for `--protocol`.
  // The original symptom report used `--transport a2a` (per A2A SDK
  // convention), which silently dropped through to auto-detect — auto-detect
  // returns 'mcp' for any URL whose well-known A2A card path doesn't 200,
  // so MCP discovery then ran against a non-MCP root URL and burned ~7 min.
  // Alias is non-breaking; explicit `--protocol` still wins on conflict.
  const protocolIndex = args.indexOf('--protocol');
  const transportIndex = args.indexOf('--transport');
  let protocolFlag = null;
  const flagIndex = protocolIndex !== -1 ? protocolIndex : transportIndex;
  const flagName = protocolIndex !== -1 ? '--protocol' : '--transport';
  if (flagIndex !== -1) {
    if (flagIndex + 1 >= args.length || args[flagIndex + 1].startsWith('--')) {
      console.error(`ERROR: ${flagName} requires a value (mcp or a2a)\n`);
      process.exit(2);
    }
    protocolFlag = args[flagIndex + 1];
  }

  const briefIndex = args.indexOf('--brief');
  let brief;
  if (briefIndex !== -1) {
    if (briefIndex + 1 >= args.length || args[briefIndex + 1].startsWith('--')) {
      console.error('ERROR: --brief requires a value\n');
      process.exit(2);
    }
    brief = args[briefIndex + 1];
  }

  const jsonOutput = args.includes('--json');
  const debug = args.includes('--debug') || process.env.ADCP_DEBUG === 'true';
  const dryRun = args.includes('--dry-run');
  const useOAuth = args.includes('--oauth');

  // Filter out flag arguments to find positional arguments
  const positionalArgs = args.filter(
    arg => !arg.startsWith('--') && arg !== authToken && arg !== authScheme && arg !== protocolFlag && arg !== brief
  );

  if (positionalArgs.length === 0) {
    console.error('ERROR: test command requires an agent alias or URL\n');
    console.error('Usage: adcp test <agent> [scenario] [options]');
    console.error('       adcp test --list-scenarios\n');
    process.exit(2);
  }

  const agentArg = positionalArgs[0];
  const scenario = positionalArgs[1] || 'discovery';

  // Validate scenario
  if (!TEST_SCENARIOS.includes(scenario)) {
    console.error(`ERROR: Unknown scenario '${scenario}'\n`);
    console.error('Available scenarios:');
    TEST_SCENARIOS.forEach(s => console.error(`  - ${s}`));
    console.error('\nUse: adcp test --list-scenarios for descriptions\n');
    process.exit(2);
  }

  // Validate protocol flag if provided
  if (protocolFlag && protocolFlag !== 'mcp' && protocolFlag !== 'a2a') {
    console.error(`ERROR: Invalid protocol '${protocolFlag}'. Must be 'mcp' or 'a2a'\n`);
    process.exit(2);
  }

  let agentUrl;
  let protocol = protocolFlag;
  let finalAuthToken = authToken;
  let finalAuthScheme = authScheme; // null = defer to alias's saved scheme
  let oauthTokens = null;

  // Resolve agent
  if (BUILT_IN_AGENTS[agentArg]) {
    const builtIn = BUILT_IN_AGENTS[agentArg];
    agentUrl = builtIn.url;
    protocol = protocol || builtIn.protocol;
    finalAuthToken = finalAuthToken || builtIn.auth_token;
  } else if (isAlias(agentArg)) {
    const savedAgent = getAgent(agentArg);
    agentUrl = savedAgent.url;
    protocol = protocol || savedAgent.protocol;
    finalAuthToken = finalAuthToken || getEffectiveAuthToken(savedAgent);
    if (finalAuthScheme === null && savedAgent.auth_scheme) {
      finalAuthScheme = savedAgent.auth_scheme;
    }
    if (savedAgent.oauth_client_credentials) {
      // Client credentials: tokens are refreshed inside `ProtocolClient.callTool`
      // via `ensureClientCredentialsTokens`. Surface cached tokens so the call
      // path has a warm start; the library persists any refresh via the
      // `bindAgentStorage` wiring below.
      oauthTokens = savedAgent.oauth_tokens;
    } else if (savedAgent.oauth_tokens) {
      if (hasValidOAuthTokens(savedAgent)) {
        oauthTokens = savedAgent.oauth_tokens;
      } else {
        if (debug) {
          console.error(
            `DEBUG: OAuth tokens expired for '${agentArg}', using ${finalAuthToken ? 'static token' : 'no auth'}`
          );
        }
        if (useOAuth) {
          // Only error on expired tokens if --oauth flag was explicitly passed
          if (jsonOutput) {
            await writeJsonOutput(
              JSON.stringify({
                success: false,
                error: 'OAuth tokens expired',
                message: `Run: adcp ${agentArg} --oauth to refresh`,
              })
            );
          } else {
            console.error(`⚠️  OAuth tokens for '${agentArg}' are expired.`);
            console.error(`Run: adcp ${agentArg} --oauth to refresh.\n`);
          }
          process.exit(2);
        }
      }
    }
  } else if (agentArg.startsWith('http://') || agentArg.startsWith('https://')) {
    agentUrl = agentArg;
    if (useOAuth && !jsonOutput) {
      console.error('⚠️  --oauth flag only works with saved agent aliases, not URLs.');
      console.error('   Save the agent first: adcp --save-auth <alias> <url> --oauth\n');
    }
  } else {
    console.error(`ERROR: '${agentArg}' is not a valid agent alias or URL\n`);
    console.error('Built-in aliases: test-mcp, test-a2a, creative');
    console.error(`Saved aliases: ${Object.keys(listAgents()).join(', ') || 'none'}\n`);
    process.exit(2);
  }

  // Auto-detect protocol if not specified
  if (!protocol) {
    if (!jsonOutput) {
      console.error('🔍 Auto-detecting protocol...');
    }
    try {
      protocol = await detectProtocol(agentUrl);
      if (!jsonOutput) {
        console.error(`✓ Detected protocol: ${protocol.toUpperCase()}\n`);
      }
    } catch (error) {
      console.error(`ERROR: Failed to detect protocol: ${error.message}\n`);
      console.error('Please specify protocol: --protocol mcp or --protocol a2a\n');
      process.exit(2);
    }
  }

  // Build test options. `buildResolvedAuthOption` handles the bearer/basic
  // split based on the resolved scheme (default: bearer).
  const testOptions = {
    protocol,
    brief,
    ...buildResolvedAuthOption({ resolvedAuth: finalAuthToken, resolvedAuthScheme: finalAuthScheme || 'bearer' }),
  };

  if (!jsonOutput) {
    console.log(`\n🧪 Running '${scenario}' tests against ${agentUrl}`);
    console.log(`   Protocol: ${protocol.toUpperCase()}`);
    console.log(`   Auth: ${oauthTokens ? 'oauth' : finalAuthToken ? 'configured' : 'none'}\n`);
  }

  // Import and run tests
  try {
    const {
      testAgent: runAgentTests,
      formatTestResults,
      formatTestResultsJSON,
    } = await import('../dist/lib/testing/agent-tester.js');

    // Silence default logger for cleaner output
    const { setAgentTesterLogger } = await import('../dist/lib/testing/client.js');
    if (!debug) {
      setAgentTesterLogger({
        info: () => {},
        error: () => {},
        warn: () => {},
        debug: () => {},
      });
    }

    const result = await runAgentTests(agentUrl, scenario, testOptions);

    if (jsonOutput) {
      await writeJsonOutput(formatTestResultsJSON(result));
    } else {
      console.log(formatTestResults(result));
    }

    // Clean up cached connections before exit
    const { closeMCPConnections } = await import('../dist/lib/protocols/mcp.js');
    await closeMCPConnections();

    // Exit with appropriate code
    process.exit(result.overall_passed ? 0 : 3);
  } catch (error) {
    // Clean up cached connections before exit
    try {
      const { closeMCPConnections } = await import('../dist/lib/protocols/mcp.js');
      await closeMCPConnections();
    } catch {
      /* ignore */
    }

    console.error(`\n❌ Test execution failed: ${error.message}`);
    if (debug) {
      console.error('\nStack trace:');
      console.error(error.stack);
    }
    process.exit(1);
  }
}

/**
 * Parse a JSON flag value — supports inline JSON or @file.json (read from file).
 */
function parseJsonFlag(flagName, value) {
  if (value.startsWith('@')) {
    const filePath = value.substring(1);
    if (!filePath) {
      console.error(`${flagName} requires a filename after @, e.g. ${flagName} @context.json`);
      process.exit(2);
    }
    let fileContent;
    try {
      fileContent = readFileSync(filePath, 'utf-8');
    } catch (e) {
      console.error(`Cannot read file for ${flagName}: ${e.message}`);
      process.exit(2);
    }
    try {
      return JSON.parse(fileContent);
    } catch (e) {
      console.error(`Invalid JSON in ${filePath} for ${flagName}: ${e.message}`);
      process.exit(2);
    }
  }
  try {
    return JSON.parse(value);
  } catch (e) {
    console.error(`Invalid JSON for ${flagName}: ${e.message}`);
    process.exit(2);
  }
}

function parseStringListFlag(flagName, value) {
  const parseValue = raw => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('@')) {
      const parsed = trimmed.startsWith('@') ? parseJsonFlag(flagName, trimmed) : JSON.parse(trimmed);
      if (!Array.isArray(parsed) || parsed.some(v => typeof v !== 'string')) {
        console.error(`${flagName} must be a JSON array of strings or a comma-separated string`);
        process.exit(2);
      }
      return parsed;
    }
    return trimmed
      .split(',')
      .map(v => v.trim())
      .filter(Boolean);
  };

  try {
    return parseValue(value);
  } catch (e) {
    console.error(`Invalid value for ${flagName}: ${e.message}`);
    process.exit(2);
  }
}

function closestFlag(input, known) {
  let best = null;
  let bestDist = Infinity;
  for (const flag of known) {
    const d = levenshtein(input, flag);
    if (d < bestDist) {
      bestDist = d;
      best = flag;
    }
  }
  // Only suggest if the edit distance is reasonable (at most ~30% of the flag length)
  return bestDist <= Math.max(2, Math.ceil(input.length * 0.3)) ? best : null;
}

function levenshtein(a, b) {
  const m = a.length,
    n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function parseAgentOptions(args) {
  const authIndex = args.indexOf('--auth');
  let authToken = process.env.ADCP_AUTH_TOKEN;
  if (authIndex !== -1 && authIndex + 1 < args.length && !args[authIndex + 1].startsWith('--')) {
    authToken = args[authIndex + 1];
  }
  // `--auth-scheme bearer|basic` selects the scheme used to send `--auth`.
  // Default (null) defers to the saved alias's `auth_scheme`, then to `bearer`.
  const authScheme = parseAuthSchemeFlag(args);

  // adcp-client#1612: accept `--transport` as an alias for `--protocol`.
  // See parseStorboardArgs for full rationale.
  const protocolIndex = args.indexOf('--protocol');
  const transportIndex = args.indexOf('--transport');
  let protocolFlag = null;
  const flagIndex = protocolIndex !== -1 ? protocolIndex : transportIndex;
  if (flagIndex !== -1 && flagIndex + 1 < args.length && !args[flagIndex + 1].startsWith('--')) {
    protocolFlag = args[flagIndex + 1];
  }

  const briefIndex = args.indexOf('--brief');
  let brief;
  if (briefIndex !== -1 && briefIndex + 1 < args.length && !args[briefIndex + 1].startsWith('--')) {
    brief = args[briefIndex + 1];
  }

  // Storyboard-specific flags with step-threaded state values.
  const contextIndex = args.indexOf('--context');
  let contextValue = null;
  if (contextIndex !== -1 && contextIndex + 1 < args.length && !args[contextIndex + 1].startsWith('--')) {
    contextValue = args[contextIndex + 1];
  }

  const contributionsIndex = args.indexOf('--contributions');
  let contributionsValue = null;
  if (
    contributionsIndex !== -1 &&
    contributionsIndex + 1 < args.length &&
    !args[contributionsIndex + 1].startsWith('--')
  ) {
    contributionsValue = args[contributionsIndex + 1];
  }

  const requestIndex = args.indexOf('--request');
  let requestValue = null;
  if (requestIndex !== -1 && requestIndex + 1 < args.length && !args[requestIndex + 1].startsWith('--')) {
    requestValue = args[requestIndex + 1];
  }

  // Assessment flags (--tracks, --storyboards, --platform-type, --timeout)
  const tracksIndex = args.indexOf('--tracks');
  let tracksValue = null;
  if (tracksIndex !== -1 && tracksIndex + 1 < args.length && !args[tracksIndex + 1].startsWith('--')) {
    tracksValue = args[tracksIndex + 1];
  }

  const storyboardsIndex = args.indexOf('--storyboards');
  let storyboardsValue = null;
  if (storyboardsIndex !== -1 && storyboardsIndex + 1 < args.length && !args[storyboardsIndex + 1].startsWith('--')) {
    storyboardsValue = args[storyboardsIndex + 1];
  }

  const { complianceVersion, complianceDir, schemaRoot, hostedStableLineAlias } = parseComplianceSelection(args);

  const platformTypeIndex = args.indexOf('--platform-type');
  let platformTypeValue = null;
  if (
    platformTypeIndex !== -1 &&
    platformTypeIndex + 1 < args.length &&
    !args[platformTypeIndex + 1].startsWith('--')
  ) {
    platformTypeValue = args[platformTypeIndex + 1];
  }

  const timeoutIndex = args.indexOf('--timeout');
  let timeoutValue = null;
  if (timeoutIndex !== -1 && timeoutIndex + 1 < args.length && !args[timeoutIndex + 1].startsWith('--')) {
    timeoutValue = args[timeoutIndex + 1];
  }

  // --multi-instance-strategy's value is captured here solely so it's excluded
  // from `positionalArgs`. The authoritative parse lives in
  // `extractMultiInstanceStrategy(args)` which validates the value and emits
  // error messages; keeping both in sync requires adding the string here when
  // the enum grows.
  const multiInstanceStrategyIndex = args.indexOf('--multi-instance-strategy');
  const multiInstanceStrategyValue =
    multiInstanceStrategyIndex !== -1 &&
    multiInstanceStrategyIndex + 1 < args.length &&
    !args[multiInstanceStrategyIndex + 1].startsWith('--')
      ? args[multiInstanceStrategyIndex + 1]
      : null;

  // --file PATH | --file=PATH: ad-hoc storyboard YAML (spec evolution workflow)
  const fileIndex = args.indexOf('--file');
  let file = null;
  if (fileIndex !== -1 && fileIndex + 1 < args.length && !args[fileIndex + 1].startsWith('--')) {
    file = args[fileIndex + 1];
  } else {
    const eqArg = args.find(a => a.startsWith('--file='));
    if (eqArg) file = eqArg.slice('--file='.length);
  }

  // --test-kit PATH | --test-kit=PATH: load a test-kit YAML so storyboard
  // steps with `auth.from_test_kit: true` or `$test_kit.<path>` references
  // resolve. Required for storyboards like `comply_controller_mode_gate`
  // that draw their bearer from a fixture rather than --auth.
  const testKitIndex = args.indexOf('--test-kit');
  let testKitPath = null;
  if (testKitIndex !== -1 && testKitIndex + 1 < args.length && !args[testKitIndex + 1].startsWith('--')) {
    testKitPath = args[testKitIndex + 1];
  } else {
    const eqArg = args.find(a => a.startsWith('--test-kit='));
    if (eqArg) testKitPath = eqArg.slice('--test-kit='.length);
  }

  const jsonOutput = args.includes('--json');
  const debug = args.includes('--debug') || process.env.ADCP_DEBUG === 'true';
  const dryRun = args.includes('--dry-run');
  const allowHttp = args.includes('--allow-http');
  // Migration escape hatch for compatibility harnesses that are testing
  // transport/version behavior against a known schema-invalid legacy seller.
  // Normal local compliance runs remain strict by default.
  const strictResponseSchemaValidation = !args.includes('--no-strict-response-schema-validation');
  // Direct storyboard runs can explicitly choose sandbox or production
  // routing. Leaving both flags absent preserves the historical wire shape.
  const sandbox = args.includes('--sandbox');
  const noSandbox = args.includes('--no-sandbox');
  if (sandbox && noSandbox) {
    console.error('Error: --sandbox and --no-sandbox are mutually exclusive.');
    process.exit(2);
  }

  // `--asserts-seeded-state` declares that the operator has provisioned
  // initial test state out-of-band (HTTP admin endpoint, pre-test script,
  // staging fixture). Storyboards declaring `requires: [seeded_state]`
  // run instead of skipping with `requirement_unmet`. The runner does
  // NOT verify the assertion; if state is not actually seeded, scenarios
  // fail naturally on first stateful step. Spec: adcp-client#1626.
  const assertsSeededState = args.includes('--asserts-seeded-state');
  const mediaBuyCompatibilityLossesIdx = args.indexOf('--media-buy-compat-losses');
  const mediaBuyCompatibilityLossesEqArg = args.find(arg => arg.startsWith('--media-buy-compat-losses='));
  const mediaBuyCompatibilityLossesValue =
    mediaBuyCompatibilityLossesIdx !== -1 &&
    mediaBuyCompatibilityLossesIdx + 1 < args.length &&
    !args[mediaBuyCompatibilityLossesIdx + 1].startsWith('--')
      ? args[mediaBuyCompatibilityLossesIdx + 1]
      : (mediaBuyCompatibilityLossesEqArg?.slice('--media-buy-compat-losses='.length) ?? null);
  const forceEstablishedMediaBuyLifecycle = args.includes('--force-established-media-buy-lifecycle');
  if (
    (mediaBuyCompatibilityLossesIdx !== -1 || mediaBuyCompatibilityLossesEqArg !== undefined) &&
    !args.includes('--media-buy-lifecycle-compat') &&
    !forceEstablishedMediaBuyLifecycle
  ) {
    console.error(
      'Error: --media-buy-compat-losses requires --media-buy-lifecycle-compat or --force-established-media-buy-lifecycle.'
    );
    process.exit(2);
  }
  const mediaBuyPrincipalScopeIdx = args.indexOf('--media-buy-principal-scope');
  const mediaBuyPrincipalScopeEqArg = args.find(arg => arg.startsWith('--media-buy-principal-scope='));
  const mediaBuyPrincipalScopeValue =
    mediaBuyPrincipalScopeIdx !== -1 &&
    mediaBuyPrincipalScopeIdx + 1 < args.length &&
    !args[mediaBuyPrincipalScopeIdx + 1].startsWith('--')
      ? args[mediaBuyPrincipalScopeIdx + 1]
      : (mediaBuyPrincipalScopeEqArg?.slice('--media-buy-principal-scope='.length) ?? null);
  if ((mediaBuyPrincipalScopeIdx !== -1 || mediaBuyPrincipalScopeEqArg !== undefined) && !mediaBuyPrincipalScopeValue) {
    console.error('Error: --media-buy-principal-scope requires a non-empty value.');
    process.exit(2);
  }
  const mediaBuyLifecycleCompatibility =
    args.includes('--media-buy-lifecycle-compat') || forceEstablishedMediaBuyLifecycle
      ? {
          preferredLifecycle: forceEstablishedMediaBuyLifecycle ? 'established' : 'auto',
          allowedLosses: mediaBuyCompatibilityLossesValue
            ? mediaBuyCompatibilityLossesValue
                .split(',')
                .map(value => value.trim())
                .filter(Boolean)
            : [],
          principalScope: mediaBuyPrincipalScopeValue || `adcp-cli-run-${randomBytes(16).toString('hex')}`,
        }
      : undefined;

  // Webhook-receiver flags are captured here solely so their values are excluded
  // from `positionalArgs`. The authoritative parse lives in
  // `extractWebhookReceiverOptions(args)` which validates and exits on error.
  const webhookReceiverIdx = args.indexOf('--webhook-receiver');
  const webhookReceiverModeValue =
    webhookReceiverIdx !== -1 && webhookReceiverIdx + 1 < args.length && !args[webhookReceiverIdx + 1].startsWith('--')
      ? args[webhookReceiverIdx + 1]
      : null;
  const webhookReceiverPortIdx = args.indexOf('--webhook-receiver-port');
  const webhookReceiverPortValue =
    webhookReceiverPortIdx !== -1 &&
    webhookReceiverPortIdx + 1 < args.length &&
    !args[webhookReceiverPortIdx + 1].startsWith('--')
      ? args[webhookReceiverPortIdx + 1]
      : null;
  const webhookReceiverHostIdx = args.indexOf('--webhook-receiver-host');
  const webhookReceiverHostValue =
    webhookReceiverHostIdx !== -1 &&
    webhookReceiverHostIdx + 1 < args.length &&
    !args[webhookReceiverHostIdx + 1].startsWith('--')
      ? args[webhookReceiverHostIdx + 1]
      : null;
  const webhookReceiverPublicUrlIdx = args.indexOf('--webhook-receiver-public-url');
  const webhookReceiverPublicUrlValue =
    webhookReceiverPublicUrlIdx !== -1 &&
    webhookReceiverPublicUrlIdx + 1 < args.length &&
    !args[webhookReceiverPublicUrlIdx + 1].startsWith('--')
      ? args[webhookReceiverPublicUrlIdx + 1]
      : null;
  const webhookReceiverTlsCertIdx = args.indexOf('--webhook-receiver-tls-cert');
  const webhookReceiverTlsCertValue =
    webhookReceiverTlsCertIdx !== -1 &&
    webhookReceiverTlsCertIdx + 1 < args.length &&
    !args[webhookReceiverTlsCertIdx + 1].startsWith('--')
      ? args[webhookReceiverTlsCertIdx + 1]
      : null;
  const webhookReceiverTlsKeyIdx = args.indexOf('--webhook-receiver-tls-key');
  const webhookReceiverTlsKeyValue =
    webhookReceiverTlsKeyIdx !== -1 &&
    webhookReceiverTlsKeyIdx + 1 < args.length &&
    !args[webhookReceiverTlsKeyIdx + 1].startsWith('--')
      ? args[webhookReceiverTlsKeyIdx + 1]
      : null;

  // --max-webhook-window-seconds SECONDS: cap every webhook observation window
  // at min(step window, SECONDS) for local and CI runs. Validated here so a bad
  // value exits 2 before any agent contact, including under --dry-run.
  const maxWebhookWindowFlagSet = args.some(
    arg => arg === '--max-webhook-window-seconds' || arg.startsWith('--max-webhook-window-seconds=')
  );
  const maxWebhookWindowValue = readFlagValue(args, '--max-webhook-window-seconds');
  let maxWebhookWindowSeconds;
  if (maxWebhookWindowFlagSet) {
    const parsed = Number(maxWebhookWindowValue);
    if (maxWebhookWindowValue === null || !/^(\d+(\.\d*)?|\.\d+)$/.test(maxWebhookWindowValue) || !(parsed > 0)) {
      console.error(
        `ERROR: --max-webhook-window-seconds must be a positive number of seconds, got: ${maxWebhookWindowValue ?? '(none)'}`
      );
      process.exit(2);
    }
    maxWebhookWindowSeconds = parsed;
  }

  const invariantsIdx = args.indexOf('--invariants');
  const invariantsValue =
    invariantsIdx !== -1 && invariantsIdx + 1 < args.length && !args[invariantsIdx + 1].startsWith('--')
      ? args[invariantsIdx + 1]
      : null;

  // Request-signing vector knobs are captured here solely so their values are
  // excluded from `positionalArgs`. The authoritative parse (validation +
  // error exits) lives in `extractRequestSigningOptions(args)`.
  const signingTransportValue = readFlagValue(args, '--signing-transport');
  const signingSkipVectorsValue = readFlagValue(args, '--signing-skip-vectors');
  const expectedFailuresValue = readFlagValue(args, '--expected-failures');
  const minPassedValue = readFlagValue(args, '--min-passed');

  const localAgentIdx = args.indexOf('--local-agent');
  const localAgentValue =
    localAgentIdx !== -1 && localAgentIdx + 1 < args.length && !args[localAgentIdx + 1].startsWith('--')
      ? args[localAgentIdx + 1]
      : null;

  const formatIdx = args.indexOf('--format');
  const formatValue =
    formatIdx !== -1 && formatIdx + 1 < args.length && !args[formatIdx + 1].startsWith('--')
      ? args[formatIdx + 1]
      : null;

  // --summary-output is parsed locally inside `runFullAssessment`, but its
  // value must be excluded from `positionalArgs` here so it doesn't
  // accidentally get treated as a storyboard ID.
  const summaryOutputIdx = args.indexOf('--summary-output');
  const summaryOutputValue =
    summaryOutputIdx !== -1 && summaryOutputIdx + 1 < args.length ? args[summaryOutputIdx + 1] : null;

  // --header / -H KEY=VALUE: arbitrary outbound HTTP headers. Repeatable.
  // Auth-conflicting keys are dropped here with a warning.
  const { customHeaders, consumedTokens: headerTokens } = parseHeaderFlags(args);

  // --summary-file [PATH]: write a Markdown run summary to a file after the run.
  // If present without a value, defaults to 'storyboard-result-summary.md'.
  // Auto-activates when $GITHUB_STEP_SUMMARY is set (GitHub Actions native job summary).
  const summaryFileIdx = args.indexOf('--summary-file');
  let summaryFileFlagValue = null;
  let summaryFile = null;
  let summaryFileExplicit = false;
  if (summaryFileIdx !== -1) {
    summaryFileExplicit = true;
    if (summaryFileIdx + 1 < args.length && !args[summaryFileIdx + 1].startsWith('--')) {
      summaryFileFlagValue = args[summaryFileIdx + 1];
      summaryFile = summaryFileFlagValue;
    } else {
      summaryFile = 'storyboard-result-summary.md';
    }
  } else if (process.env.GITHUB_STEP_SUMMARY) {
    summaryFile = process.env.GITHUB_STEP_SUMMARY;
  }

  // --soft-fail: exit 0 even when storyboards fail (replaces continue-on-error: true pattern).
  const softFail = args.includes('--soft-fail');

  // Filter out flags and their values to find positional args. The `--file=PATH`
  // form is already removed by the `startsWith('--')` check; only the
  // space-separated value needs explicit exclusion. Use explicit nullish check
  // so falsy-but-valid values (e.g. port "0") aren't dropped from the filter.
  const flagValues = [
    authToken,
    authScheme,
    protocolFlag,
    brief,
    contextValue,
    contributionsValue,
    requestValue,
    tracksValue,
    storyboardsValue,
    complianceVersion,
    complianceDir,
    schemaRoot,
    hostedStableLineAlias,
    platformTypeValue,
    timeoutValue,
    multiInstanceStrategyValue,
    webhookReceiverModeValue,
    webhookReceiverPortValue,
    webhookReceiverHostValue,
    webhookReceiverPublicUrlValue,
    webhookReceiverTlsCertValue,
    webhookReceiverTlsKeyValue,
    maxWebhookWindowValue,
    invariantsValue,
    signingTransportValue,
    signingSkipVectorsValue,
    expectedFailuresValue,
    minPassedValue,
    localAgentValue,
    formatValue,
    summaryOutputValue,
    mediaBuyCompatibilityLossesValue,
    mediaBuyPrincipalScopeValue,
    fileIndex !== -1 ? file : null,
    testKitIndex !== -1 ? testKitPath : null,
    summaryFileFlagValue,
  ].filter(v => v !== null && v !== undefined);
  // `-H` short form does NOT start with `--`, so we filter it (and its KEY=VALUE
  // payload) out of positionals via the explicit `headerTokens` set.
  const positionalArgs = args.filter(
    arg => !arg.startsWith('--') && !flagValues.includes(arg) && !headerTokens.has(arg)
  );

  return {
    authToken,
    authScheme,
    protocolFlag,
    brief,
    file,
    testKitPath,
    jsonOutput,
    debug,
    dryRun,
    allowHttp,
    strictResponseSchemaValidation,
    sandbox,
    noSandbox,
    assertsSeededState,
    mediaBuyLifecycleCompatibility,
    positionalArgs,
    localAgent: localAgentValue,
    format: formatValue,
    customHeaders,
    summaryFile,
    summaryFileExplicit,
    softFail,
    complianceVersion,
    complianceDir,
    schemaRoot,
    hostedStableLineAlias,
    maxWebhookWindowSeconds,
  };
}

/**
 * If `--oauth` appears in `args` and `agentArg` is a saved alias, ensure
 * the alias has valid OAuth tokens by running the browser flow when
 * needed. No-op when `--oauth` is absent.
 *
 * Mirrors the top-level CLI constraint: `--oauth` requires a saved alias.
 * Raw URLs get a friendly pointer to `--save-auth` instead of a silent pass.
 */
async function maybeRunInlineOAuth(agentArg, args, { jsonOutput } = {}) {
  if (!args.includes('--oauth')) return;
  if (!agentArg) return;

  if (isAlias(agentArg)) {
    const saved = getAgent(agentArg);
    if (!saved) return;
    try {
      await ensureOAuthTokensForAlias(agentArg, saved.url, {
        quiet: jsonOutput,
        allowHttp: args.includes('--allow-http'),
      });
    } catch (err) {
      const hint = `Run: adcp --save-auth ${agentArg} ${saved.url} --oauth to re-register`;
      if (jsonOutput) {
        await writeJsonOutput(
          JSON.stringify({
            success: false,
            error: 'oauth_flow_failed',
            alias: agentArg,
            message: err.message,
            hint,
          })
        );
      } else {
        console.error(`\n❌ OAuth failed for '${agentArg}': ${err.message}`);
        console.error(`   ${hint}\n`);
      }
      process.exit(1);
    }
    if (!jsonOutput) console.log('');
    return;
  }

  if (agentArg.startsWith('http://') || agentArg.startsWith('https://')) {
    // Raw URL + `--oauth` never fires the browser flow (no alias to persist
    // tokens under). Treat as a hard error under `--json` so CI jobs exit
    // non-zero instead of silently running and failing N minutes later on
    // a 401 from the storyboard runner.
    if (jsonOutput) {
      await writeJsonOutput(
        JSON.stringify({
          success: false,
          error: 'oauth_requires_alias',
          message: `--oauth requires a saved alias, not a raw URL. Save first: adcp --save-auth <alias> ${agentArg} --oauth`,
        })
      );
      process.exit(2);
    }
    console.error('⚠️  --oauth requires a saved agent alias, not a raw URL.');
    console.error(`   Save first: adcp --save-auth <alias> ${agentArg} --oauth\n`);
  }
}

/**
 * Run the interactive browser OAuth flow against `url` and persist the
 * resulting tokens under `alias`. Idempotent — returns early if the alias
 * already has valid tokens.
 *
 * Callers:
 *   - `adcp --save-auth <alias> <url> --oauth` (first-time setup)
 *   - `adcp storyboard run <alias> --oauth` (inline auth before a run)
 *   - any other subcommand that wants the same contract
 *
 * Only supports MCP — authorization-code OAuth is an MCP concept in AdCP.
 * A2A agents use static bearer tokens or client credentials.
 *
 * @returns The updated saved agent record (with oauth_tokens and oauth_client).
 */
async function ensureOAuthTokensForAlias(alias, url, { quiet = false, allowHttp = false } = {}) {
  const existing = getAgent(alias);
  if (existing && hasValidOAuthTokens(existing)) {
    if (!quiet) console.log(`Using saved OAuth tokens for '${alias}'.`);
    return existing;
  }

  // A fresh login starts a new PKCE leg and rediscovers the authorization server.
  const tempAgent = {
    id: alias,
    name: alias,
    agent_uri: url,
    protocol: 'mcp',
    ...(existing?.oauth_client && { oauth_client: existing.oauth_client }),
    ...(existing?.oauth_tokens && { oauth_tokens: existing.oauth_tokens }),
  };

  const { Client: MCPClient } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');

  const oauthProvider = createCLIOAuthProvider(tempAgent, { quiet, allowHttp });
  const mcpClient = new MCPClient(
    { name: 'adcp-cli', version: '1.0.0' },
    { jsonSchemaValidator: sharedLegacyJsonSchemaValidator }
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), { authProvider: oauthProvider });

  // Persist back to disk if the MCP SDK silently refreshed tokens during
  // connect/finishAuth — otherwise the refreshed access_token dies with
  // tempAgent and the next call burns a second refresh. Saves only when
  // something changed to avoid a needless write on the happy idempotent path.
  const persistIfChanged = () => {
    if (!tempAgent.oauth_tokens) return null;
    const same =
      existing?.oauth_tokens?.access_token === tempAgent.oauth_tokens.access_token &&
      existing?.oauth_tokens?.refresh_token === tempAgent.oauth_tokens.refresh_token;
    if (same) return existing;
    const merged = {
      ...(existing ?? {}),
      url,
      protocol: 'mcp',
      oauth_tokens: tempAgent.oauth_tokens,
      oauth_client: tempAgent.oauth_client ?? existing?.oauth_client,
    };
    saveAgent(alias, merged);
    return merged;
  };

  try {
    if (!quiet) console.log(`Authorizing '${alias}' via browser…`);
    try {
      await mcpClient.connect(transport);
      // Connected without needing OAuth — agent isn't gated. Persist in
      // case the SDK silently refreshed tokens during connect.
      const refreshed = persistIfChanged();
      if (!quiet) {
        console.log(
          refreshed && refreshed !== existing
            ? 'Server accepted refreshed OAuth tokens.'
            : 'Server did not require OAuth — no tokens saved.'
        );
      }
      return refreshed ?? existing ?? null;
    } catch (error) {
      if (!(error instanceof UnauthorizedError) && error.name !== 'UnauthorizedError') {
        throw error;
      }
      const code = await oauthProvider.waitForCallback();
      await transport.finishAuth(code);
      const merged = persistIfChanged();
      if (!quiet) console.log(`OAuth tokens saved to '${alias}'.`);
      return merged ?? existing ?? null;
    }
  } finally {
    await oauthProvider.cleanup().catch(() => {});
    await mcpClient.close().catch(() => {});
  }
}

/**
 * Build the `auth` option for the testing library from a resolved agent.
 * Single source of truth for CLI → lib auth handoff so every runner
 * (storyboard, step, fuzz, grade) uses the same precedence:
 *   client credentials > authorization-code OAuth > static bearer.
 */
function buildResolvedAuthOption({
  resolvedAuth,
  resolvedAuthScheme,
  resolvedOauthTokens,
  resolvedOauthClient,
  resolvedOauthClientCredentials,
}) {
  if (resolvedOauthClientCredentials) {
    return {
      auth: {
        type: 'oauth_client_credentials',
        credentials: resolvedOauthClientCredentials,
        ...(resolvedOauthTokens && { tokens: resolvedOauthTokens }),
      },
    };
  }
  if (resolvedOauthTokens) {
    return {
      auth: {
        type: 'oauth',
        tokens: resolvedOauthTokens,
        ...(resolvedOauthClient && { client: resolvedOauthClient }),
      },
    };
  }
  if (resolvedAuth) {
    if (resolvedAuthScheme === 'basic') {
      // `resolvedAuth` is the raw `user:pass` string (from `--auth` or the
      // saved alias's `auth_token`). Decode it here so both the storyboard
      // runner and `createTestClient` receive the `type: 'basic'` shape they
      // already know how to send (`src/lib/testing/storyboard/runner.ts:4176`
      // and `src/lib/testing/client.ts:155`). Most paths validated at
      // register/parse time already, so this is a second-line defense; the
      // source string names the alias-resolved origin so a malformed
      // hand-edited config surfaces with the right hint instead of "--auth".
      const { username, password } = decodeBasicCredentials(
        resolvedAuth,
        'resolved basic credential (saved alias or --auth)'
      );
      return { auth: { type: 'basic', username, password } };
    }
    return { auth: { type: 'bearer', token: resolvedAuth } };
  }
  return {};
}

/**
 * Resolve an agent argument (alias or URL) to
 * `{ agentUrl, protocol, authToken, oauthTokens, oauthClient, oauthClientCredentials, aliasId }`.
 *
 * Auth resolution order:
 *   1. Explicit --auth token from CLI (bearer)
 *   2. ADCP_AUTH_TOKEN env var
 *   3. Saved OAuth client credentials (if alias has them — library refreshes per call)
 *   4. Saved OAuth tokens (if alias has them — returned as-is; library refreshes on 401)
 *   5. Static auth_token from alias or built-in
 *   6. None
 *
 * Client-credentials refresh happens inside `ProtocolClient.callTool`, so this
 * function deliberately does NOT exchange — it just surfaces the saved
 * credentials so the caller can hand them to the testing/protocol layer.
 */
/**
 * Load a test-kit YAML file and return its parsed object. Throws on invalid
 * YAML or missing files. Used by `storyboard run --test-kit PATH` to feed
 * `options.test_kit` to the storyboard runner — storyboard steps with
 * `auth.from_test_kit: true` or `$test_kit.<path>` references read from it.
 */
function loadTestKitFile(testKitPath) {
  const fs = require('node:fs');
  const path = require('node:path');
  const resolved = path.resolve(testKitPath);
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Error(`failed to read test-kit at ${resolved} (${err?.code || 'filesystem error'}).`);
  }
  try {
    const { parse } = require('yaml');
    return parse(raw);
  } catch {
    throw new Error(`failed to parse test-kit at ${resolved} as YAML.`);
  }
}

class TestKitComplianceSelectionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'TestKitComplianceSelectionError';
    this.code = 'TEST_KIT_COMPLIANCE_VERSION_MISMATCH';
    this.details = details;
  }
}

function complianceVersionFromIndex(index, indexPath) {
  const declared = index?.adcp_version;
  const published = index?.published_version;
  const { resolveBundleKey } = require('../dist/lib/validation/schema-loader.js');
  const isConcreteVersion = value => {
    if (typeof value !== 'string' || value.length === 0 || value === 'latest') return false;
    try {
      resolveBundleKey(value);
      return true;
    } catch {
      return false;
    }
  };
  const concreteDeclared = isConcreteVersion(declared);
  const concretePublished = isConcreteVersion(published);
  if (concreteDeclared && concretePublished && declared !== published) {
    throw new TestKitComplianceSelectionError(
      `Compliance metadata at ${indexPath} disagrees internally: adcp_version is ${declared}, ` +
        `but published_version is ${published}. Refusing to select an ambiguous compliance line.`,
      { test_kit_index: indexPath, adcp_version: declared, published_version: published }
    );
  }
  if (concreteDeclared) return declared;
  if (concretePublished) return published;
  return null;
}

function readComplianceMetadata(complianceDir, resolveOptions = {}) {
  const fs = require('node:fs');
  const indexPath = path.join(path.resolve(complianceDir), 'index.json');
  if (!fs.existsSync(indexPath)) return null;
  let index;
  try {
    index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (err) {
    throw new TestKitComplianceSelectionError(`Failed to read compliance metadata at ${indexPath}: ${err.message}`, {
      test_kit_index: indexPath,
    });
  }
  const hasVersionMetadata = index?.adcp_version !== undefined || index?.published_version !== undefined;
  const looksLikeComplianceIndex =
    hasVersionMetadata ||
    index?.generated_at !== undefined ||
    Array.isArray(index?.universal) ||
    Array.isArray(index?.protocols) ||
    Array.isArray(index?.specialisms);
  if (!hasVersionMetadata) {
    if (!looksLikeComplianceIndex) return null;
    throw new TestKitComplianceSelectionError(
      `Compliance metadata at ${indexPath} is missing adcp_version and published_version. ` +
        `Refusing to run before the test-kit line is known.`,
      { test_kit_index: indexPath, adcp_version: null, published_version: null }
    );
  }
  let version = complianceVersionFromIndex(index, indexPath);
  if (!version) {
    try {
      const { loadComplianceIndex } = require('../dist/lib/testing/storyboard/index.js');
      version = loadComplianceIndex({
        complianceDir: path.dirname(indexPath),
        ...(resolveOptions.schemaRoot && { schemaRoot: resolveOptions.schemaRoot }),
      }).adcp_version;
    } catch (err) {
      throw new TestKitComplianceSelectionError(
        `Unable to resolve a concrete compliance version from ${indexPath}: ${err.message}`,
        {
          test_kit_index: indexPath,
          adcp_version: index?.adcp_version ?? null,
          published_version: index?.published_version ?? null,
          ...(resolveOptions.schemaRoot && { schema_root: path.resolve(resolveOptions.schemaRoot) }),
        }
      );
    }
  }
  return version ? { version, complianceDir: path.dirname(indexPath), indexPath } : null;
}

function findTestKitComplianceMetadata(testKitPath, resolveOptions = {}) {
  const fs = require('node:fs');
  const resolved = fs.realpathSync(testKitPath);
  let current = path.dirname(resolved);
  while (true) {
    const metadata = readComplianceMetadata(current, resolveOptions);
    if (metadata) return metadata;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function prepareTestKitComplianceSelection(args, opts) {
  if (!opts.testKitPath) return { args, opts };

  const resolvedTestKitPath = path.resolve(opts.testKitPath);
  const loadedTestKit = loadTestKitFile(resolvedTestKitPath);
  const testKitMetadata = findTestKitComplianceMetadata(resolvedTestKitPath, opts);
  if (!testKitMetadata) return { args, opts: { ...opts, loadedTestKit } };

  const explicitVersion = opts.complianceVersion;
  if (explicitVersion && explicitVersion !== testKitMetadata.version) {
    throw new TestKitComplianceSelectionError(
      `--test-kit at ${resolvedTestKitPath} targets AdCP ${testKitMetadata.version} ` +
        `(metadata: ${testKitMetadata.indexPath}), but --compliance-version ${explicitVersion} was specified. ` +
        `Drop --compliance-version to auto-select the test-kit line, or select matching inputs.`,
      {
        test_kit_path: resolvedTestKitPath,
        test_kit_index: testKitMetadata.indexPath,
        test_kit_version: testKitMetadata.version,
        compliance_version: explicitVersion,
        compliance_version_source: '--compliance-version',
      }
    );
  }

  if (opts.complianceDir) {
    const selectedMetadata = readComplianceMetadata(opts.complianceDir, opts);
    if (!selectedMetadata) {
      throw new TestKitComplianceSelectionError(
        `--compliance-dir ${path.resolve(opts.complianceDir)} has no index.json with resolvable ` +
          `adcp_version or published_version metadata. Refusing to run before the active storyboard line is known.`,
        {
          test_kit_path: resolvedTestKitPath,
          test_kit_index: testKitMetadata.indexPath,
          test_kit_version: testKitMetadata.version,
          compliance_dir: path.resolve(opts.complianceDir),
          compliance_version_source: '--compliance-dir',
        }
      );
    }
    if (selectedMetadata.version !== testKitMetadata.version) {
      throw new TestKitComplianceSelectionError(
        `--test-kit at ${resolvedTestKitPath} targets AdCP ${testKitMetadata.version} ` +
          `(metadata: ${testKitMetadata.indexPath}), but --compliance-dir ${path.resolve(opts.complianceDir)} ` +
          `targets AdCP ${selectedMetadata.version} (metadata: ${selectedMetadata.indexPath}). ` +
          `Select a compliance directory from the same published line.`,
        {
          test_kit_path: resolvedTestKitPath,
          test_kit_index: testKitMetadata.indexPath,
          test_kit_version: testKitMetadata.version,
          compliance_dir: path.resolve(opts.complianceDir),
          compliance_index: selectedMetadata.indexPath,
          compliance_version: selectedMetadata.version,
          compliance_version_source: '--compliance-dir',
        }
      );
    }
  }

  const inferredVersion = explicitVersion || testKitMetadata.version;
  const inferredComplianceDir = opts.complianceDir || testKitMetadata.complianceDir;
  const resolvedArgs = [...args];
  if (!explicitVersion) resolvedArgs.push('--compliance-version', inferredVersion);
  if (!opts.complianceDir) resolvedArgs.push('--compliance-dir', inferredComplianceDir);

  return {
    args: resolvedArgs,
    opts: {
      ...opts,
      loadedTestKit,
      complianceVersion: inferredVersion,
      complianceDir: inferredComplianceDir,
      testKitComplianceVersion: testKitMetadata.version,
      testKitComplianceIndex: testKitMetadata.indexPath,
    },
  };
}

async function exitTestKitSelectionError(error, jsonOutput) {
  const message = error instanceof Error ? error.message : String(error);
  const code = error?.code || 'TEST_KIT_LOAD_FAILED';
  const details = error?.details || {};
  if (jsonOutput) {
    await writeJsonOutput(JSON.stringify({ success: false, error: { code, message, ...details } }));
  } else {
    console.error(`ERROR: ${message}`);
  }
  process.exit(2);
}

async function resolveAgent(agentArg, authToken, protocolFlag, jsonOutput, authScheme = null) {
  let agentUrl;
  let protocol = protocolFlag;
  let finalAuthToken = authToken;
  let finalAuthScheme = authScheme; // Explicit CLI flag wins; null = defer.
  let oauthTokens;
  let oauthClient;
  let oauthClientCredentials;
  let savedHeaders;
  let aliasId;

  if (BUILT_IN_AGENTS[agentArg]) {
    const builtIn = BUILT_IN_AGENTS[agentArg];
    agentUrl = builtIn.url;
    protocol = protocol || builtIn.protocol;
    finalAuthToken = finalAuthToken || builtIn.auth_token;
    // Built-ins are bearer-only — no basic-auth gateway in front of them.
    if (finalAuthScheme === null) finalAuthScheme = 'bearer';
  } else if (isAlias(agentArg)) {
    const savedAgent = getAgent(agentArg);
    agentUrl = savedAgent.url;
    protocol = protocol || savedAgent.protocol;
    aliasId = agentArg;
    if (savedAgent.oauth_client_credentials) {
      oauthClientCredentials = savedAgent.oauth_client_credentials;
      oauthTokens = savedAgent.oauth_tokens;
    } else if (savedAgent.oauth_tokens) {
      oauthTokens = savedAgent.oauth_tokens;
      oauthClient = savedAgent.oauth_client;
    }
    finalAuthToken = finalAuthToken || getEffectiveAuthToken(savedAgent);
    if (finalAuthScheme === null && savedAgent.auth_scheme) {
      finalAuthScheme = savedAgent.auth_scheme;
    }
    if (savedAgent.headers && Object.keys(savedAgent.headers).length > 0) {
      savedHeaders = { ...savedAgent.headers };
    }
  } else if (agentArg.startsWith('http://') || agentArg.startsWith('https://')) {
    agentUrl = agentArg;
  } else {
    console.error(`ERROR: '${agentArg}' is not a valid agent alias or URL\n`);
    console.error('Built-in aliases: test-mcp, test-a2a, creative');
    console.error(`Saved aliases: ${Object.keys(listAgents()).join(', ') || 'none'}\n`);
    process.exit(2);
  }

  // Auto-detect protocol if not specified
  if (!protocol) {
    if (!jsonOutput) console.error('Auto-detecting protocol...');
    try {
      protocol = await detectProtocol(agentUrl);
      if (!jsonOutput) console.error(`Detected protocol: ${protocol.toUpperCase()}\n`);
    } catch (error) {
      console.error(`ERROR: Failed to detect protocol: ${error.message}\n`);
      process.exit(2);
    }
  }

  return {
    agentUrl,
    protocol,
    authToken: finalAuthToken,
    // Default to 'bearer' so callers can compare without null-checking. The
    // distinction between an explicit `bearer` and an absent flag is only
    // meaningful during alias resolution above — once we've returned, the
    // scheme has been resolved.
    authScheme: finalAuthScheme || 'bearer',
    oauthTokens,
    oauthClient,
    oauthClientCredentials,
    savedHeaders,
    aliasId,
  };
}

async function handleMockServerCommand(args) {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(`
Mock upstream-platform server (compliance fixture)

USAGE:
  adcp mock-server <specialism> [--port N] [--api-key KEY]

ARGUMENTS:
  <specialism>       Which upstream platform shape to boot. Supported:
                       signal-marketplace   CDP/DMP-shaped audience marketplace
                                            (LiveRamp/Lotame/Oracle Data Cloud
                                            family). Multi-operator API key
                                            pattern; X-Operator-Id required.
                       creative-template    Celtra/Innovid-shaped creative
                                            platform with async renders.
                                            Workspace-scoped paths; multi-stage
                                            polling (queued → running → complete).
                       sales-social         TikTok/Meta-shaped social platform
                                            with OAuth 2.0 client_credentials,
                                            sync_audiences (hashed-PII upload),
                                            and CAPI / Conversion API ingestion.
                       sales-guaranteed     GAM/FreeWheel-shaped guaranteed-sales
                                            platform with multi-step order
                                            approval state machine, async IO
                                            signing tasks, inventory-list
                                            targeting, and CAPI for delivery
                                            validation.
                       sponsored-intelligence
                                            Brand-agent platform (Salesforce
                                            Agentforce / OpenAI Assistants
                                            shaped) with conversational
                                            offerings, stateful session
                                            transcripts, and ACP transaction
                                            handoff. Adapter wraps it to
                                            expose si_get_offering /
                                            si_initiate_session /
                                            si_send_message /
                                            si_terminate_session.

OPTIONS:
  --port N           Listen port. Default: 4500.
  --api-key KEY      Override the static bearer credential. Only applies to
                     specialisms with static-bearer auth (signal-marketplace,
                     creative-template, sponsored-intelligence). Ignored for
                     OAuth specialisms (sales-social) — those issue tokens via
                     the OAuth flow. Defaults to a stable test key printed at
                     boot.

NOTES:
  These mock servers represent the *upstream* platform an adopter wraps,
  not the AdCP agent the adopter exposes. Use them as the input to a
  skill-matrix run: hand Claude the OpenAPI spec + the AdCP SKILL.md +
  a target storyboard, let Claude generate the wrapper, then grade.

  The spec pins the triage order spec → mock → SDK. When a storyboard
  failure disagrees between the spec, the mock, and your code, the mock
  is the authoritative reference (within the bounds the spec defines).
  See:
    https://adcontextprotocol.org/docs/building/verification/conformance#mock-server-authority-and-failure-triage

  See: src/lib/mock-server/<specialism>/openapi.yaml
`);
    process.exit(args.length === 0 ? 2 : 0);
  }

  const specialism = args[0];
  let port = 4500;
  let apiKey;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--port') {
      port = Number(args[++i]);
      if (!Number.isFinite(port) || port <= 0) {
        console.error(`ERROR: --port must be a positive integer\n`);
        process.exit(2);
      }
    } else if (args[i] === '--api-key') {
      apiKey = args[++i];
      if (apiKey === undefined || apiKey === '' || apiKey.startsWith('--')) {
        console.error(`ERROR: --api-key requires a value\n`);
        process.exit(2);
      }
    } else {
      console.error(`ERROR: unknown option: ${args[i]}\n`);
      process.exit(2);
    }
  }

  let bootMockServer;
  try {
    ({ bootMockServer } = require('../dist/lib/mock-server/index.js'));
  } catch (err) {
    console.error(
      `ERROR: mock-server module not found in dist/. Run \`npm run build\` first.\n  underlying: ${err?.message ?? err}\n`
    );
    process.exit(1);
  }

  let handle;
  try {
    handle = await bootMockServer({ specialism, port, apiKey });
  } catch (err) {
    console.error(`ERROR: ${err?.message ?? err}\n`);
    process.exit(1);
  }

  console.log(handle.summary());
  console.log('');
  console.log('Press Ctrl+C to shut down.');

  const shutdown = async signal => {
    console.error(`\nReceived ${signal}, shutting down...`);
    try {
      await handle.close();
    } catch (err) {
      console.error(`shutdown error: ${err?.message ?? err}`);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

async function handleComplyCommand(args) {
  // 'adcp comply' is an alias for 'adcp storyboard run'
  if (!args.includes('--json') && !args.includes('--help') && !args.includes('-h')) {
    console.error('DEPRECATED: "adcp comply" will be removed. Use "adcp storyboard run" instead.\n');
  }

  if (args.includes('--help') || args.length === 0) {
    console.log(`
DEPRECATED: "adcp comply" will be removed in v5.
Use "adcp storyboard run" instead. Run "adcp storyboard run --help" for full usage.
`);
    return;
  }

  // Delegate to storyboard run (full assessment mode)
  await handleStoryboardRun(args);
}

function printUsage() {
  console.log(`
AdCP CLI Tool

USAGE:
  adcp <agent> [tool] [payload] [options]
  adcp <command> [args]

COMMANDS:
  init seller [options]       Scaffold a compact AdCP 3.2 seller
  doctor [options]            Check project secrets, SDK drift, and migrations
  storyboard <subcommand>     Test agent flows (run, list, show, step)
  specialism <subcommand>     Inspect a compliance specialism (list, show)
  grade <subject> <url>       Conformance graders (e.g. request-signing; with
                              --transport a2a it also grades the A2A
                              operation-resolution vectors)
  fuzz <url>                  Property-based conformance fuzzing against schemas
  reporting <subcommand>      Reporting subscriptions: explain, diff, reconcile
  reference-seller reporting  Serve the reporting-subscriptions reference seller locally
  resolve <agent-url>         Walk the brand_json_url discovery chain
                              (capabilities -> brand.json -> JWKS) and print
                              the per-step trace. Triages request_signature_brand_*
                              rejections.
  signing <subcommand>        RFC 9421 signing key tools (generate, verify)
  identity <subcommand>       Experimental 3.3 trust validation and signed directory authoring
  check-network               Validate managed publisher network deployment
  diagnose-auth <alias|url>   Diagnose OAuth handshake with ranked hypotheses
                              (alias: "adcp diagnose oauth <alias|url>")
  comply <agent> [options]    DEPRECATED — use "storyboard run" instead
  test <agent> [scenario]     Run individual test scenarios (legacy)
  registry <command>          Brand/property registry lookups
  mock-server <specialism>    Boot a fake upstream platform fixture for
                              skill-matrix testing

  Run 'adcp <command> --help' for details on each command.

QUICK START:
  adcp test-mcp                                    List tools on the test agent
  adcp test-mcp get_products '{"brief":"coffee"}'  Call a tool
  adcp storyboard run test-mcp                     Run capability-driven assessment
  adcp storyboard run test-mcp media_buy_seller    Run a single storyboard or bundle
  adcp test test-mcp full_sales_flow               Run test scenario

AGENT MANAGEMENT:
  --save-auth <alias> [url]   Save agent with alias
                                Static bearer:   --auth <token> | --no-auth
                                HTTP Basic:      --auth <user:pass> --auth-scheme basic
                                OAuth (browser): --oauth
                                OAuth (M2M):     --client-id <id> | --client-id-env <VAR>
                                                 --client-secret <s> | --client-secret-env <VAR>
                                                 [--scope <scope>] [--oauth-auth-method basic|body]
                                                 [--oauth-token-url <url>]  (optional; auto-discovered)
  --list-agents               List saved agents
  --remove-agent <alias>      Remove saved agent
  --show-config               Show config location

OPTIONS:
  --protocol PROTO  Force protocol: mcp or a2a (default: auto-detect)
  --transport PROTO  Alias for --protocol (A2A SDK convention)
  --auth TOKEN      Authentication token (or 'user:pass' with --auth-scheme basic)
  --auth-scheme bearer|basic
                    Send --auth as Bearer (default) or RFC 7617 Basic for
                    gateway-fronted agents. Env: ADCP_AUTH_SCHEME. Details:
                    "adcp --save-auth --help".
  -H, --header K=V  Extra HTTP header on every request (repeatable). Auth wins on conflict.
                    Common use: -H x-adcp-tenant=<id> for tenant routing behind a reverse proxy.
  --oauth           OAuth authentication (MCP only, opens browser)
  --clear-oauth     Clear saved OAuth tokens
  --wait            Wait for async/webhook responses
  --json            Raw JSON output
  --debug           Debug output
  --help, -h        Show help

BUILT-IN AGENTS:
  test-mcp          AdCP public test agent (MCP)
  test-a2a          AdCP public test agent (A2A)
  test-no-auth      Test agent without auth (MCP)
  test-a2a-no-auth  Test agent without auth (A2A)
  creative          AdCP creative agent (MCP)

Full documentation: https://github.com/adcontextprotocol/adcp-client/blob/main/docs/CLI.md
`);
}

// ────────────────────────────────────────────────────────────
// Storyboard command
// ────────────────────────────────────────────────────────────

async function handleStoryboardCommand(args) {
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    console.log(`
Storyboard-driven testing

USAGE:
  adcp storyboard list [--json]
  adcp storyboard show <id> [--json]
  adcp storyboard show --specialism <slug> [--json]
  adcp storyboard run <agent> [id|bundle] [options]
  adcp storyboard run <agent> --file <path.yaml> [options]
  adcp storyboard run --local-agent <module> [id|bundle] [options]
  adcp storyboard step <agent> <storyboard_id> <step_id> [options]

SUBCOMMANDS:
  list                Enumerate storyboards in the compliance cache
  show <id>           Show storyboard structure (phases, steps)
  show --specialism <slug>
                      Resolve which storyboards are graded when an agent claims
                      a specialism (e.g. sales-guaranteed). Includes protocol
                      baseline and universal storyboards.
  run <agent> [id]    Run storyboards. With id, run one bundle/storyboard; otherwise
                      the agent's get_adcp_capabilities drives selection.
  step <agent> <id> <step_id>  Run a single step (stateless, LLM-friendly)

RUN OPTIONS (full assessment):
  Response-schema checks are strict and grading by default, matching the
  hosted compliance grader. JSON output includes strict_validation_summary.
  --no-strict-response-schema-validation
                      Keep packaged-schema strict failures diagnostic-only.
                      Intended only for temporary legacy migration harnesses.
  --tracks TRACKS     Comma-separated tracks to include in the report
  --storyboards IDS   Comma-separated storyboard/bundle IDs to run
  --compliance-version VERSION
                      Select a compliance cache version, e.g. 3.1.31 or
                      3.3.0. The runner uses this cache for
                      storyboard resolution and wire-version defaults. When
                      --test-kit points into a compliance cache, its version is
                      selected automatically; an explicit mismatch is rejected.
  --compliance-dir PATH
                      Use a specific compliance cache directory. For --file
                      storyboards, this explicitly authorizes a cache-relative
                      prerequisites.test_kit. --compliance-version alone does
                      not authorize credential loading; pass --test-kit instead.
  --schema-root PATH  Use a specific schema bundle/root for validation.
                      --validator-source is accepted as an alias.
  --hosted-stable-line-alias VERSION
                      Hosted badge mode: allow a stable line (e.g. 3.1)
                      to resolve against a prerelease compliance cache.
  --file PATH         Run an ad-hoc storyboard YAML (spec evolution)
  --test-kit PATH     Load test-kit YAML for either run or step, overriding any
                      cache-declared kit. If an ancestor index.json declares
                      adcp_version or published_version, the same compliance
                      line is required for storyboard resolution.
  --timeout SECONDS   Soft budget in seconds: stop starting new storyboards
                      after this budget, without aborting an active storyboard
                      (default: max(120, 10 × selected storyboard count))
  --brief TEXT        Custom brief for product discovery
  --sandbox           Explicitly run against sandbox accounts. Sets
                      account.sandbox=true and enables sandbox-only runner
                      facilities such as functional request signing.
  --no-sandbox        Force production-path responses (#841). Sets
                      account.sandbox=false on every request AND stamps
                      ext.adcp.disable_sandbox=true to signal adopters
                      to bypass internal sandbox routing (env-var
                      fallbacks, brand-domain heuristics, fixture
                      substitutes). Agents that don't recognize the
                      ext.adcp.disable_sandbox field ignore it.
  --asserts-seeded-state
                      Declare that initial test state has been
                      provisioned out-of-band (HTTP admin, pre-test
                      script, staging fixture). Storyboards declaring
                      requires: [seeded_state] grade instead of
                      skipping with requirement_unmet. The runner does
                      not verify the assertion — scenarios still fail
                      naturally if state isn't actually present
                      (#1626).
  --media-buy-lifecycle-compat
                      Route compact media-buy storyboard steps through the
                      SDK compatibility coordinator so the same storyboard can
                      exercise established AdCP 3.0–3.2 sellers.
  --media-buy-compat-losses LOSSES
                      Comma-separated guarantee losses explicitly accepted by
                      that coordinator (for example feed_version_not_atomic).
  --media-buy-principal-scope SCOPE
                      Stable, non-secret principal or tenant identity used to
                      scope legacy proposal snapshots. A per-run value is
                      generated when omitted.
  --force-established-media-buy-lifecycle
                      Force the coordinator's established lane on a dual-
                      surface 3.2 seller. Implies --media-buy-lifecycle-compat.
  --summary-output PATH
                      Write a narrow, schema-stable summary artifact
                      to PATH (JSON: { schema_version, passed, failed,
                      failures: [{storyboard_id, step_id, reason}] }).
                      Pin downstream tooling (badges, Slack bots,
                      dashboards) to this contract — the full
                      ComplianceResult on stdout in --json mode evolves
                      with the protocol. Independent of --json.

OUTPUT (always-on):
  Every run writes a compact summary to stderr with a greppable
  STORYBOARD-FAIL prefix when any step fails — visible regardless of
  --json mode or workflow continue-on-error wiring. When
  $GITHUB_STEP_SUMMARY is set (GitHub Actions), the same summary is
  appended as a markdown table so PR reviewers see failures without
  opening the run log.

WEBHOOK OPTIONS:
  --webhook-receiver [MODE]       Host an ephemeral receiver so expect_webhook*
                                  steps can grade outbound webhooks. MODE is
                                  "loopback" (default, 127.0.0.1) or "proxy"
                                  (operator-supplied public URL). Required for
                                  the webhook-emission and idempotency bundles
                                  to produce grades instead of skips.
  --webhook-receiver-port PORT    Force a bind port (default: auto-assign).
  --webhook-receiver-host HOST    Bind address for the local listener (default:
                                  127.0.0.1). Use 0.0.0.0 or :: with proxy mode
                                  for container-to-container callbacks.
  --webhook-receiver-public-url URL
                                  Public HTTPS base URL for proxy mode. HTTP is
                                  accepted only with --allow-http. Implies
                                  --webhook-receiver proxy when used alone.
                                  Incompatible with --multi-instance-strategy
                                  multi-pass (receiver URL is per-pass).
  --webhook-receiver-tls-cert FILE
  --webhook-receiver-tls-key FILE Serve HTTPS directly with this certificate
                                  and private key. Both flags are required.
                                  Omit when a tunnel or ingress terminates TLS.
  --webhook-receiver-auto-tunnel  Autodetect a tunnel binary on PATH (ngrok or
                                  cloudflared; override with $ADCP_WEBHOOK_TUNNEL),
                                  spawn it against the receiver, and plug its
                                  public URL into proxy mode. Cleans up on exit.
                                  Custom override: $ADCP_WEBHOOK_TUNNEL="<cmd>
                                  {port}"; the command must emit a line
                                  containing \`ADCP_TUNNEL_URL=<https-url>\`
                                  on stdout or stderr (first match wins) and
                                  should exec the tunnel directly (no
                                  \`sh -c\` wrapper — cleanup signals the
                                  direct child only).
                                  HTTP-on-the-wire — spec-compliant.
  --max-webhook-window-seconds SECONDS
                                  Cap every webhook observation window at
                                  min(step window, SECONDS) for local and CI
                                  runs. Default: no cap. The result records
                                  the cap and marks each shortened step; a
                                  capped assessment carries no bundle
                                  verdicts. Hosted grading keeps full windows.

REQUEST-SIGNING VECTOR OPTIONS (signed_requests storyboard):
  --signing-transport raw|mcp|a2a How the RFC 9421 conformance vectors are
                                  framed on the wire. NOT the same as
                                  --transport/--protocol, which selects how the
                                  storyboard itself talks to the agent. Default:
                                  inferred from the resolved protocol — an MCP
                                  run wraps each vector in a tools/call envelope
                                  (mcp); an A2A run signs the exact request the
                                  official A2A client emits after Agent Card
                                  discovery. Pass raw for agents that
                                  expose AdCP tools as per-operation HTTP
                                  endpoints. Mirrors
                                  \`adcp grade request-signing --transport\`,
                                  which with a2a additionally grades the A2A
                                  operation-resolution vectors (required_for
                                  keyed on the DataPart skill, adcp#7945).
  --signing-skip-vectors IDS      Comma-separated vector ids to skip (graded
                                  operator_skip), e.g.
                                  025-jwk-alg-crv-mismatch. Unknown ids are
                                  rejected — a typo would otherwise skip
                                  nothing, silently.
  --signing-skip-rate-abuse       Skip the rate-abuse vector, which floods
                                  cap+1 requests at the agent. Boolean: pass
                                  the bare flag (=false is rejected, not read
                                  as "off").

  A run whose signing vectors were never dispatched exits 3 even though its
  steps are skip-shaped: nothing about the verifier was graded. --soft-fail
  reports it and exits 0.

PARALLEL DISPATCH OPTIONS:
  --parallel-dispatch             Enable process-local concurrent dispatches
                                  for storyboards that require the
                                  parallel_dispatch_runner contract. This
                                  exercises event-loop concurrency, which is
                                  sufficient for rule 9 / first-insert-wins.
                                  Distributed mode is not implemented and
                                  grades not_applicable.

OPTIONS:
  --context JSON      Pass context from previous step (step only)
  --contributions JSON|CSV
                      Pass contribution flags from previous step (step only)
  --request JSON      Override sample_request for the step (step only)
  --json              JSON output (recommended for LLM consumption)
  --auth TOKEN        Authentication token (or 'user:pass' with --auth-scheme basic)
  --auth-scheme bearer|basic
                      How --auth is sent (default: bearer). Use 'basic' for
                      gateways that require RFC 7617 Authorization: Basic
                      instead of Authorization: Bearer.
  --oauth             Run the browser OAuth flow inline if the saved alias
                      has no valid tokens yet. Requires a saved alias
                      (use --save-auth first for raw URLs). MCP only.
  --protocol PROTO    Force protocol: mcp or a2a
  --transport PROTO   Alias for --protocol (A2A SDK convention)
  --dry-run           Preview steps without executing
  --debug             Debug output
  --invariants SPECS  Comma-separated module specifiers to dynamic-import
                      before running. Each module must call registerAssertion(...)
                      at import time so the storyboard's invariants field can
                      resolve. Relative paths (./my-invariants.js) resolve
                      against the current directory; bare specifiers
                      (@org/invariants) resolve as npm packages. Modules run
                      with full CLI privileges — only load code you trust.
  --local-agent PATH  Spin up the agent in-process. PATH imports a module
                      whose default export (or \`createAgent\` named export)
                      matches \`serve()\`'s factory signature:
                      \`(ctx) => createAdcpServer({...})\`. The CLI binds
                      an ephemeral HTTP port, seeds compliance fixtures,
                      runs storyboards, and tears down — no url/auth flags
                      required. See docs/guides/VALIDATE-LOCALLY.md for
                      the full pattern.
  --format FORMAT     Output format for single-storyboard and --local-agent
                      runs. One of: table (default), json, junit. junit
                      emits a JUnit XML report to stdout — each storyboard
                      becomes a testsuite, each step a testcase.
  --soft-fail         Exit 0 even when storyboards fail. Prints a
                      STORYBOARD FAILURES (N) block to stderr so failures
                      are visible without blocking CI. Replaces the
                      continue-on-error: true pattern. Exit 1 (runner
                      crash) and 2 (usage error) are not suppressed.
                      In --json mode the stderr block is suppressed;
                      failures are present in the JSON output.
  --expected-failures FILE
                      Grade the run against a list of known failures: one
                      storyboard_id/step_id per line, # for comments. Exits
                      0 when the run fails exactly those steps, and 3 on a
                      failure that is not listed or a listed one that did
                      not happen. Full assessment and single storyboard or
                      bundle runs only.
  --min-passed N      Exit 3 when fewer than N steps pass. Catches steps
                      that go from passing to skipped.
  --summary-file [PATH]
                      Write a Markdown run summary to PATH after the run.
                      If PATH is omitted, defaults to
                      storyboard-result-summary.md in the current directory.
                      Auto-activates when \$GITHUB_STEP_SUMMARY is set so
                      the summary appears in the GitHub Actions job summary
                      tab without an extra upload step.

OUTPUT:
  If you see a \`💡 Hint: …\` line in a failing step, the runner has
  traced the rejection to seller-side catalog drift between two of the
  agent's own tools — not an SDK bug. Fix the agent's catalog, not the
  client. Hints fire only when the rejected value can be tied back to
  a prior-step \`\$context.*\` write; otherwise they stay silent. They
  also land in JUnit XML \`<failure>\` bodies and on
  \`StoryboardStepResult.hints[]\` in JSON output, and the run summary
  appends \`· N hints\` when any fired. Full reader's guide:
  docs/guides/VALIDATE-YOUR-AGENT.md § Reading hint lines.

NOTE: Storyboards are pulled from the compliance cache populated by
      \`npm run sync-schemas\` (fetches /protocol/{version}.tgz).

EXAMPLES:
  adcp storyboard run test-mcp                         # capability-driven assessment
  adcp storyboard run test-mcp --tracks core,products  # filter report by track
  adcp storyboard run test-mcp sales-guaranteed        # run one specialism bundle
  adcp storyboard run test-mcp --file ./my-wip.yaml    # test a local YAML
  adcp storyboard run test-mcp webhook-emission --webhook-receiver
                                                       # grade outbound webhooks via loopback receiver
  adcp storyboard run my-remote idempotency \\
    --webhook-receiver proxy --webhook-receiver-public-url https://run.example.com
                                                       # remote agent via tunnel (ngrok/cloudflared/ingress)
  adcp storyboard run my-remote webhook-emission --webhook-receiver-auto-tunnel
                                                       # remote agent, tunnel autodetected + managed
  adcp storyboard run test-mcp sales-non-guaranteed \\
    --invariants ./my-invariants.js,@adcp/invariants  # register cross-step invariants
  adcp storyboard list
  adcp storyboard show media_buy_seller
  adcp storyboard show --specialism sales-guaranteed
  adcp storyboard run test-mcp --soft-fail              # exit 0 on failures, print summary
  adcp storyboard run test-mcp --summary-file           # write storyboard-result-summary.md
  adcp storyboard step test-mcp media_buy_seller sync_accounts --json
`);
    process.exit(0);
  }

  const subcommand = args[0];
  const subArgs = args.slice(1);

  switch (subcommand) {
    case 'list':
      await handleStoryboardList(subArgs);
      break;
    case 'show':
      await handleStoryboardShow(subArgs);
      break;
    case 'run':
      await handleStoryboardRun(subArgs);
      break;
    case 'step':
      await handleStoryboardStepCmd(subArgs);
      break;
    default:
      console.error(`Unknown storyboard subcommand: ${subcommand}`);
      console.error('Available: list, show, run, step');
      process.exit(2);
  }
}

// ────────────────────────────────────────────────────────────
// Specialism command: inspect what CI will exercise per specialism slug.
// ────────────────────────────────────────────────────────────

async function handleSpecialismCommand(args) {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(`
Inspect a compliance specialism — what CI will actually exercise against
your server, before you run anything.

USAGE:
  adcp specialism list [--json]
  adcp specialism show <slug> [--json]

SUBCOMMANDS:
  list                Enumerate every specialism the compliance cache
                      knows about (slug, protocol, status, title).
  show <slug>         Print the resolved required scenarios, required
                      tools, and storyboard phases for a specialism.

EXAMPLES:
  adcp specialism list
  adcp specialism show sales-guaranteed
  adcp specialism show creative-template --json

Specialism slugs are kebab-case (e.g. sales-guaranteed). Storyboard
category IDs in the YAML are snake_case (e.g. sales_guaranteed) — same
concept, two names. \`adcp specialism list\` always prints the slug.
`);
    process.exit(0);
  }

  const subcommand = args[0];
  const subArgs = args.slice(1);
  switch (subcommand) {
    case 'list':
      await handleSpecialismList(subArgs);
      break;
    case 'show':
      await handleSpecialismShow(subArgs);
      break;
    default:
      console.error(`Unknown specialism subcommand: ${subcommand}`);
      console.error(`Run 'adcp specialism --help' for usage.`);
      process.exit(2);
  }
}

async function handleSpecialismList(args) {
  const { listSpecialisms } = await import('../dist/lib/testing/storyboard/index.js');
  const jsonOutput = args.includes('--json');
  const specialisms = listSpecialisms();

  if (jsonOutput) {
    await writeJsonOutput(specialisms);
    return;
  }

  console.log(`\nSpecialisms (${specialisms.length}) — from compliance cache:\n`);
  const slugWidth = Math.max(...specialisms.map(s => s.id.length), 'SLUG'.length);
  const protocolWidth = Math.max(...specialisms.map(s => s.protocol.length), 'PROTOCOL'.length);
  console.log(`  ${'SLUG'.padEnd(slugWidth)}  ${'PROTOCOL'.padEnd(protocolWidth)}  STATUS    TITLE`);
  console.log(`  ${'─'.repeat(slugWidth)}  ${'─'.repeat(protocolWidth)}  ────────  ─────`);
  for (const s of specialisms) {
    console.log(
      `  ${s.id.padEnd(slugWidth)}  ${s.protocol.padEnd(protocolWidth)}  ${(s.status || '').padEnd(8)}  ${s.title ?? ''}`
    );
  }
  console.log(`\n→ Run 'adcp specialism show <slug>' to see required scenarios, tools, and phases for a specialism.\n`);
}

async function handleSpecialismShow(args) {
  const { loadSpecialismDetail } = await import('../dist/lib/testing/storyboard/index.js');
  const slug = args.find(a => !a.startsWith('--'));
  const jsonOutput = args.includes('--json');

  if (!slug) {
    console.error('Usage: adcp specialism show <slug> [--json]');
    process.exit(2);
  }

  let detail;
  try {
    detail = loadSpecialismDetail(slug);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  if (jsonOutput) {
    await writeJsonOutput({
      slug: detail.slug,
      protocol: detail.protocol,
      status: detail.status,
      title: detail.index_title ?? detail.storyboard.title,
      summary: detail.storyboard.summary,
      track: detail.storyboard.track,
      required_tools: detail.required_tools,
      invariants: detail.storyboard.invariants ?? null,
      phases: detail.storyboard.phases.map(p => ({
        id: p.id,
        title: p.title,
        steps: p.steps.map(s => ({ id: s.id, task: s.task })),
      })),
      required_scenarios: detail.required_scenarios.map(sb => ({
        id: sb.id,
        title: sb.title,
        category: sb.category,
        track: sb.track,
        step_count: sb.phases.reduce((n, p) => n + p.steps.length, 0),
      })),
      unresolved_scenarios: detail.unresolved_scenarios,
    });
    return;
  }

  const sb = detail.storyboard;
  const title = detail.index_title ?? sb.title;
  console.log(`\n${title}`);
  console.log('─'.repeat(title.length));
  console.log(`Slug:     ${detail.slug}`);
  console.log(`Protocol: ${detail.protocol}`);
  console.log(`Status:   ${detail.status}`);
  if (sb.track) console.log(`Track:    ${sb.track}`);
  console.log(`\n${sb.summary}`);

  if (detail.required_tools.length > 0) {
    console.log(`\nRequired Tools`);
    console.log('─'.repeat(50));
    for (const tool of detail.required_tools) console.log(`  • ${tool}`);
  }

  console.log(`\nStoryboard Phases (${sb.phases.length})`);
  console.log('─'.repeat(50));
  for (const phase of sb.phases) {
    console.log(`  ${phase.id} — ${phase.title} (${phase.steps.length} step${phase.steps.length === 1 ? '' : 's'})`);
  }

  console.log(`\nRequired Scenarios (${detail.required_scenarios.length})`);
  console.log('─'.repeat(50));
  if (detail.required_scenarios.length === 0) {
    console.log('  (none)');
  } else {
    for (const scn of detail.required_scenarios) {
      const stepCount = scn.phases.reduce((n, p) => n + p.steps.length, 0);
      console.log(`  • ${scn.id} — ${scn.title}  (${stepCount} step${stepCount === 1 ? '' : 's'})`);
    }
  }
  if (detail.unresolved_scenarios.length > 0) {
    console.log(`\n⚠️  Unresolved (${detail.unresolved_scenarios.length}):`);
    for (const ref of detail.unresolved_scenarios) console.log(`  • ${ref}`);
    console.log(
      `  Run \`npm run sync-schemas\` to refresh the cache, or these scenarios may be on a newer AdCP version.`
    );
  }

  if (sb.invariants) {
    console.log(`\nInvariants`);
    console.log('─'.repeat(50));
    const inv = sb.invariants;
    if (Array.isArray(inv)) {
      for (const id of inv) console.log(`  + ${id}`);
    } else {
      if (inv.enable?.length) for (const id of inv.enable) console.log(`  + ${id}`);
      if (inv.disable?.length) for (const id of inv.disable) console.log(`  − ${id}`);
    }
  }
  console.log('');
}

async function handleStoryboardList(args) {
  const { listBundles, loadBundleStoryboards } = await import('../dist/lib/testing/storyboard/index.js');
  const jsonOutput = args.includes('--json');
  const { resolveOptions } = parseComplianceSelection(args);
  // --stateful: keep only storyboards that contain at least one step marked
  // `stateful: true`. That's the same predicate the multi-instance runner
  // uses to identify storyboards whose write→read chains surface in-process
  // state bugs, so this filter returns the "worth round-robining" set.
  const statefulOnly = args.includes('--stateful');

  let bundles;
  try {
    bundles = listBundles(resolveOptions);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }

  const grouped = { universal: [], protocol: [], specialism: [] };
  const flat = [];
  for (const ref of bundles) {
    const storyboards = loadBundleStoryboards(ref);
    if (storyboards.length === 0) continue; // skip schema/fixture YAMLs that aren't runnable
    const summaryStoryboards = storyboards
      .map(s => {
        const allSteps = s.phases.flatMap(p => p.steps);
        const statefulStepCount = allSteps.filter(step => step.stateful === true).length;
        return {
          id: s.id,
          title: s.title,
          category: s.category,
          summary: s.summary,
          track: s.track,
          step_count: allSteps.length,
          stateful_step_count: statefulStepCount,
        };
      })
      .filter(s => !statefulOnly || s.stateful_step_count > 0);
    if (summaryStoryboards.length === 0) continue;
    const summary = { bundle_kind: ref.kind, bundle_id: ref.id, storyboards: summaryStoryboards };
    grouped[ref.kind].push(summary);
    for (const sb of summaryStoryboards) {
      flat.push({ ...sb, bundle_kind: ref.kind, bundle_id: ref.id });
    }
  }

  if (jsonOutput) {
    await writeJsonOutput({ bundles: grouped, storyboards: flat, filter: statefulOnly ? 'stateful' : null });
    return;
  }

  const heading = statefulOnly
    ? 'Stateful compliance storyboards (1+ step marked stateful: true)'
    : 'Compliance storyboards (from local cache)';
  console.log(`\n${heading}\n`);
  for (const kind of ['universal', 'protocol', 'specialism']) {
    if (grouped[kind].length === 0) continue;
    const header =
      kind === 'universal' ? 'Universal (required for all agents)' : kind === 'protocol' ? 'Protocols' : 'Specialisms';
    console.log(`${header}:`);
    for (const bundle of grouped[kind]) {
      console.log(`  [${bundle.bundle_id}]`);
      for (const sb of bundle.storyboards) {
        const statefulSuffix = statefulOnly || sb.stateful_step_count > 0 ? `, ${sb.stateful_step_count} stateful` : '';
        console.log(`    ${sb.id}  — ${sb.title} (${sb.step_count} steps${statefulSuffix})`);
        if (sb.track) console.log(`      Track: ${sb.track}`);
      }
    }
    console.log();
  }
  const suffix = statefulOnly ? ' with at least one stateful step' : '';
  console.log(
    `${flat.length} storyboard(s)${suffix} across ${grouped.universal.length + grouped.protocol.length + grouped.specialism.length} bundle(s).`
  );
}

async function handleStoryboardShow(args) {
  const {
    resolveBundleOrStoryboard,
    findBundleById,
    listAllComplianceStoryboards,
    loadComplianceIndex,
    resolveStoryboardsForCapabilities,
    describeStoryboardCapabilityGates,
    PROTOCOL_TO_PATH,
  } = await import('../dist/lib/testing/storyboard/index.js');
  const jsonOutput = args.includes('--json');
  const { complianceVersion, complianceDir, schemaRoot, hostedStableLineAlias, resolveOptions } =
    parseComplianceSelection(args);

  // --specialism <slug>: resolve which storyboards are graded for a given specialism claim.
  const specialismIdx = args.indexOf('--specialism');
  let specialismSlug = null;
  if (specialismIdx !== -1 && specialismIdx + 1 < args.length && !args[specialismIdx + 1].startsWith('--')) {
    specialismSlug = args[specialismIdx + 1];
  }

  // Exclude --specialism value from positional args to avoid treating it as a storyboard ID.
  // Guard: only exclude index specialismIdx+1 when --specialism was actually present (specialismIdx !== -1),
  // otherwise -1+1=0 would silently drop the first positional (the storyboard ID) on plain `show <id>` calls.
  const positionalArgs = args.filter(
    (a, i) =>
      !a.startsWith('--') &&
      a !== complianceVersion &&
      a !== complianceDir &&
      a !== schemaRoot &&
      a !== hostedStableLineAlias &&
      (specialismSlug === null || i !== specialismIdx + 1)
  );
  const storyboardId = positionalArgs[0];

  if (specialismSlug) {
    const index = loadComplianceIndex(resolveOptions);
    const entry = index.specialisms.find(s => s.id === specialismSlug);
    if (!entry) {
      const known = index.specialisms.map(s => s.id).join(', ');
      console.error(`Unknown specialism: ${specialismSlug}`);
      console.error(`Known specialisms: ${known}`);
      process.exit(2);
    }
    // entry.protocol is kebab-case (e.g. 'media-buy'); supported_protocols uses snake_case.
    const snakeCaseProtocol = Object.entries(PROTOCOL_TO_PATH).find(([, v]) => v === entry.protocol)?.[0];
    if (!snakeCaseProtocol) {
      console.error(
        `Cannot map specialism protocol "${entry.protocol}" to a supported_protocols value. Compliance cache may be stale.`
      );
      process.exit(2);
    }
    let resolved;
    try {
      resolved = resolveStoryboardsForCapabilities(
        {
          specialisms: [specialismSlug],
          supported_protocols: [snakeCaseProtocol],
        },
        resolveOptions
      );
    } catch (err) {
      console.error(`Failed to resolve specialism "${specialismSlug}": ${err.message}`);
      process.exit(1);
    }
    if (jsonOutput) {
      await writeJsonOutput({
        specialism: specialismSlug,
        protocol: entry.protocol,
        storyboards: resolved.storyboards.map(s => ({ id: s.id, title: s.title, track: s.track ?? null })),
        not_applicable: resolved.not_applicable,
      });
    } else {
      console.log(`\nSpecialism: ${specialismSlug}  (protocol: ${entry.protocol})`);
      console.log(`Resolves to ${resolved.storyboards.length} storyboard(s):`);
      for (const sb of resolved.storyboards) {
        const capabilityGateDescription = describeStoryboardCapabilityGates(sb);
        const gating = capabilityGateDescription ? ` (gated on ${capabilityGateDescription})` : ' (always graded)';
        const trackTag = sb.track ? ` [track: ${sb.track}]` : '';
        console.log(`  - ${sb.id}${trackTag}${gating}`);
      }
      if (resolved.not_applicable.length > 0) {
        console.log(`\n${resolved.not_applicable.length} storyboard(s) not applicable (version gated):`);
        for (const na of resolved.not_applicable) {
          console.log(`  ⏭️  ${na.storyboard_id} — ${na.reason}`);
        }
      }
      console.log(`\nNote: also includes universal storyboards and ${entry.protocol} protocol baseline.`);
    }
    return;
  }

  if (!storyboardId) {
    console.error(
      'Usage: adcp storyboard show <id> [--json]\n       adcp storyboard show --specialism <slug> [--json]'
    );
    process.exit(2);
  }

  const matches = resolveBundleOrStoryboard(storyboardId, resolveOptions);
  if (matches.length === 0) {
    console.error(`Storyboard or bundle not found: ${storyboardId}`);
    console.error(
      `Available: ${listAllComplianceStoryboards(resolveOptions)
        .map(s => s.id)
        .join(', ')}`
    );
    process.exit(2);
  }

  const storyboard = matches[0];
  const bundle = findBundleById(storyboardId, resolveOptions);
  if (bundle && matches.length > 1 && !jsonOutput) {
    console.log(
      `\n[${bundle.kind} bundle "${bundle.id}"] contains ${matches.length} storyboards: ${matches
        .map(s => s.id)
        .join(', ')}`
    );
    console.log(`Showing first (${storyboard.id}). Run 'storyboard show <id>' for another.`);
  }

  if (jsonOutput) {
    await writeJsonOutput(storyboard);
  } else {
    console.log(`\n${storyboard.title}`);
    console.log(`${'─'.repeat(storyboard.title.length)}`);
    console.log(`ID: ${storyboard.id}  |  Category: ${storyboard.category}  |  Version: ${storyboard.version}`);
    if (storyboard.track) console.log(`Track: ${storyboard.track}`);
    console.log(`\n${storyboard.summary}`);
    if (storyboard.narrative) {
      console.log(`\n${storyboard.narrative.trim()}`);
    }
    console.log();

    for (const phase of storyboard.phases) {
      const stepCount = phase.steps.length;
      console.log(`Phase: ${phase.title} (${stepCount} step${stepCount !== 1 ? 's' : ''})`);
      if (phase.narrative) {
        // Indent phase narrative
        const lines = phase.narrative.trim().split('\n');
        for (const line of lines) {
          console.log(`  ${line}`);
        }
        console.log();
      }
      for (const step of phase.steps) {
        const validationCount = step.validations?.length || 0;
        const statefulTag = step.stateful ? ' [stateful]' : '';
        console.log(`  → ${step.id}: ${step.title}${statefulTag}`);
        console.log(`    Task: ${step.task}  |  Validations: ${validationCount}`);
        if (step.expected) {
          // Show expected on one line, trimmed
          const expected = step.expected.trim().split('\n')[0];
          console.log(`    Expected: ${expected}`);
        }
      }
      console.log();
    }
  }
}

// Flags that used to be accepted but have been removed from the SDK/CLI.
// Silent-ignore hides real divergence between author intent and runtime behavior
// (observed in third-party CI scripts that still pass `--platform-type`).
// Each entry: { since: version-string, hint: what-to-do-instead }.
//
// NOTE: `parseAgentOptions` still captures `--platform-type`'s value (line ~602)
// solely so the value doesn't leak into `positionalArgs`. That capture + this
// warning are both necessary — removing the capture would make a bare
// `--platform-type X` turn `X` into an agent alias lookup.
const REMOVED_FLAGS = {
  '--platform-type': {
    since: '5.1.0',
    hint: 'Agent selection is now driven by get_adcp_capabilities (supported_protocols + specialisms). Pass --storyboards <bundle-or-id> to target a specific bundle.',
  },
};

// Scan `args` for removed flags and emit a stderr warning for each one found.
// Writes to stderr unconditionally — stderr does not corrupt `--json` stdout,
// and the CI logs where these warnings need to land capture both streams.
// Returns the names of the removed flags actually present so callers can
// decide to hard-fail (see `enforceStrictFlags`). Non-breaking unless
// `--strict-flags` is set.
function warnRemovedFlags(args) {
  const found = [];
  for (const [flag, meta] of Object.entries(REMOVED_FLAGS)) {
    if (args.includes(flag) || args.some(a => a.startsWith(`${flag}=`))) {
      found.push(flag);
      console.error(`DEPRECATED: ${flag} was removed in ${meta.since} and is being ignored. ${meta.hint}`);
    }
  }
  return found;
}

// If `--strict-flags` is present and any removed flag was passed, exit 2
// after emitting a pointed error that names every offender. Advisory-by-
// default means CI pipelines opt-in; a team that wants stale scripts to
// break the build sets the flag. Factored out of `handleStoryboardRun`
// so `storyboard step` and future runner commands can share it.
function enforceStrictFlags(args, removedFound) {
  if (removedFound.length > 0 && args.includes('--strict-flags')) {
    console.error(
      `ERROR: --strict-flags was set and ${removedFound.length} removed flag(s) were passed: ${removedFound.join(', ')}. ` +
        `Remove them or drop --strict-flags to continue with advisory warnings only.`
    );
    process.exit(2);
  }
}

/**
 * Parse `--expected-failures FILE` and `--min-passed N`. Returns null when
 * neither is present. Bad values exit 2 here, before any network work.
 *
 * Only the full assessment grades against the list. Every other run shape is
 * refused, because ignoring the flags there would leave a CI job believing it
 * has a gate.
 */
async function parseExpectedFailuresGate(args, unsupportedBy) {
  const has = flag => args.some(arg => arg === flag || arg.startsWith(`${flag}=`));
  const usageError = message => {
    console.error(`ERROR: ${message}`);
    process.exit(2);
  };
  if (!has('--expected-failures') && !has('--min-passed')) return null;
  if (unsupportedBy) {
    usageError(`--expected-failures and --min-passed cannot be combined with ${unsupportedBy}`);
  }

  let expectedFailures = [];
  if (has('--expected-failures')) {
    const file = readFlagValue(args, '--expected-failures');
    if (!file) usageError('--expected-failures requires a file path');
    const { parseExpectedFailures } = await import('../dist/lib/testing/compliance/index.js');
    try {
      expectedFailures = parseExpectedFailures(readFileSync(file, 'utf8'));
    } catch (err) {
      usageError(`--expected-failures ${file}: ${err.message}`);
    }
  }

  let minPassed = 1;
  if (has('--min-passed')) {
    const value = readFlagValue(args, '--min-passed');
    if (!value || !/^[1-9]\d*$/.test(value)) {
      usageError(`--min-passed must be a positive integer, got: ${value || '(nothing)'}`);
    }
    minPassed = Number(value);
  }
  return { expectedFailures, minPassed };
}

async function resolveFileComplianceRunOptions(args, opts) {
  let adcpVersion = opts.complianceVersion;
  let complianceDir = opts.complianceDir;
  let schemaRoot = opts.schemaRoot;
  if (opts.complianceDir || opts.complianceVersion || opts.schemaRoot) {
    const { loadComplianceIndex, getExternalSchemaRootForCompliance } =
      await import('../dist/lib/testing/storyboard/index.js');
    const resolveOptions = parseComplianceSelection(args).resolveOptions;
    const index = loadComplianceIndex(resolveOptions);
    if (opts.complianceVersion && index.adcp_version !== opts.complianceVersion) {
      throw new Error(
        `--compliance-version ${opts.complianceVersion} selected a compliance cache that declares ` +
          `AdCP ${index.adcp_version}. Check --compliance-dir or ADCP_COMPLIANCE_DIR and select a matching cache.`
      );
    }
    adcpVersion = adcpVersion || index.adcp_version;
    schemaRoot = schemaRoot || getExternalSchemaRootForCompliance(resolveOptions, index.adcp_version);
  }
  return { adcpVersion, complianceDir, schemaRoot };
}

// Only render runner-authored capability dependency details here. Other skip
// details can contain raw seller diagnostics and retain their existing surface.
function printCapabilityPrerequisiteSkip(step) {
  if (!step.skipped || step.skip_reason !== 'capability_prerequisite_unavailable' || !step.skip?.detail || step.error)
    return;
  console.log(`   Skipped: ${escapeTerminalControlChars(step.skip.detail)}`);
}

// `printCapabilityPrerequisiteSkip` already phrases this one.
const SKIP_REASONS_PRINTED_ELSEWHERE = new Set(['capability_prerequisite_unavailable']);

/**
 * Print why a step was skipped, naming runner-owned coverage gaps as gaps
 * and echoing the remedy the runner supplied. Without this a skipped-only
 * run prints a green-looking `0 passed` line and nothing else.
 */
// Remedy strings already printed in this invocation. A whole-storyboard
// coverage gap repeats one ~550-character remedy per vector; on a routed run
// that is ~38 identical copies, which buries the rest of the report.
const PRINTED_SKIP_REMEDIES = new Set();

function printStepSkipDetail(step) {
  const lines = formatStepSkipLines(step, { handledReasons: SKIP_REASONS_PRINTED_ELSEWHERE });
  for (const [index, line] of lines.entries()) {
    // Line 0 is the reason; any line after it is the detail/remedy.
    if (index > 0 && line.length > 200) {
      if (PRINTED_SKIP_REMEDIES.has(line)) {
        console.log('   (same remedy as above)');
        continue;
      }
      PRINTED_SKIP_REMEDIES.add(line);
    }
    console.log(line);
  }
}

/** Run options for `--max-webhook-window-seconds`; empty when the flag is absent. */
function webhookWindowCapRunOptions(opts) {
  return opts.maxWebhookWindowSeconds !== undefined ? { maxWebhookWindowSeconds: opts.maxWebhookWindowSeconds } : {};
}

function printWebhookWindowCapped(step) {
  const capped = step.webhook_window_capped;
  if (!capped) return;
  console.log(`   Webhook window capped: ${capped.declared_seconds}s → ${capped.applied_seconds}s`);
}

function printWebhookWindowCapNotice(cap) {
  if (cap === undefined) return;
  console.log(
    `⚠️  Webhook observation windows were capped at ${cap}s (--max-webhook-window-seconds). ` +
      'This is not a full-window result.'
  );
}

async function handleStoryboardRun(args) {
  let opts = parseAgentOptions(args);
  let {
    authToken,
    authScheme,
    protocolFlag,
    jsonOutput,
    dryRun,
    positionalArgs,
    file: filePath,
    localAgent,
    format,
  } = opts;

  enforceStrictFlags(args, warnRemovedFlags(args));

  try {
    const prepared = prepareTestKitComplianceSelection(args, opts);
    args = prepared.args;
    opts = prepared.opts;
  } catch (err) {
    await exitTestKitSelectionError(err, jsonOutput);
  }

  ({
    authToken,
    authScheme,
    protocolFlag,
    jsonOutput,
    dryRun,
    positionalArgs,
    file: filePath,
    localAgent,
    format,
  } = opts);

  // --local-agent <module>: spin the agent up in-process, seed fixtures,
  // run storyboards, tear down. Collapses the 300-line seller-side
  // bootstrap into one command. See `runAgainstLocalAgent` in
  // `@adcp/sdk/testing`.
  if (localAgent) {
    await parseExpectedFailuresGate(args, '--local-agent');
    return handleLocalAgentStoryboardRun(localAgent, args, opts);
  }

  // Multi-instance mode: repeated --url flags round-robin steps across N
  // seller URLs. Must share a backing store to pass — catches horizontal
  // scaling bugs where brand-scoped state lives in-process.
  const extraUrls = extractRepeatedUrlFlags(args);
  if (extraUrls.length > 0) {
    await parseExpectedFailuresGate(args, '--url');
    return handleMultiInstanceStoryboardRun(args, opts, extraUrls);
  }

  // Multi-agent routing (#1066): per-specialism map dispatched per tool.
  // Mutually exclusive with --url (replica round-robin) — different concept.
  const agentsRouting = parseAgentsMapArgs(args);
  if (agentsRouting) {
    await parseExpectedFailuresGate(args, '--agents-map or --agent');
    return handleAgentsRoutedStoryboardRun(args, opts, agentsRouting);
  }

  const agentArg = positionalArgs[0];
  const storyboardId = positionalArgs[1];

  // --format junit: emit a JUnit XML report for any non-local run as well,
  // so CI pipelines fronting remote agents get the same format option.
  if (format && format === 'junit' && !storyboardId && !filePath) {
    console.error(
      'ERROR: --format junit requires a storyboard id, --file, or --local-agent. ' +
        'The capability-driven assessment emits a different report shape.'
    );
    process.exit(2);
  }

  if (!agentArg) {
    console.error(
      'Usage: adcp storyboard run <agent> [storyboard_id|--file path] [options]\n' +
        '  Local agent: adcp storyboard run --local-agent <module> [storyboard_id|bundle_id]\n' +
        '  Multi-instance: adcp storyboard run --url <url1> --url <url2> <storyboard_id|bundle_id>\n' +
        '  Multi-agent:   adcp storyboard run --agents-map ./agents.yaml [storyboard_id|bundle_id]'
    );
    process.exit(2);
  }

  if (filePath && storyboardId) {
    console.error('ERROR: Cannot combine a storyboard ID with --file. Use one or the other.');
    process.exit(2);
  }

  // Usage gate before any network work: a mistyped signing flag should exit 2
  // without protocol autodetection, and certainly without the inline OAuth
  // browser flow below. The authoritative parse runs again downstream, on the
  // path that actually consumes the options.
  extractRequestSigningOptions(args);

  opts = { ...opts, expectedFailuresGate: await parseExpectedFailuresGate(args, filePath ? '--file' : null) };

  // Inline OAuth: if --oauth is set and the agent is a saved alias that
  // doesn't have valid tokens, run the browser flow now so the downstream
  // runner sees freshly-saved tokens via getAgent().
  await maybeRunInlineOAuth(agentArg, args, { jsonOutput });

  // No storyboard ID and no --file → capability-driven full assessment.
  if (!storyboardId && !filePath) {
    await runFullAssessment(agentArg, args, opts);
    return;
  }

  // Passing a bundle id expands to all storyboards in that bundle; route through comply().
  if (storyboardId) {
    await runFullAssessment(agentArg, args, { ...opts, explicitStoryboards: [storyboardId] });
    return;
  }

  const { loadStoryboardFile, runStoryboard } = await import('../dist/lib/testing/storyboard/index.js');
  let storyboard;
  try {
    storyboard = loadStoryboardFile(filePath);
  } catch (err) {
    console.error(`Failed to load storyboard from ${filePath}: ${err.message}`);
    process.exit(2);
  }
  let fileComplianceOptions;
  try {
    fileComplianceOptions = await resolveFileComplianceRunOptions(args, opts);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  }

  const {
    agentUrl,
    protocol,
    authToken: resolvedAuth,
    authScheme: resolvedAuthScheme,
    oauthTokens: resolvedOauthTokens,
    oauthClient: resolvedOauthClient,
    oauthClientCredentials: resolvedOauthClientCredentials,
    savedHeaders,
  } = await resolveAgent(agentArg, authToken, protocolFlag, jsonOutput, authScheme);

  const mergedRunHeaders = mergeHeaders(savedHeaders, opts.customHeaders);

  // Parse webhook-receiver flags up front so malformed values fail the run
  // before the dry-run short-circuit, not only on a live execution. Auto-tunnel
  // is resolved after the dry-run gate — spawning a tunnel for a preview-only
  // run would be wasteful — but its flag-combination validation runs here so
  // conflicts surface in dry-run too.
  const webhookAutoTunnel = args.includes('--webhook-receiver-auto-tunnel');
  const webhookReceiverBase = extractWebhookReceiverOptions(args);
  const parallelDispatchOpts = extractParallelDispatchOptions(args);
  const requestSigningOpts = extractRequestSigningOptions(args);
  validateAutoTunnelArgs(args, webhookReceiverBase);

  // Load invariants before the dry-run gate so `--dry-run --invariants` fails
  // fast on bad module specifiers. Modules are pure registration side-effects
  // so importing them in preview mode is safe.
  await loadInvariantModules(args);

  const stepCount = storyboard.phases.reduce((sum, p) => sum + p.steps.length, 0);

  if (!jsonOutput) {
    console.error(`Running storyboard: ${storyboard.title}`);
    console.error(`Agent: ${agentUrl} (${protocol})`);
    console.error(`Steps: ${stepCount}`);
    if (opts.noSandbox) {
      console.error(`Run mode: production (account.sandbox=false on every request)`);
    }
    console.error('');
  }

  // --dry-run: preview mode — show the plan without executing
  if (dryRun) {
    if (jsonOutput) {
      await writeJsonOutput({
        storyboard_id: storyboard.id,
        storyboard_title: storyboard.title,
        agent_url: agentUrl,
        protocol,
        preview: true,
        phases: storyboard.phases.map(p => ({
          phase: p.title,
          steps: p.steps.map(s => ({ id: s.id, title: s.title, task: s.task })),
        })),
      });
    } else {
      console.log(`\n${storyboard.title} (${storyboard.id})`);
      console.log('═'.repeat(50));
      for (const phase of storyboard.phases) {
        console.log(`\n── Phase: ${phase.title} ──`);
        for (const step of phase.steps) {
          console.log(`  ${step.id}: ${step.title} → ${step.task}`);
        }
      }
      console.log(`\n${stepCount} step(s) would be executed. Use without --dry-run to run.`);
    }
    return;
  }

  const webhookReceiverOpts = webhookAutoTunnel
    ? await resolveWebhookReceiverOptions(args, { jsonOutput })
    : webhookReceiverBase;

  const options = {
    protocol,
    ...buildResolvedAuthOption({
      resolvedAuth,
      resolvedAuthScheme,
      resolvedOauthTokens,
      resolvedOauthClient,
      resolvedOauthClientCredentials,
    }),
    ...(webhookReceiverOpts ?? {}),
    ...mergeStoryboardContracts(webhookReceiverOpts, parallelDispatchOpts),
    ...(fileComplianceOptions.complianceDir && { complianceDir: fileComplianceOptions.complianceDir }),
    ...(fileComplianceOptions.adcpVersion && { adcpVersion: fileComplianceOptions.adcpVersion }),
    ...(fileComplianceOptions.schemaRoot && { schemaRoot: fileComplianceOptions.schemaRoot }),
    ...(!opts.strictResponseSchemaValidation && { strictResponseSchemaValidation: false }),
    ...(opts.allowHttp && { allow_http: true }),
    ...sandboxRunOptions(opts),
    ...(opts.assertsSeededState && { assertsSeededState: true }),
    ...(opts.mediaBuyLifecycleCompatibility && {
      mediaBuyLifecycleCompatibility: opts.mediaBuyLifecycleCompatibility,
    }),
    ...(mergedRunHeaders && { headers: mergedRunHeaders }),
    ...(opts.loadedTestKit !== undefined && { test_kit: opts.loadedTestKit }),
    ...(requestSigningOpts ?? {}),
    ...webhookWindowCapRunOptions(opts),
  };

  const restoreLogs = jsonOutput ? captureStdoutLogs() : null;
  let result;
  try {
    result = await runStoryboard(agentUrl, storyboard, options);
  } finally {
    if (restoreLogs) restoreLogs();
  }

  if (opts.summaryFile) {
    writeSummaryFile(opts.summaryFile, buildStoryboardSummaryMarkdown([result], agentUrl, result.overall_passed));
  }

  if (format === 'junit') {
    process.stdout.write(formatStoryboardResultsAsJUnit([result]));
    if (opts.softFail && !result.overall_passed) printSoftFailBlock([result.storyboard_id], jsonOutput);
    process.exit(opts.softFail ? 0 : result.overall_passed ? 0 : 3);
  }

  if (jsonOutput) {
    await writeJsonOutput(result);
  } else {
    // Human-readable output
    console.log(`\n${storyboard.title} (${storyboard.id})`);
    console.log('═'.repeat(50));
    printFixtureResolution(result.fixture_resolutions, result.coverage_gaps);
    for (const phase of result.phases) {
      console.log(`\n── Phase: ${phase.phase_title} ──────────────────────────────`);
      const SKIP_ICONS = {
        missing_tool: '🔧',
        missing_test_controller: '🔧',
        not_applicable: '⏭️',
        no_phases: '⏭️',
        prerequisite_failed: '⏭️',
        unsatisfied_contract: '⏭️',
      };
      const SKIP_LABELS = {
        missing_tool: ' [missing tool]',
        missing_test_controller: ' [needs test controller]',
        not_applicable: ' [not applicable]',
        no_phases: ' [no phases]',
        prerequisite_failed: ' [prerequisite failed]',
        capability_prerequisite_unavailable: ' [capability prerequisite unavailable]',
        unsatisfied_contract: ' [contract out of scope]',
      };
      for (const step of phase.steps) {
        const icon = step.skipped ? (SKIP_ICONS[step.skip_reason] ?? '⏭️') : step.passed ? '✅' : '❌';
        const skipLabel = SKIP_LABELS[step.skip_reason] ?? '';
        console.log(`\n${icon} ${step.title}${skipLabel} (${step.duration_ms}ms)`);
        console.log(`   Task: ${step.task}`);
        printCapabilityPrerequisiteSkip(step);
        printStepSkipDetail(step);
        printWebhookWindowCapped(step);
        if (step.error) {
          console.log(`   Error: ${escapeTerminalControlChars(step.error)}`);
        }
        for (const v of step.validations) {
          const vIcon = v.passed ? '✅' : '❌';
          console.log(`   ${vIcon} ${v.description}`);
          if (v.error) console.log(`      ${v.error}`);
          // v.warning carries actionable hints (shape-drift recipes, strict
          // deltas, variant-fallback notices). Render it whether the step
          // passed or failed — a passing step can still carry a warning.
          if (v.warning) console.log(`      ⚠️  ${v.warning}`);
        }
        // Hints land AFTER validations on a failing step so the
        // "what to do next" line is visually adjacent to the next step's
        // start — not pushed up the screen by passing validations the
        // operator no longer needs to read.
        printStepHints(step.hints);
      }
    }

    console.log(`\n${'─'.repeat(50)}`);
    const overallIcon = result.overall_passed ? '✅' : '❌';
    // Hint count surfaces diagnostic info that lives on `step.hints[]` so
    // operators see "the run emitted N hints" without scrolling per-step
    // output. Stays silent when N=0 — no useful signal in announcing zero.
    const hintCount = countHintsInResult(result);
    const hintTail = hintCount > 0 ? ` · ${hintCount} hint${hintCount === 1 ? '' : 's'}` : '';
    console.log(
      `${overallIcon} ${result.passed_count} passed, ${result.failed_count} failed, ${result.skipped_count} skipped (${result.total_duration_ms}ms)${hintTail}`
    );
    // A storyboard can fail with every visible step green; say why (adcp#8576).
    for (const line of formatStoryboardVerdictLines(result)) console.log(line);
    printStrictSummary(result.strict_validation_summary);
    printNotices(result.notices);
    printWebhookWindowCapNotice(result.max_webhook_window_seconds);
  }

  if (opts.softFail && !result.overall_passed) printSoftFailBlock([result.storyboard_id], jsonOutput);
  process.exit(opts.softFail ? 0 : result.overall_passed ? 0 : 3);
}

/**
 * Extract every `--url <value>` occurrence from the CLI args and validate
 * each against the same policy the single-instance agent argument enforces:
 *
 *  - value must be a parseable URL
 *  - scheme must be http or https (http only allowed with --allow-http)
 *  - no userinfo (`https://user:pass@host/` is rejected — tokens go via --auth)
 *
 * Without these gates a hostile or typo'd `--url file:///etc/passwd` or
 * `--url https://attacker@victim/mcp` would flow straight into the MCP
 * transport and land in attribution output.
 */
/**
 * Parse `--webhook-receiver [mode]` and its host, port, public-URL, and TLS
 * flags. Returns a `{ webhook_receiver, contracts }`
 * pair suitable for spreading into `runStoryboard` / `comply` options, or
 * `null` if no webhook-receiver flag is set.
 *
 * The receiver's presence satisfies the `webhook_receiver_runner` test-kit
 * contract; storyboards with `requires_contract: webhook_receiver_runner`
 * (e.g. the `webhook-emission` and `idempotency` universals) otherwise skip.
 *
 * Exits with code 2 on invalid flag shape.
 */
function extractWebhookReceiverOptions(args) {
  const idx = args.indexOf('--webhook-receiver');
  const publicUrlIdx = args.indexOf('--webhook-receiver-public-url');
  const portIdx = args.indexOf('--webhook-receiver-port');
  const hostIdx = args.indexOf('--webhook-receiver-host');
  const tlsCertIdx = args.indexOf('--webhook-receiver-tls-cert');
  const tlsKeyIdx = args.indexOf('--webhook-receiver-tls-key');

  if (idx === -1 && publicUrlIdx === -1 && portIdx === -1 && hostIdx === -1 && tlsCertIdx === -1 && tlsKeyIdx === -1) {
    return null;
  }

  let mode = 'loopback_mock';
  if (idx !== -1) {
    const next = args[idx + 1];
    if (next !== undefined && !next.startsWith('--')) {
      if (next === 'loopback') mode = 'loopback_mock';
      else if (next === 'proxy') mode = 'proxy_url';
      else {
        console.error(`ERROR: --webhook-receiver value must be "loopback" or "proxy", got "${next}"`);
        console.error('       Omit the value to use the default (loopback).');
        process.exit(2);
      }
    }
  }

  let publicUrl;
  if (publicUrlIdx !== -1) {
    const val = args[publicUrlIdx + 1];
    if (val === undefined || val.startsWith('--')) {
      console.error('ERROR: --webhook-receiver-public-url requires a URL value');
      process.exit(2);
    }
    publicUrl = val;
    let parsedPublicUrl;
    try {
      parsedPublicUrl = new URL(publicUrl);
    } catch {
      console.error(`ERROR: --webhook-receiver-public-url is not a valid URL: "${publicUrl}"`);
      process.exit(2);
    }
    if (parsedPublicUrl.protocol !== 'http:' && parsedPublicUrl.protocol !== 'https:') {
      console.error(`ERROR: --webhook-receiver-public-url must use http or https, got ${parsedPublicUrl.protocol}`);
      process.exit(2);
    }
    if (parsedPublicUrl.username || parsedPublicUrl.password) {
      console.error('ERROR: --webhook-receiver-public-url must not include userinfo');
      process.exit(2);
    }
    if (parsedPublicUrl.search || parsedPublicUrl.hash) {
      console.error('ERROR: --webhook-receiver-public-url must not include a query string or fragment');
      process.exit(2);
    }
    if (parsedPublicUrl.protocol === 'http:' && !args.includes('--allow-http')) {
      console.error('ERROR: an http:// webhook receiver public URL requires --allow-http (local development only)');
      process.exit(2);
    }
    // --webhook-receiver-public-url without --webhook-receiver implies proxy mode.
    // With explicit `--webhook-receiver loopback`, the combination is a user
    // error — loopback mode ignores public_url.
    if (idx === -1) mode = 'proxy_url';
  }

  if (mode === 'proxy_url' && !publicUrl) {
    console.error('ERROR: --webhook-receiver proxy requires --webhook-receiver-public-url <url>');
    process.exit(2);
  }
  if (mode === 'loopback_mock' && publicUrl) {
    console.error('ERROR: --webhook-receiver-public-url is only valid with --webhook-receiver proxy');
    process.exit(2);
  }

  let port;
  if (portIdx !== -1) {
    const raw = args[portIdx + 1];
    if (raw === undefined || raw.startsWith('--')) {
      console.error('ERROR: --webhook-receiver-port requires a port number');
      process.exit(2);
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || String(parsed) !== raw) {
      console.error(`ERROR: --webhook-receiver-port must be an integer, got "${raw}"`);
      process.exit(2);
    }
    if (parsed < 0 || parsed > 65535) {
      console.error(`ERROR: --webhook-receiver-port must be between 0 and 65535, got ${parsed}`);
      process.exit(2);
    }
    port = parsed;
  }

  let host;
  if (hostIdx !== -1) {
    host = args[hostIdx + 1];
    if (host === undefined || host.startsWith('--')) {
      console.error('ERROR: --webhook-receiver-host requires a hostname or bind address');
      process.exit(2);
    }
    if (host.length === 0 || /[\s/\\\r\n\x00]/.test(host)) {
      console.error(`ERROR: --webhook-receiver-host is not a valid bind address: "${host}"`);
      process.exit(2);
    }
  }

  const tlsCertPath = tlsCertIdx === -1 ? undefined : args[tlsCertIdx + 1];
  const tlsKeyPath = tlsKeyIdx === -1 ? undefined : args[tlsKeyIdx + 1];
  if (tlsCertPath === undefined && tlsCertIdx !== -1) {
    console.error('ERROR: --webhook-receiver-tls-cert requires a file path');
    process.exit(2);
  }
  if (tlsKeyPath === undefined && tlsKeyIdx !== -1) {
    console.error('ERROR: --webhook-receiver-tls-key requires a file path');
    process.exit(2);
  }
  if (tlsCertPath?.startsWith('--')) {
    console.error('ERROR: --webhook-receiver-tls-cert requires a file path');
    process.exit(2);
  }
  if (tlsKeyPath?.startsWith('--')) {
    console.error('ERROR: --webhook-receiver-tls-key requires a file path');
    process.exit(2);
  }
  if ((tlsCertPath === undefined) !== (tlsKeyPath === undefined)) {
    console.error('ERROR: --webhook-receiver-tls-cert and --webhook-receiver-tls-key must be provided together');
    process.exit(2);
  }
  let tls;
  if (tlsCertPath !== undefined && tlsKeyPath !== undefined) {
    try {
      tls = {
        cert: readBoundedRegularFile(path.resolve(tlsCertPath), 'TLS certificate'),
        key: readBoundedRegularFile(path.resolve(tlsKeyPath), 'TLS private key'),
      };
    } catch (err) {
      console.error(`ERROR: unable to read webhook receiver TLS files: ${err.message}`);
      process.exit(2);
    }
  }
  if (tls && publicUrl && new URL(publicUrl).protocol !== 'https:') {
    console.error('ERROR: direct webhook receiver TLS requires an https:// public URL');
    process.exit(2);
  }

  return {
    webhook_receiver: {
      mode,
      ...(host !== undefined && { host }),
      ...(port !== undefined && { port }),
      ...(publicUrl !== undefined && { public_url: publicUrl }),
      ...(tls !== undefined && { tls }),
    },
    contracts: ['webhook_receiver_runner'],
  };
}

/**
 * Parse the opt-in `--parallel-dispatch` flag. The runner already implements
 * the process-local fan-out contract, but only advertises it when an operator
 * explicitly requests concurrent grading. This preserves the existing
 * not_applicable skip for callers that omit the flag.
 */
function extractParallelDispatchOptions(args) {
  return args.includes('--parallel-dispatch') ? { contracts: ['parallel_dispatch_runner'] } : null;
}

/**
 * CLI wrapper over `parseRequestSigningFlags`: turn a rejected flag into a
 * usage message and exit 2 rather than silently falling back — a mistyped
 * transport would otherwise surface as 38 unexplained vector failures.
 */
function extractRequestSigningOptions(args) {
  const parsed = parseRequestSigningFlags(
    flag => readFlagValue(args, flag),
    flag => args.includes(flag) || args.some(a => a.startsWith(`${flag}=`)),
    {
      readInlineValue: flag => {
        const eqArg = args.find(a => a.startsWith(`${flag}=`));
        return eqArg ? eqArg.slice(flag.length + 1) : null;
      },
      knownVectorIds: args.some(a => a === '--signing-skip-vectors' || a.startsWith('--signing-skip-vectors='))
        ? knownSigningVectorIds(args)
        : null,
    }
  );
  if (!parsed.ok) {
    console.error(`ERROR: ${parsed.error}`);
    process.exit(2);
  }
  return parsed.options;
}

/**
 * Vector ids from the compliance cache this run will actually grade against,
 * for validating `--signing-skip-vectors`.
 *
 * Returns `null` when the cache can't be read: a missing cache is the run's
 * problem to report where it matters (the runner says so with a remedy), not
 * a reason to refuse an otherwise valid flag.
 */
function knownSigningVectorIds(args) {
  try {
    const { loadRequestSigningVectors } = require('../dist/lib/testing/storyboard/request-signing/index.js');
    const { complianceVersion, complianceDir } = parseComplianceSelection(args);
    const loaded = loadRequestSigningVectors({
      ...(complianceVersion && { version: complianceVersion }),
      ...(complianceDir && { complianceDir }),
    });
    return [...loaded.positive, ...loaded.negative].map(v => v.id);
  } catch {
    return null;
  }
}

/**
 * Combine independently requested storyboard-runner contracts. Both webhook
 * receiver and parallel dispatch are opt-ins, so a run that requests both
 * must advertise both rather than allowing the later object spread to replace
 * the earlier contracts array.
 */
function mergeStoryboardContracts(...optionSets) {
  const contracts = [...new Set(optionSets.flatMap(optionSet => optionSet?.contracts ?? []))];
  return contracts.length > 0 ? { contracts } : {};
}

const MAX_WEBHOOK_TLS_FILE_BYTES = 1_048_576;

function readBoundedRegularFile(filePath, label) {
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${label} must be a regular file`);
    if (stat.size > MAX_WEBHOOK_TLS_FILE_BYTES) {
      throw new Error(`${label} exceeds the 1 MiB size limit`);
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    return offset === buffer.length ? buffer : buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/**
 * Dynamic-import modules listed in --invariants so their `registerAssertion(...)`
 * calls populate the storyboard assertion registry before the runner resolves
 * `storyboard.invariants`. Accepts a comma-separated list of specifiers:
 * relative paths (`./my-invariants.js`), absolute paths, or bare package
 * specifiers (`@org/invariants`). Relative paths are resolved against the CLI's
 * working directory; package specifiers are passed to dynamic import as-is.
 *
 * Exits with code 2 if --invariants is present without a value or if any
 * module fails to load. Does nothing when --invariants is absent.
 */
async function loadInvariantModules(args) {
  const idx = args.indexOf('--invariants');
  if (idx === -1) return;
  const raw = idx + 1 < args.length && !args[idx + 1].startsWith('--') ? args[idx + 1] : null;
  if (!raw) {
    console.error('ERROR: --invariants requires a value (comma-separated module specifiers).');
    process.exit(2);
  }
  const specs = raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (specs.length === 0) {
    console.error('ERROR: --invariants requires at least one non-empty module specifier.');
    process.exit(2);
  }
  for (const spec of specs) {
    // Treat absolute paths and relative paths as filesystem paths; everything
    // else is a package specifier. `path.isAbsolute` gives Windows parity over
    // a naive `/`-prefix check.
    const specifier =
      spec.startsWith('.') || path.isAbsolute(spec) ? pathToFileURL(path.resolve(process.cwd(), spec)).href : spec;
    try {
      await import(specifier);
    } catch (err) {
      console.error(`ERROR: failed to load invariants module "${spec}": ${err.message}`);
      process.exit(2);
    }
  }
}

/**
 * `--webhook-receiver-auto-tunnel` autodetects a tunneling binary on PATH
 * (ngrok or cloudflared), spawns it pointed at the receiver port, extracts
 * the public URL, and plumbs it into `webhook_receiver` proxy mode — so a
 * developer grading a remote agent from a laptop doesn't have to stand up
 * a tunnel by hand.
 *
 * Design notes:
 *  - HTTP on the wire is unchanged. This satisfies the webhook_receiver_runner
 *    parity invariant (loopback_mock ≡ proxy_url — same emitter path).
 *  - No vendor pin: any binary on PATH works, and `$ADCP_WEBHOOK_TUNNEL`
 *    overrides detection with a custom command template (`{port}` is
 *    substituted). This keeps the CLI spec-compliant with the test-kit's
 *    "MUST NOT require a specific tunnel vendor" rule.
 *
 * The detection logic is PATH-based (not exec-based) so we can fail fast
 * with a clear message when no tunnel is installed, instead of surfacing
 * ENOENT after a runStoryboard attempt is already in flight.
 */
function isOnPath(cmd) {
  const pathEnv = process.env.PATH || '';
  const pathExt = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE').split(';') : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of pathExt) {
      const full = path.join(dir, cmd + ext);
      try {
        if (statSync(full).isFile()) return true;
      } catch {
        /* not this dir */
      }
    }
  }
  return false;
}

function detectTunnelCommand() {
  const override = process.env.ADCP_WEBHOOK_TUNNEL;
  if (override) return { kind: 'custom', template: override };
  if (isOnPath('ngrok')) return { kind: 'ngrok' };
  if (isOnPath('cloudflared')) return { kind: 'cloudflared' };
  return null;
}

function parseTunnelTimeoutMs(raw) {
  const DEFAULT = 15000;
  if (raw === undefined || raw === '') return DEFAULT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(
      `WARNING: ADCP_WEBHOOK_TUNNEL_TIMEOUT_MS=${JSON.stringify(raw)} is not a positive number; using default ${DEFAULT}ms.`
    );
    return DEFAULT;
  }
  return parsed;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Spawn a tunnel process pointed at `port`, extract its public URL from
 * stdout/stderr within `timeoutMs`, and return `{ publicUrl, cleanup }`.
 * Cleanup is idempotent and registered on process exit/SIGINT/SIGTERM so
 * we don't leave zombie tunnels behind on a Ctrl-C mid-run.
 *
 * Exits with code 2 on failure (no tunnel found, startup timeout, child
 * exit before URL emission) — matching the rest of the CLI's validation
 * error contract.
 */
async function spawnAutoTunnel({ port, timeoutMs, jsonOutput }) {
  const detected = detectTunnelCommand();
  if (!detected) {
    console.error('ERROR: --webhook-receiver-auto-tunnel: no supported tunnel binary found on PATH.');
    console.error('       Install ngrok (https://ngrok.com/download) or cloudflared,');
    console.error('       or set $ADCP_WEBHOOK_TUNNEL="<cmd> {port}" to use a custom tunnel.');
    console.error('       Alternatively, run the tunnel yourself and pass');
    console.error('       --webhook-receiver proxy --webhook-receiver-public-url <url>.');
    process.exit(2);
  }

  let cmd;
  let cmdArgs;
  let urlRegex;
  if (detected.kind === 'ngrok') {
    cmd = 'ngrok';
    // logfmt output is stable across ngrok v2/v3 and keeps us off the TUI.
    cmdArgs = ['http', String(port), '--log=stdout', '--log-format=logfmt'];
    // Anchor on ngrok's `msg="started tunnel"` log line. Vendor-domain
    // allowlisting is fragile — ngrok is migrating free-tier subdomains
    // from `.ngrok-free.app` to `.ngrok-free.dev`, paid tiers use
    // `.ngrok.app`, custom domains use anything. Scoping to the started-
    // tunnel line is the durable invariant: ngrok emits it exactly once
    // per tunnel creation with the forwarding URL in the `url=` field.
    urlRegex = /msg="started tunnel"[^\n]*url=(https:\/\/[^\s"]+)/;
  } else if (detected.kind === 'cloudflared') {
    cmd = 'cloudflared';
    cmdArgs = ['tunnel', '--url', `http://localhost:${port}`, '--no-autoupdate'];
    urlRegex = /(https:\/\/[a-z0-9-]+\.trycloudflare\.com)/;
  } else {
    const parts = detected.template
      .replace(/\{port\}/g, String(port))
      .split(/\s+/)
      .filter(Boolean);
    if (parts.length === 0) {
      console.error('ERROR: $ADCP_WEBHOOK_TUNNEL is empty.');
      process.exit(2);
    }
    cmd = parts[0];
    cmdArgs = parts.slice(1);
    // Custom templates must print `ADCP_TUNNEL_URL=<https://...>` on a line
    // somewhere in stdout/stderr. An unscoped "first https:// URL" match would
    // wire the tunnel destination to any docs/diagnostics URL the binary
    // happens to log on startup; the explicit marker is the contract.
    urlRegex = /ADCP_TUNNEL_URL=(https:\/\/[^\s"]+)/;
  }

  let child;
  try {
    child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    console.error(`ERROR: failed to spawn ${cmd}: ${err.message}`);
    process.exit(2);
  }

  let settled = false;
  let publicUrl;
  // Rolling buffer across chunks: ngrok's `msg="started tunnel" … url=…` line
  // can straddle two `data` events (stdio pipes don't guarantee line-aligned
  // chunks), and matching each chunk in isolation would miss the anchor/URL
  // when they land on opposite sides of the boundary. Scan the concatenation
  // and cap retention so a runaway child can't balloon memory.
  let scanBuffer = '';
  const MAX_SCAN_BUFFER = 16_384;

  const scan = chunk => {
    if (settled) return;
    scanBuffer += chunk.toString('utf8');
    if (scanBuffer.length > MAX_SCAN_BUFFER) {
      scanBuffer = scanBuffer.slice(-MAX_SCAN_BUFFER);
    }
    const m = scanBuffer.match(urlRegex);
    if (m) {
      publicUrl = m[1];
      settled = true;
    }
  };

  const urlReady = new Promise((resolve, reject) => {
    const onResolved = () => resolve(publicUrl);
    const onRejected = err => reject(err);

    child.stdout.on('data', c => {
      scan(c);
      if (publicUrl) onResolved();
    });
    child.stderr.on('data', c => {
      scan(c);
      if (publicUrl) onResolved();
    });
    child.once('error', err => {
      if (settled) return;
      settled = true;
      if (err.code === 'ENOENT') {
        onRejected(new Error(`${cmd} not on PATH at spawn time`));
      } else {
        onRejected(err);
      }
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      onRejected(new Error(`${cmd} exited (code=${code}, signal=${signal}) before emitting a public URL`));
    });
  });

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${cmd} did not emit a public URL within ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs
    );
  });

  try {
    await Promise.race([urlReady, timeout]);
  } catch (err) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    if (timer) clearTimeout(timer);
    console.error(`ERROR: --webhook-receiver-auto-tunnel: ${err.message}`);
    process.exit(2);
  }
  clearTimeout(timer);

  const cleanup = registerTunnelChildForCleanup(child);

  if (!jsonOutput) {
    console.error(`Auto-tunnel (${cmd}): ${publicUrl} → http://localhost:${port}`);
  }

  return { publicUrl, cleanup };
}

/**
 * Shared cleanup registry for spawned tunnel children. One `exit`/`SIGINT`/
 * `SIGTERM` listener is installed the first time a child is registered and
 * stays installed for the process lifetime — `process.once` was a bug
 * waiting to happen (a second Ctrl-C would bypass teardown and leak
 * tunnels).
 *
 * Signal path escalates SIGTERM → SIGKILL with a 250 ms grace so a tunnel
 * that ignores TERM still gets reaped. The `'exit'` path is best-effort:
 * Node cannot schedule timers after the `'exit'` event, so we only send
 * TERM there and rely on the OS to reap strays when the parent dies.
 */
const activeTunnelChildren = new Set();
let tunnelSignalHandlersInstalled = false;
let tunnelEscalating = false;

function termAllTunnels() {
  for (const child of activeTunnelChildren) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

function killAllTunnels() {
  for (const child of activeTunnelChildren) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function installTunnelSignalHandlersOnce() {
  if (tunnelSignalHandlersInstalled) return;
  tunnelSignalHandlersInstalled = true;
  // `process.on` (not `once`) so a second Ctrl-C doesn't bypass cleanup.
  process.on('exit', termAllTunnels);
  const escalateAndExit = exitCode => () => {
    if (tunnelEscalating) {
      // Second signal during the grace window: force-kill now and bail.
      killAllTunnels();
      process.exit(exitCode);
      return;
    }
    tunnelEscalating = true;
    termAllTunnels();
    // Two properties worth keeping separate:
    //   1) We don't call process.exit synchronously — the timer must run.
    //   2) We don't `.unref()` the timer — Node must keep the event loop
    //      alive for the full 250 ms so stubborn tunnels actually see KILL.
    setTimeout(() => {
      killAllTunnels();
      process.exit(exitCode);
    }, 250);
  };
  process.on('SIGINT', escalateAndExit(130));
  process.on('SIGTERM', escalateAndExit(143));
}

function registerTunnelChildForCleanup(child) {
  installTunnelSignalHandlersOnce();
  activeTunnelChildren.add(child);
  child.once('exit', () => activeTunnelChildren.delete(child));
  return () => {
    if (!activeTunnelChildren.delete(child)) return;
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  };
}

/**
 * Resolve `webhook_receiver` options with auto-tunnel support layered in.
 *
 * When `--webhook-receiver-auto-tunnel` is present, we allocate a port if
 * the operator didn't force one, spawn the tunnel, and synthesize a
 * proxy-mode receiver config around the captured public URL. The return
 * shape matches `extractWebhookReceiverOptions` so callers can spread it
 * into runner options unchanged.
 */
function validateAutoTunnelArgs(args, base) {
  if (!args.includes('--webhook-receiver-auto-tunnel')) return;
  if (base?.webhook_receiver.public_url) {
    console.error('ERROR: --webhook-receiver-auto-tunnel conflicts with --webhook-receiver-public-url.');
    console.error('       Pick one — auto-tunnel mints a URL for you, public-url supplies your own.');
    process.exit(2);
  }
  if (base?.webhook_receiver.tls) {
    console.error('ERROR: --webhook-receiver-auto-tunnel cannot be combined with direct TLS certificate flags.');
    console.error('       The tunnel terminates HTTPS and forwards plain HTTP to the local receiver.');
    process.exit(2);
  }
  // Auto-tunnel implies proxy mode and mints the URL itself. A coexisting
  // `--webhook-receiver [mode]` flag is always wrong: `loopback` contradicts
  // the minted URL, `proxy` without public-url is caught earlier in
  // extractWebhookReceiverOptions, and a bare `--webhook-receiver` (which
  // resolves to `loopback_mock`) would be silently overwritten. Reject all
  // three up front with a single clear message.
  if (args.includes('--webhook-receiver')) {
    console.error('ERROR: --webhook-receiver-auto-tunnel already implies proxy mode; drop `--webhook-receiver`.');
    process.exit(2);
  }
}

async function resolveWebhookReceiverOptions(args, { jsonOutput } = {}) {
  const base = extractWebhookReceiverOptions(args);
  validateAutoTunnelArgs(args, base);
  if (!args.includes('--webhook-receiver-auto-tunnel')) return base;

  const port = base?.webhook_receiver.port ?? (await getFreePort());
  const timeoutMs = parseTunnelTimeoutMs(process.env.ADCP_WEBHOOK_TUNNEL_TIMEOUT_MS);
  const { publicUrl } = await spawnAutoTunnel({ port, timeoutMs, jsonOutput });

  return {
    webhook_receiver: {
      mode: 'proxy_url',
      ...(base?.webhook_receiver.host !== undefined && { host: base.webhook_receiver.host }),
      port,
      public_url: publicUrl,
    },
    contracts: ['webhook_receiver_runner'],
  };
}

/**
 * Parse `--multi-instance-strategy <round-robin|multi-pass>`. Defaults to
 * `round-robin` to keep CI time predictable; operators opt into `multi-pass`
 * when they want cross-replica coverage for write→read pairs separated by an
 * even number of stateful steps (see adcontextprotocol/adcp-client#607).
 */
function extractMultiInstanceStrategy(args) {
  const idx = args.indexOf('--multi-instance-strategy');
  if (idx === -1) return 'round-robin';
  const raw = args[idx + 1];
  if (raw === undefined || raw.startsWith('--')) {
    console.error('ERROR: --multi-instance-strategy requires a value (round-robin|multi-pass)');
    process.exit(2);
  }
  if (raw !== 'round-robin' && raw !== 'multi-pass') {
    console.error(`ERROR: --multi-instance-strategy must be "round-robin" or "multi-pass", got "${raw}"`);
    process.exit(2);
  }
  return raw;
}

function extractRepeatedUrlFlags(args) {
  const allowHttp = args.includes('--allow-http');
  const values = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--url') continue;
    const raw = args[i + 1];
    if (raw === undefined || raw.startsWith('--')) {
      console.error('ERROR: --url requires a value (URL)');
      process.exit(2);
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      console.error(`ERROR: --url value is not a valid URL: ${raw}`);
      process.exit(2);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      console.error(`ERROR: --url must be http(s); got ${parsed.protocol} in "${raw}"`);
      process.exit(2);
    }
    if (parsed.protocol === 'http:' && !allowHttp) {
      console.error(`ERROR: --url with http:// requires --allow-http (got "${raw}")`);
      process.exit(2);
    }
    if (parsed.username || parsed.password) {
      console.error('ERROR: --url must not contain credentials (user:pass@). Pass tokens via --auth.');
      process.exit(2);
    }
    values.push(raw);
  }
  return values;
}

/**
 * Parse per-specialism agent routing flags (#1066):
 *   --agents-map <path>       — YAML or JSON file mapping key → AgentEntry
 *   --agent <key>=<url>       — repeatable inline entry (overrides file entry)
 *   --default-agent <key>     — fallback for unmapped tools (e.g. comply_test_controller)
 *
 * Returns `null` when none are supplied. When at least one is, the storyboard
 * runner is invoked with `options.agents` (and optional `default_agent`)
 * instead of a positional URL. URL validation matches `extractRepeatedUrlFlags`.
 */
function parseAgentsMapArgs(args) {
  const fileIdx = args.indexOf('--agents-map');
  const inlineIdx = args.indexOf('--agent');
  const defaultIdx = args.indexOf('--default-agent');
  // Env var fallback (`ADCP_AGENTS_MAP=./agents.yaml`) for CI matrices that
  // prefer env injection over file-mount or argv plumbing. CLI flags
  // override the env var when both are set.
  const envMap = process.env.ADCP_AGENTS_MAP;
  if (fileIdx === -1 && inlineIdx === -1 && defaultIdx === -1 && !envMap) return null;

  const allowHttp = args.includes('--allow-http');
  const agents = {};

  const effectiveFilePath = fileIdx !== -1 ? args[fileIdx + 1] : envMap;
  if (effectiveFilePath !== undefined) {
    const filePath = effectiveFilePath;
    if (!filePath || (fileIdx !== -1 && filePath.startsWith('--'))) {
      console.error('ERROR: --agents-map (or ADCP_AGENTS_MAP) requires a file path');
      process.exit(2);
    }
    let raw;
    try {
      raw = require('fs').readFileSync(filePath, 'utf8');
    } catch (err) {
      console.error(`ERROR: failed to read ${filePath}: ${err.message}`);
      process.exit(2);
    }
    let parsed;
    try {
      // Lazy-load yaml — already a dep of @adcp/sdk via the storyboard loader.
      const { parse } = require('yaml');
      parsed = parse(raw);
    } catch (err) {
      console.error(`ERROR: failed to parse ${filePath} as YAML/JSON: ${err.message}`);
      process.exit(2);
    }
    if (!parsed || typeof parsed !== 'object') {
      console.error(`ERROR: ${filePath} must contain an object with an \`agents:\` map`);
      process.exit(2);
    }
    const mapBlock = parsed.agents ?? parsed;
    if (typeof mapBlock !== 'object' || Array.isArray(mapBlock)) {
      console.error(`ERROR: ${filePath} \`agents\` must be an object keyed by agent name`);
      process.exit(2);
    }
    for (const [key, entry] of Object.entries(mapBlock)) {
      if (!entry || typeof entry !== 'object') {
        console.error(`ERROR: ${filePath} agents.${key} must be an object with at least \`url\``);
        process.exit(2);
      }
      const { url } = entry;
      if (typeof url !== 'string' || !url) {
        console.error(`ERROR: ${filePath} agents.${key} missing \`url\``);
        process.exit(2);
      }
      validateAgentEntryUrl(url, allowHttp, `agents.${key}.url`);
      agents[key] = { ...entry, url };
    }
    if (parsed.default_agent && !args.includes('--default-agent')) {
      // Honor file-level default_agent unless CLI overrides it.
      args = [...args, '--default-agent', parsed.default_agent];
    }
  }

  // Repeated `--agent key=url` flags. Each occurrence overrides the
  // corresponding key from --agents-map so callers can swap one tenant on the
  // command line without rewriting the file.
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--agent') continue;
    const raw = args[i + 1];
    if (!raw || raw.startsWith('--')) {
      console.error('ERROR: --agent requires <key>=<url>');
      process.exit(2);
    }
    const eq = raw.indexOf('=');
    if (eq <= 0) {
      console.error(`ERROR: --agent expects <key>=<url> (got "${raw}")`);
      process.exit(2);
    }
    const key = raw.slice(0, eq);
    const url = raw.slice(eq + 1);
    validateAgentEntryUrl(url, allowHttp, `--agent ${key}`);
    agents[key] = { ...(agents[key] ?? {}), url };
  }

  if (Object.keys(agents).length === 0) {
    console.error('ERROR: no agents declared. Use --agents-map and/or --agent <key>=<url>.');
    process.exit(2);
  }

  let defaultAgent;
  // Re-read defaultIdx since we may have appended a synthetic flag from the file.
  const finalDefaultIdx = args.lastIndexOf('--default-agent');
  if (finalDefaultIdx !== -1) {
    defaultAgent = args[finalDefaultIdx + 1];
    if (!defaultAgent || defaultAgent.startsWith('--')) {
      console.error('ERROR: --default-agent requires a key value');
      process.exit(2);
    }
    if (!(defaultAgent in agents)) {
      console.error(
        `ERROR: --default-agent "${defaultAgent}" is not in the agents map. ` +
          `Available keys: ${Object.keys(agents).join(', ')}`
      );
      process.exit(2);
    }
  }

  return defaultAgent ? { agents, default_agent: defaultAgent } : { agents };
}

function validateAgentEntryUrl(raw, allowHttp, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    console.error(`ERROR: ${label} is not a valid URL: ${raw}`);
    process.exit(2);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    console.error(`ERROR: ${label} must be http(s); got ${parsed.protocol}`);
    process.exit(2);
  }
  if (parsed.protocol === 'http:' && !allowHttp) {
    console.error(`ERROR: ${label} uses http:// — pass --allow-http for local dev`);
    process.exit(2);
  }
  if (parsed.username || parsed.password) {
    console.error(`ERROR: ${label} must not contain credentials (user:pass@). Pass tokens via --auth.`);
    process.exit(2);
  }
}

/**
 * Run a storyboard (or bundle) in multi-instance mode. Each step round-robins
 * across the supplied URLs. Positional agent is disallowed — --url is the
 * multi-instance path; positional is the single-instance path.
 *
 * Full capability-driven assessment (no storyboard ID) is intentionally not
 * supported here: the compliance pipeline shares a single client across
 * storyboards for connection reuse, which is incompatible with per-step URL
 * dispatch. Use a specific storyboard or bundle ID.
 */
/**
 * `adcp storyboard run --local-agent <module> [id|bundle]`
 *
 * Imports the module, looks for a `createAgent` (default export preferred,
 * falls back to named `createAgent`), and delegates to
 * `runAgainstLocalAgent`. The module contract is the same as `serve()`'s
 * factory: `(ctx) => AdcpServer | McpServer` that closes over a stable
 * stateStore.
 *
 * Relative paths resolve against the CLI's working directory; bare
 * specifiers resolve as npm packages.
 */
async function handleLocalAgentStoryboardRun(modulePath, args, opts) {
  const { positionalArgs, jsonOutput, format, dryRun, debug } = opts;
  const storyboardId = positionalArgs[0];

  if (dryRun) {
    console.error('ERROR: --dry-run is not supported with --local-agent (nothing to preview). Drop --dry-run.');
    process.exit(2);
  }

  const specifier =
    modulePath.startsWith('.') || path.isAbsolute(modulePath)
      ? pathToFileURL(path.resolve(process.cwd(), modulePath)).href
      : modulePath;

  let mod;
  try {
    mod = await import(specifier);
  } catch (err) {
    console.error(`ERROR: --local-agent failed to import "${modulePath}": ${err.message}`);
    if (debug) console.error(err.stack);
    process.exit(2);
  }

  const createAgent = mod.default?.createAgent || mod.default || mod.createAgent;
  if (typeof createAgent !== 'function') {
    console.error(
      `ERROR: --local-agent module "${modulePath}" must export \`createAgent\` (default export or named).\n` +
        '       Expected signature: (ctx: ServeContext) => AdcpServer | McpServer'
    );
    process.exit(2);
  }

  await loadInvariantModules(args);

  const { runAgainstLocalAgent } = await import('../dist/lib/testing/index.js');
  const { setAgentTesterLogger } = await import('../dist/lib/testing/client.js');
  const { runnerNoticeKey } = await import('../dist/lib/testing/storyboard/runner.js');
  const { resolveOptions } = parseComplianceSelection(args);
  if (!debug && !jsonOutput) {
    setAgentTesterLogger({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
  }

  const storyboardsSpec = storyboardId ? [storyboardId] : 'all';
  const parallelDispatchOpts = extractParallelDispatchOptions(args);
  const requestSigningOpts = extractRequestSigningOptions(args);
  const restoreLogs = jsonOutput ? captureStdoutLogs() : null;
  let result;
  try {
    result = await runAgainstLocalAgent({
      createAgent,
      storyboards: storyboardsSpec,
      compliance: resolveOptions,
      runStoryboardOptions: {
        ...sandboxRunOptions(opts),
        ...(opts.complianceVersion && !opts.complianceDir && { adcpVersion: opts.complianceVersion }),
        ...(opts.schemaRoot && { schemaRoot: opts.schemaRoot }),
        ...(!opts.strictResponseSchemaValidation && { strictResponseSchemaValidation: false }),
        ...(opts.assertsSeededState && { assertsSeededState: true }),
        ...(opts.mediaBuyLifecycleCompatibility && {
          mediaBuyLifecycleCompatibility: opts.mediaBuyLifecycleCompatibility,
        }),
        ...(opts.loadedTestKit !== undefined && { test_kit: opts.loadedTestKit }),
        ...mergeStoryboardContracts(parallelDispatchOpts),
        ...(requestSigningOpts ?? {}),
        ...webhookWindowCapRunOptions(opts),
      },
      onStoryboardComplete:
        jsonOutput || format === 'junit'
          ? undefined
          : (sb, i, total) => {
              const icon = sb.overall_passed ? '✅' : '❌';
              console.error(
                `${icon} [${i + 1}/${total}] ${sb.storyboard_title} — ${sb.passed_count} passed, ${sb.failed_count} failed, ${sb.skipped_count} skipped`
              );
            },
    });
  } catch (err) {
    if (restoreLogs) restoreLogs();
    console.error(`\n❌ Local agent run failed: ${err.message}`);
    if (debug) console.error(err.stack);
    process.exit(1);
  } finally {
    if (restoreLogs) restoreLogs();
  }

  if (opts.summaryFile) {
    writeSummaryFile(
      opts.summaryFile,
      buildStoryboardSummaryMarkdown(result.results, result.agent_url, result.overall_passed)
    );
  }

  if (format === 'junit') {
    process.stdout.write(formatStoryboardResultsAsJUnit(result.results));
    if (opts.softFail && !result.overall_passed) {
      printSoftFailBlock(
        result.results.filter(r => !r.overall_passed).map(r => r.storyboard_id),
        jsonOutput
      );
    }
    process.exit(opts.softFail ? 0 : result.overall_passed ? 0 : 3);
  }
  if (jsonOutput) {
    await writeJsonOutput(result);
    if (opts.softFail && !result.overall_passed) {
      printSoftFailBlock(
        result.results.filter(r => !r.overall_passed).map(r => r.storyboard_id),
        jsonOutput
      );
    }
    process.exit(opts.softFail ? 0 : result.overall_passed ? 0 : 3);
  }

  // Human-readable summary
  console.log(`\nLocal agent run — ${result.results.length} storyboard(s), ${result.total_duration_ms}ms`);
  console.log(`   Mount: ${result.agent_url}\n`);
  for (const sb of result.results) {
    const icon = sb.overall_passed ? '✅' : '❌';
    console.log(
      `${icon} ${sb.storyboard_title} (${sb.storyboard_id}) — ${sb.passed_count} passed, ${sb.failed_count} failed, ${sb.skipped_count} skipped`
    );
    for (const line of formatStoryboardVerdictLines(sb)) console.log(line);
  }
  if (result.not_applicable.length > 0) {
    console.log(`\n${result.not_applicable.length} storyboard(s) not applicable (out of scope):`);
    for (const na of result.not_applicable) {
      console.log(`  ⏭️  ${na.storyboard_title} — ${na.reason}`);
    }
  }
  const overallIcon = result.overall_passed ? '✅' : '❌';
  const aggregateHints = (result.results || []).reduce((n, sb) => n + countHintsInResult(sb), 0);
  const hintTail = aggregateHints > 0 ? ` · ${aggregateHints} hint${aggregateHints === 1 ? '' : 's'}` : '';
  console.log(
    `\n${overallIcon} ${result.passed_count} passed, ${result.failed_count} failed, ${result.skipped_count} skipped across ${result.results.length} storyboard(s)${hintTail}`
  );
  printStrictSummary(aggregateStrictSummaries(result.results.map(r => r.strict_validation_summary)));
  // Aggregate notices across all storyboards in the run, deduped by code, capability and subject
  // (matches ComplianceResult.notices semantics). Storyboard_ids on each
  // notice carry which storyboards triggered it, so the rollup stays clean.
  const aggregatedNotices = new Map();
  for (const sb of result.results || []) {
    for (const n of sb.notices || []) {
      const key = runnerNoticeKey(n);
      const existing = aggregatedNotices.get(key);
      if (existing) {
        for (const sid of n.storyboard_ids || []) {
          if (!existing.storyboard_ids.includes(sid)) existing.storyboard_ids.push(sid);
        }
      } else {
        aggregatedNotices.set(key, { ...n, storyboard_ids: [...(n.storyboard_ids || [])] });
      }
    }
  }
  printNotices([...aggregatedNotices.values()]);
  printWebhookWindowCapNotice(opts.maxWebhookWindowSeconds);
  if (opts.softFail && !result.overall_passed) {
    printSoftFailBlock(
      result.results.filter(r => !r.overall_passed).map(r => r.storyboard_id),
      jsonOutput
    );
  }
  process.exit(opts.softFail ? 0 : result.overall_passed ? 0 : 3);
}

/**
 * Print the strict/lenient response-schema summary as a one-liner beneath
 * the lenient pass/fail tally. Silent when the run had no strict-eligible
 * checks (observable: false); visible only when something was graded.
 * `strict_only_failures > 0` is the production-readiness signal — tint
 * the icon to reflect it so scrolling eyes catch it.
 */
function printStrictSummary(summary) {
  if (!summary || !summary.observable) return;
  const { checked, passed, strict_only_failures: strictOnly } = summary;
  const icon = strictOnly > 0 ? '⚠️ ' : '✅';
  const tail = strictOnly > 0 ? ` (${strictOnly} lenient-only — strict dispatcher would reject)` : '';
  console.log(`${icon} strict: ${passed}/${checked} passed${tail}`);
}

/** Render bindings without dumping the (potentially large) discovery evidence. */
function printFixtureResolution(records, coverageGaps) {
  if (!Array.isArray(records) || records.length === 0) return;
  console.log('\nFixture resolution:');
  for (const record of records) {
    const scope = record.product_handle ? `${record.product_handle}/` : '';
    if (record.status === 'resolved') {
      const ids = record.seller_ids || {};
      const sellerId =
        ids.pricing_option_id || ids.product_id || ids.capability_id || ids.format_id?.id || ids.account_id || '?';
      console.log(`  ✅ ${record.fixture_type} ${scope}${record.handle} → ${sellerId} (${record.strategy})`);
    } else if (record.status === 'unsatisfied') {
      continue;
    } else {
      const failedEvidence = Array.isArray(record.strategies_attempted)
        ? [...record.strategies_attempted].reverse().find(item => item?.disposition === 'failed')
        : undefined;
      const detail = failedEvidence?.detail ? `: ${String(failedEvidence.detail).slice(0, 240)}` : '';
      console.log(`  ❌ ${record.fixture_type} ${scope}${record.handle} — resolution failed${detail}`);
    }
  }
  const fixtureGap = Array.isArray(coverageGaps)
    ? coverageGaps.find(gap => gap?.reason === 'fixture_unsatisfied')
    : undefined;
  if (fixtureGap) console.log(`  ⏭️  ${fixtureGap.detail}`);
}

/**
 * Render the `notices` advisory surface (adcp-client#1704) in the
 * default text output. Notices are decoupled from overall_passed —
 * they describe protocol-compliance trajectory (deprecations, upcoming
 * requirements) rather than pass/fail. Severity drives the icon:
 *
 *   - `future_required` → ⏰ (action needed before a named version cut)
 *   - `deprecation`     → 🪦 (migrate away from the named claim/field)
 *   - `info`            → ℹ️ (purely informational)
 *
 * Without this, notices land only in `--json` output and adopters who
 * tail the default text output never see the signal. Stays silent when
 * `notices` is empty or absent.
 */
function printNotices(notices) {
  if (!Array.isArray(notices) || notices.length === 0) return;
  const icon = sev => {
    if (sev === 'future_required') return '⏰';
    if (sev === 'deprecation') return '🪦';
    return 'ℹ️ ';
  };
  for (const n of notices) {
    const tag = (n.severity || 'info').toUpperCase().replace('_', '-');
    const version = n.effective_version ? ` (effective in ${n.effective_version})` : '';
    console.log(`${icon(n.severity)} ${tag}: ${n.code}${version}`);
    if (n.message) console.log(`   ${n.message}`);
    if (n.docs_url) console.log(`   ↳ ${n.docs_url}`);
  }
}

/**
 * Aggregate per-storyboard strict summaries into one. Runs are
 * independent grading passes against the same SDK; summing their
 * counters produces the run-total signal the CLI summary needs.
 * Returns a summary with `observable: true` iff any input was
 * observable.
 */
function aggregateStrictSummaries(summaries) {
  const out = {
    observable: false,
    checked: 0,
    passed: 0,
    failed: 0,
    strict_only_failures: 0,
    lenient_also_failed: 0,
  };
  for (const s of summaries) {
    if (!s) continue;
    if (s.observable) out.observable = true;
    out.checked += s.checked;
    out.passed += s.passed;
    out.failed += s.failed;
    out.strict_only_failures += s.strict_only_failures;
    out.lenient_also_failed += s.lenient_also_failed;
  }
  return out;
}

async function handleMultiInstanceStoryboardRun(args, opts, urls) {
  const { authToken, authScheme, protocolFlag, jsonOutput, dryRun, positionalArgs, file: filePath } = opts;
  const { resolveOptions } = parseComplianceSelection(args);

  if (urls.length < 2) {
    console.error('ERROR: Multi-instance mode requires 2+ --url flags. Drop --url for single-instance.');
    process.exit(2);
  }

  const strategy = extractMultiInstanceStrategy(args);

  // Parse webhook-receiver flags here so the multi-pass incompatibility fails
  // up front — not after bundle resolution, connection setup, or dispatch.
  const webhookAutoTunnel = args.includes('--webhook-receiver-auto-tunnel');
  const webhookReceiverBase = extractWebhookReceiverOptions(args);
  const parallelDispatchOpts = extractParallelDispatchOptions(args);
  const requestSigningOpts = extractRequestSigningOptions(args);
  validateAutoTunnelArgs(args, webhookReceiverBase);
  if ((webhookReceiverBase || webhookAutoTunnel) && strategy === 'multi-pass') {
    // The runner throws on this combination (each pass binds a fresh receiver
    // URL; agents caching pass-1 URLs would deliver to a dead port in pass 2).
    // Surface it as a CLI-level error so operators don't wait for dispatch.
    console.error(
      'ERROR: --webhook-receiver is incompatible with --multi-instance-strategy multi-pass. ' +
        'Use round-robin (the default) when hosting a webhook receiver.'
    );
    process.exit(2);
  }

  // Strip --url values that may have slipped past parseAgentOptions' positional filter.
  const cleanPositional = positionalArgs.filter(p => !urls.includes(p));
  const firstPositional = cleanPositional[0];

  if (firstPositional && (firstPositional.startsWith('http://') || firstPositional.startsWith('https://'))) {
    console.error(
      'ERROR: Cannot combine a positional agent URL with --url flags. ' +
        'Use either a positional agent (single-instance) or repeated --url flags (multi-instance).'
    );
    process.exit(2);
  }

  const storyboardId = firstPositional;

  if (filePath && storyboardId) {
    console.error('ERROR: Cannot combine a storyboard ID with --file. Use one or the other.');
    process.exit(2);
  }

  if (!filePath && !storyboardId) {
    console.error(
      'ERROR: Multi-instance mode requires a storyboard ID, bundle ID, or --file. ' +
        'Capability-driven full assessment is not yet multi-instance aware.'
    );
    process.exit(2);
  }

  const { loadStoryboardFile, runStoryboard, getComplianceStoryboardById, loadBundleStoryboards, findBundleById } =
    await import('../dist/lib/testing/storyboard/index.js');

  // Load one or more storyboards (bundle IDs expand).
  const storyboards = [];
  if (filePath) {
    try {
      storyboards.push(loadStoryboardFile(filePath));
    } catch (err) {
      console.error(`Failed to load storyboard from ${filePath}: ${err.message}`);
      process.exit(2);
    }
  } else {
    const bundle = findBundleById(storyboardId, resolveOptions);
    if (bundle) {
      const bundleStoryboards = loadBundleStoryboards(bundle);
      if (!bundleStoryboards || bundleStoryboards.length === 0) {
        console.error(`ERROR: Bundle "${storyboardId}" is empty.`);
        process.exit(2);
      }
      storyboards.push(...bundleStoryboards);
    } else {
      const sb = getComplianceStoryboardById(storyboardId, resolveOptions);
      if (!sb) {
        console.error(
          `ERROR: Unknown storyboard or bundle ID: ${storyboardId}\n` + `Run 'adcp storyboard list' to see all options.`
        );
        process.exit(2);
      }
      storyboards.push(sb);
    }
  }

  let runAdcpVersion = opts.complianceVersion && !opts.complianceDir ? opts.complianceVersion : undefined;
  let runComplianceDir = opts.complianceDir;
  let runSchemaRoot = opts.schemaRoot;
  if (filePath) {
    try {
      const selected = await resolveFileComplianceRunOptions(args, opts);
      runAdcpVersion = selected.adcpVersion;
      runComplianceDir = selected.complianceDir;
      runSchemaRoot = selected.schemaRoot;
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exit(2);
    }
  }

  // Auto-detect protocol from the first URL. Multi-instance deployments
  // share a codebase across replicas, so one probe is representative.
  let protocol = protocolFlag;
  if (!protocol) {
    if (!jsonOutput) console.error('Auto-detecting protocol from first URL...');
    try {
      protocol = await detectProtocol(urls[0]);
      if (!jsonOutput) console.error(`Detected protocol: ${protocol.toUpperCase()}\n`);
    } catch (err) {
      console.error(`ERROR: Failed to detect protocol: ${err.message}`);
      process.exit(1);
    }
  }

  // Load invariants before the dry-run gate so bad module specifiers fail fast.
  await loadInvariantModules(args);

  const totalSteps = storyboards.reduce(
    (sum, sb) => sum + sb.phases.reduce((phaseSum, p) => phaseSum + p.steps.length, 0),
    0
  );

  if (!jsonOutput) {
    const strategyLabel = strategy === 'multi-pass' ? `multi-pass (${urls.length} passes)` : `round-robin (1 pass)`;
    console.error(`Multi-instance storyboard run (${strategyLabel} across ${urls.length} instances):`);
    urls.forEach((u, i) => console.error(`  [#${i + 1}] ${u}`));
    console.error(`  Protocol: ${protocol.toUpperCase()}`);
    console.error(`  Storyboards: ${storyboards.map(s => s.id).join(', ')}`);
    const effectiveSteps = strategy === 'multi-pass' ? totalSteps * urls.length : totalSteps;
    console.error(
      `  Total steps: ${effectiveSteps}${strategy === 'multi-pass' ? ` (${totalSteps} × ${urls.length} passes)` : ''}`
    );
    if (opts.noSandbox) {
      console.error(`  Run mode: production (account.sandbox=false on every request)`);
    }
    console.error('');
    // N=2 is the deployment shape most operators have. Offset-shift preserves
    // pair parity there, so every even-distance write→read pair lands
    // same-replica in every pass — including the canonical property_lists
    // case. Print a visible caveat so operators don't read "multi-pass" as
    // "full cross-replica state coverage."
    if (strategy === 'multi-pass' && urls.length === 2) {
      console.error(
        'Caveat: multi-pass at N=2 does NOT cover cross-replica write→read pairs at\n' +
          'even dispatch-index distance (e.g., write at step 0, read at step 2).\n' +
          'Use round-robin for adjacent pairs; see docs/guides/MULTI-INSTANCE-TESTING.md\n' +
          'for the full coverage story. Multi-pass is useful for catching single-replica\n' +
          'config/version/cache bugs that pure round-robin may miss.\n'
      );
    }
  }

  // --dry-run: print the assignment plan and exit
  if (dryRun) {
    // Multi-pass runs the same storyboard once per pass, with the dispatcher
    // starting at a different replica each time; round-robin is the special
    // case of one pass.
    const passCount = strategy === 'multi-pass' ? urls.length : 1;
    const passOffsets = Array.from({ length: passCount }, (_, i) => i);
    const assignmentsFor = (sb, offset) => {
      const flat = sb.phases.flatMap(p => p.steps);
      return flat.map((s, idx) => {
        const pos = (idx + offset) % urls.length;
        return {
          step_id: s.id,
          task: s.task,
          instance_index: pos + 1,
          agent_url: urls[pos],
        };
      });
    };
    if (jsonOutput) {
      await writeJsonOutput({
        agent_urls: urls,
        multi_instance_strategy: strategy,
        protocol,
        preview: true,
        storyboards: storyboards.map(sb => ({
          storyboard_id: sb.id,
          storyboard_title: sb.title,
          ...(strategy === 'multi-pass'
            ? {
                passes: passOffsets.map(o => ({
                  pass_index: o + 1,
                  dispatch_offset: o,
                  assignments: assignmentsFor(sb, o),
                })),
              }
            : { assignments: assignmentsFor(sb, 0) }),
        })),
      });
    } else {
      for (const sb of storyboards) {
        console.log(`\n${sb.title} (${sb.id})`);
        console.log('═'.repeat(50));
        for (const offset of passOffsets) {
          if (strategy === 'multi-pass') {
            console.log(`\n── Pass ${offset + 1} of ${passCount} (starts at [#${offset + 1}]) ──`);
          }
          let stepIdx = 0;
          for (const phase of sb.phases) {
            console.log(`\n── Phase: ${phase.title} ──`);
            for (const step of phase.steps) {
              const inst = ((stepIdx + offset) % urls.length) + 1;
              console.log(`  [#${inst}] ${step.id}: ${step.title} → ${step.task}`);
              stepIdx++;
            }
          }
        }
      }
      const effective = totalSteps * passCount;
      console.log(
        `\n${effective} step(s) would be executed across ${urls.length} instances${strategy === 'multi-pass' ? ` over ${passCount} passes` : ''}. Use without --dry-run to run.`
      );
    }
    return;
  }

  const webhookReceiverOpts = webhookAutoTunnel
    ? await resolveWebhookReceiverOptions(args, { jsonOutput })
    : webhookReceiverBase;

  const runOptions = {
    protocol,
    ...buildResolvedAuthOption({ resolvedAuth: authToken, resolvedAuthScheme: authScheme || 'bearer' }),
    ...(opts.allowHttp && { allow_http: true }),
    multi_instance_strategy: strategy,
    ...(webhookReceiverOpts ?? {}),
    ...mergeStoryboardContracts(webhookReceiverOpts, parallelDispatchOpts),
    ...(runComplianceDir && { complianceDir: runComplianceDir }),
    ...(runAdcpVersion && { adcpVersion: runAdcpVersion }),
    ...(runSchemaRoot && { schemaRoot: runSchemaRoot }),
    ...(!opts.strictResponseSchemaValidation && { strictResponseSchemaValidation: false }),
    ...sandboxRunOptions(opts),
    ...(opts.assertsSeededState && { assertsSeededState: true }),
    ...(opts.mediaBuyLifecycleCompatibility && {
      mediaBuyLifecycleCompatibility: opts.mediaBuyLifecycleCompatibility,
    }),
    ...(opts.loadedTestKit !== undefined && { test_kit: opts.loadedTestKit }),
    ...(requestSigningOpts ?? {}),
    ...webhookWindowCapRunOptions(opts),
  };

  const restoreLogs = jsonOutput ? captureStdoutLogs() : null;
  const results = [];
  let hadFailure = false;
  try {
    for (const sb of storyboards) {
      const result = await runStoryboard(urls, sb, runOptions);
      results.push(result);
      if (!result.overall_passed) hadFailure = true;
    }
  } finally {
    if (restoreLogs) restoreLogs();
  }

  if (jsonOutput) {
    await writeJsonOutput(
      results.length === 1
        ? results[0]
        : {
            agent_urls: urls,
            multi_instance_strategy: strategy,
            storyboards: results,
            overall_passed: !hadFailure,
          }
    );
  } else {
    const SKIP_ICONS = { missing_test_harness: '🔧', not_testable: '⏭️', dependency_failed: '⏭️' };
    const SKIP_LABELS = {
      missing_test_harness: ' [needs test harness]',
      not_testable: ' [not testable]',
      dependency_failed: ' [dependency failed]',
    };
    for (const result of results) {
      console.log(`\n${result.storyboard_title} (${result.storyboard_id})`);
      console.log('═'.repeat(50));
      printFixtureResolution(result.fixture_resolutions, result.coverage_gaps);
      for (const phase of result.phases) {
        console.log(`\n── Phase: ${phase.phase_title} ──────────────────────────────`);
        for (const step of phase.steps) {
          const icon = step.skipped ? (SKIP_ICONS[step.skip_reason] ?? '⏭️') : step.passed ? '✅' : '❌';
          const skipLabel = SKIP_LABELS[step.skip_reason] ?? '';
          const instTag = step.agent_index ? `[#${step.agent_index}] ` : '';
          console.log(`\n${icon} ${instTag}${step.title}${skipLabel} (${step.duration_ms}ms)`);
          console.log(`   Task: ${step.task}`);
          printCapabilityPrerequisiteSkip(step);
          printStepSkipDetail(step);
          printWebhookWindowCapped(step);
          if (step.error) {
            console.log(`   Error: ${escapeTerminalControlChars(step.error)}`);
          }
          for (const v of step.validations) {
            const vIcon = v.passed ? '✅' : '❌';
            console.log(`   ${vIcon} ${v.description}`);
            if (v.error) console.log(`      ${v.error}`);
            if (v.warning) console.log(`      ⚠️  ${v.warning}`);
          }
          // Hint after validations so the operator's eye lands on the
          // diagnostic at the bottom of the failing-step block — not
          // pushed up the screen by passing validations.
          printStepHints(step.hints);
        }
      }
    }
    console.log(`\n${'─'.repeat(50)}`);
    const totals = results.reduce(
      (acc, r) => ({
        passed: acc.passed + r.passed_count,
        failed: acc.failed + r.failed_count,
        skipped: acc.skipped + r.skipped_count,
        duration: acc.duration + r.total_duration_ms,
        hints: acc.hints + countHintsInResult(r),
      }),
      { passed: 0, failed: 0, skipped: 0, duration: 0, hints: 0 }
    );
    const overallIcon = !hadFailure ? '✅' : '❌';
    const passSuffix =
      strategy === 'multi-pass'
        ? ` across ${urls.length} passes × ${urls.length} instances`
        : ` across ${urls.length} instances`;
    const hintTail = totals.hints > 0 ? ` · ${totals.hints} hint${totals.hints === 1 ? '' : 's'}` : '';
    console.log(
      `${overallIcon} ${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped (${totals.duration}ms)${passSuffix}${hintTail}`
    );
    printWebhookWindowCapNotice(opts.maxWebhookWindowSeconds);
  }

  if (opts.summaryFile && opts.summaryFileExplicit) {
    console.error(`WARNING: --summary-file is not supported for multi-instance runs; skipping.`);
  }
  if (opts.softFail && hadFailure) {
    printSoftFailBlock(
      results.filter(r => !r.overall_passed).map(r => r.storyboard_id),
      jsonOutput
    );
  }
  process.exit(opts.softFail ? 0 : hadFailure ? 3 : 0);
}

/**
 * Run a storyboard (or bundle) against a per-specialism agent map (#1066).
 * Each step's tool is routed to the tenant that claims its protocol via
 * `get_adcp_capabilities`; tools without a unique claimant fall through to
 * `--default-agent`, or fail-fast with `unroutable_task`.
 *
 * With no storyboard or file, every tenant is discovered first and the
 * topology runs the union of capability-applicable storyboards.
 */
async function handleAgentsRoutedStoryboardRun(args, opts, routing) {
  const { authToken, authScheme, protocolFlag, jsonOutput, dryRun, positionalArgs, file: filePath, format } = opts;
  const { resolveOptions } = parseComplianceSelection(args);

  const webhookAutoTunnel = args.includes('--webhook-receiver-auto-tunnel');
  const webhookReceiverBase = extractWebhookReceiverOptions(args);
  const parallelDispatchOpts = extractParallelDispatchOptions(args);
  const requestSigningOpts = extractRequestSigningOptions(args);
  validateAutoTunnelArgs(args, webhookReceiverBase);

  // Strip per-flag values that may have leaked into positionals via parseAgentOptions.
  const reservedFlags = new Set([
    ...Object.values(routing.agents).map(e => e.url),
    ...Object.entries(routing.agents).map(([k, e]) => `${k}=${e.url}`),
  ]);
  if (routing.default_agent) reservedFlags.add(routing.default_agent);
  const cleanPositional = positionalArgs.filter(p => !reservedFlags.has(p));
  const firstPositional = cleanPositional[0];
  if (firstPositional && (firstPositional.startsWith('http://') || firstPositional.startsWith('https://'))) {
    console.error(
      'ERROR: Cannot combine a positional agent URL with --agents-map / --agent. ' +
        'The agents map is authoritative for routing.'
    );
    process.exit(2);
  }

  const storyboardId = firstPositional;
  const capabilityDriven = !filePath && !storyboardId;
  if (filePath && storyboardId) {
    console.error('ERROR: Cannot combine a storyboard ID with --file. Use one or the other.');
    process.exit(2);
  }

  const { loadStoryboardFile, runStoryboard, getComplianceStoryboardById, loadBundleStoryboards, findBundleById } =
    await import('../dist/lib/testing/storyboard/index.js');

  const storyboards = [];
  if (filePath) {
    try {
      storyboards.push(loadStoryboardFile(filePath));
    } catch (err) {
      console.error(`Failed to load storyboard from ${filePath}: ${err.message}`);
      process.exit(2);
    }
  } else if (storyboardId) {
    const bundle = findBundleById(storyboardId, resolveOptions);
    if (bundle) {
      const bundleStoryboards = loadBundleStoryboards(bundle);
      if (!bundleStoryboards || bundleStoryboards.length === 0) {
        console.error(`ERROR: Bundle "${storyboardId}" is empty.`);
        process.exit(2);
      }
      storyboards.push(...bundleStoryboards);
    } else {
      const sb = getComplianceStoryboardById(storyboardId, resolveOptions);
      if (!sb) {
        console.error(
          `ERROR: Unknown storyboard or bundle ID: ${storyboardId}\n` + `Run 'adcp storyboard list' to see all options.`
        );
        process.exit(2);
      }
      storyboards.push(sb);
    }
  }

  let runAdcpVersion = opts.complianceVersion && !opts.complianceDir ? opts.complianceVersion : undefined;
  let runComplianceDir = opts.complianceDir;
  let runSchemaRoot = opts.schemaRoot;
  if (filePath) {
    try {
      const selected = await resolveFileComplianceRunOptions(args, opts);
      runAdcpVersion = selected.adcpVersion;
      runComplianceDir = selected.complianceDir;
      runSchemaRoot = selected.schemaRoot;
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exit(2);
    }
  }

  // Detect protocol from the first agent. Multi-agent topologies typically
  // share the same transport (the prod test-agent uses MCP across all 6
  // tenants), so one probe is representative. Per-agent transport overrides
  // via `agents.<key>.transport` are honored downstream by the routing
  // context's per-agent options view.
  let protocol = protocolFlag;
  if (!protocol) {
    const firstUrl = Object.values(routing.agents)[0].url;
    if (!jsonOutput) console.error('Auto-detecting protocol from first agent...');
    try {
      protocol = await detectProtocol(firstUrl);
      if (!jsonOutput) console.error(`Detected protocol: ${protocol.toUpperCase()}\n`);
    } catch (err) {
      console.error(`ERROR: Failed to detect protocol: ${err.message}`);
      process.exit(1);
    }
  }

  await loadInvariantModules(args);

  let routedSelection;
  let routedSelectionSummary;
  let routingProfiles;
  if (capabilityDriven) {
    const { discoverAgentRouting } = await import('../dist/lib/testing/storyboard/agent-routing.js');
    const { resolveRoutedAssessment } = await import('../dist/lib/testing/compliance/comply.js');
    const discoveryOptions = {
      protocol,
      ...buildResolvedAuthOption({ resolvedAuth: authToken, resolvedAuthScheme: authScheme || 'bearer' }),
      ...(opts.allowHttp && { allow_http: true }),
      agents: routing.agents,
      ...(routing.default_agent ? { default_agent: routing.default_agent } : {}),
      ...(runComplianceDir && { complianceDir: runComplianceDir }),
      ...(runAdcpVersion && { adcpVersion: runAdcpVersion }),
      ...(runSchemaRoot && { schemaRoot: runSchemaRoot }),
      ...sandboxRunOptions(opts),
      ...(requestSigningOpts ?? {}),
    };
    const restoreDiscoveryLogs = jsonOutput ? captureStdoutLogs() : null;
    try {
      if (!jsonOutput) console.error('Discovering routed agent capabilities...');
      const routingContext = await discoverAgentRouting(discoveryOptions);
      routingProfiles = routingContext.profiles;
      routedSelection = resolveRoutedAssessment(routingProfiles, resolveOptions);
      routedSelectionSummary = {
        agents: routedSelection.agents,
        not_applicable: routedSelection.not_applicable,
        missing_tools: routedSelection.missing_tools,
        storyboard_ids: routedSelection.storyboards.map(storyboard => storyboard.id),
      };
      storyboards.push(...routedSelection.storyboards);
    } catch (err) {
      console.error(`ERROR: Failed to resolve routed assessment: ${err.message}`);
      process.exit(1);
    } finally {
      if (restoreDiscoveryLogs) restoreDiscoveryLogs();
    }
    if (storyboards.length === 0) {
      console.error('ERROR: Routed capability discovery selected no runnable storyboards.');
      process.exit(1);
    }
  }

  const totalSteps = storyboards.reduce(
    (sum, sb) => sum + sb.phases.reduce((phaseSum, p) => phaseSum + p.steps.length, 0),
    0
  );

  if (!jsonOutput) {
    console.error(`Multi-agent storyboard run (${Object.keys(routing.agents).length} agents):`);
    for (const [key, entry] of Object.entries(routing.agents)) {
      const defaultMarker = key === routing.default_agent ? ' (default)' : '';
      console.error(`  ${key}${defaultMarker}: ${entry.url}`);
    }
    console.error(`  Protocol: ${protocol.toUpperCase()}`);
    console.error(`  Storyboards: ${storyboards.map(s => s.id).join(', ')}`);
    console.error(`  Total steps: ${totalSteps}`);
    if (opts.noSandbox) {
      console.error(`  Run mode: production (account.sandbox=false on every request)`);
    }
    console.error('');
  }

  if (dryRun) {
    // Routing decisions need agent capabilities — discovery hasn't run yet.
    // Print the topology and step list rather than per-step assignments.
    if (jsonOutput) {
      await writeJsonOutput({
        agents: routing.agents,
        default_agent: routing.default_agent,
        protocol,
        preview: true,
        ...(capabilityDriven && {
          assessment_mode: 'capability-driven',
          selection: routedSelectionSummary,
        }),
        storyboards: storyboards.map(sb => ({
          storyboard_id: sb.id,
          storyboard_title: sb.title,
          steps: sb.phases
            .flatMap(p => p.steps)
            .map(s => ({ step_id: s.id, task: s.task, agent_override: s.agent ?? null })),
        })),
      });
    } else {
      for (const sb of storyboards) {
        console.log(`\n${sb.title} (${sb.id})`);
        console.log('═'.repeat(50));
        for (const phase of sb.phases) {
          console.log(`\n── Phase: ${phase.title} ──`);
          for (const step of phase.steps) {
            const tag = step.agent ? ` → agent: ${step.agent}` : '';
            console.log(`  ${step.id}: ${step.title} → ${step.task}${tag}`);
          }
        }
      }
      console.log(`\n${totalSteps} step(s) would be routed at run time. Use without --dry-run to execute.`);
    }
    if (capabilityDriven) {
      const { closeConnections } = await import('../dist/lib/protocols/index.js');
      await closeConnections(protocol);
    }
    return;
  }

  const webhookReceiverOpts = webhookAutoTunnel
    ? await resolveWebhookReceiverOptions(args, { jsonOutput })
    : webhookReceiverBase;

  const runOptions = {
    protocol,
    ...buildResolvedAuthOption({ resolvedAuth: authToken, resolvedAuthScheme: authScheme || 'bearer' }),
    ...(opts.allowHttp && { allow_http: true }),
    agents: routing.agents,
    ...(routing.default_agent ? { default_agent: routing.default_agent } : {}),
    ...(webhookReceiverOpts ?? {}),
    ...mergeStoryboardContracts(webhookReceiverOpts, parallelDispatchOpts),
    ...(runComplianceDir && { complianceDir: runComplianceDir }),
    ...(runAdcpVersion && { adcpVersion: runAdcpVersion }),
    ...(runSchemaRoot && { schemaRoot: runSchemaRoot }),
    ...(!opts.strictResponseSchemaValidation && { strictResponseSchemaValidation: false }),
    ...sandboxRunOptions(opts),
    ...(opts.assertsSeededState && { assertsSeededState: true }),
    ...(opts.mediaBuyLifecycleCompatibility && {
      mediaBuyLifecycleCompatibility: opts.mediaBuyLifecycleCompatibility,
    }),
    ...(opts.loadedTestKit !== undefined && { test_kit: opts.loadedTestKit }),
    ...(requestSigningOpts ?? {}),
    ...webhookWindowCapRunOptions(opts),
    ...(routingProfiles && { _routingProfiles: routingProfiles }),
  };

  const restoreLogs = jsonOutput ? captureStdoutLogs() : null;
  const results = [];
  let hadFailure = false;
  try {
    for (const sb of storyboards) {
      // First arg is empty per #1066 contract — agents map is authoritative.
      const result = await runStoryboard('', sb, runOptions);
      results.push(result);
      if (!result.overall_passed) hadFailure = true;
    }
  } finally {
    if (restoreLogs) restoreLogs();
  }

  if (format === 'junit') {
    const suiteGroups = capabilityDriven
      ? Object.fromEntries(results.map(result => [result.storyboard_id, routedStoryboardResultGroup(result)]))
      : undefined;
    process.stdout.write(
      formatStoryboardResultsAsJUnit(results, suiteGroups ? { suite_groups: suiteGroups } : undefined)
    );
    if (opts.softFail && hadFailure) {
      printSoftFailBlock(
        results.filter(r => !r.overall_passed).map(r => r.storyboard_id),
        jsonOutput
      );
    }
    process.exit(opts.softFail ? 0 : hadFailure ? 3 : 0);
  }

  if (jsonOutput) {
    const reports = {};
    if (capabilityDriven) {
      for (const result of results) {
        const group = routedStoryboardResultGroup(result);
        (reports[group] ??= []).push(result);
      }
    }
    await writeJsonOutput(
      !capabilityDriven && results.length === 1
        ? results[0]
        : {
            agents: routing.agents,
            default_agent: routing.default_agent,
            ...(capabilityDriven && {
              assessment_mode: 'capability-driven',
              selection: routedSelectionSummary,
              reports,
            }),
            ...(!capabilityDriven && { storyboards: results }),
            overall_passed: !hadFailure,
          }
    );
  } else {
    const SKIP_ICONS = {
      missing_tool: '🔧',
      missing_test_controller: '🔧',
      not_applicable: '⏭️',
      no_phases: '⏭️',
      prerequisite_failed: '⏭️',
      unsatisfied_contract: '⏭️',
    };
    const SKIP_LABELS = {
      missing_tool: ' [missing tool]',
      missing_test_controller: ' [needs test controller]',
      not_applicable: ' [not applicable]',
      no_phases: ' [no phases]',
      prerequisite_failed: ' [prerequisite failed]',
      capability_prerequisite_unavailable: ' [capability prerequisite unavailable]',
      unsatisfied_contract: ' [contract out of scope]',
    };
    for (const result of results) {
      console.log(`\n${result.storyboard_title} (${result.storyboard_id})`);
      console.log('═'.repeat(50));
      printFixtureResolution(result.fixture_resolutions, result.coverage_gaps);
      for (const phase of result.phases) {
        console.log(`\n── Phase: ${phase.phase_title} ──────────────────────────────`);
        for (const step of phase.steps) {
          const icon = step.skipped ? (SKIP_ICONS[step.skip_reason] ?? '⏭️') : step.passed ? '✅' : '❌';
          const skipLabel = SKIP_LABELS[step.skip_reason] ?? '';
          // Tag each step with the agent key (looked up from agent_map) so
          // routing decisions are visible in the human-readable output.
          let agentTag = '';
          if (step.agent_url && result.agent_map) {
            const entries = Object.entries(result.agent_map);
            const key = entries[step.agent_index - 1]?.[0] ?? entries.find(([, url]) => url === step.agent_url)?.[0];
            if (key) agentTag = `[${key}] `;
          }
          console.log(`\n${icon} ${agentTag}${step.title}${skipLabel} (${step.duration_ms}ms)`);
          console.log(`   Task: ${step.task}`);
          printCapabilityPrerequisiteSkip(step);
          printStepSkipDetail(step);
          printWebhookWindowCapped(step);
          if (step.error) console.log(`   Error: ${escapeTerminalControlChars(step.error)}`);
          for (const v of step.validations) {
            const vIcon = v.passed ? '✅' : '❌';
            console.log(`   ${vIcon} ${v.description}`);
            if (v.error) console.log(`      ${v.error}`);
            if (v.warning) console.log(`      ⚠️  ${v.warning}`);
          }
          printStepHints(step.hints);
        }
      }
    }
    console.log(`\n${'─'.repeat(50)}`);
    const totals = results.reduce(
      (acc, r) => ({
        passed: acc.passed + r.passed_count,
        failed: acc.failed + r.failed_count,
        skipped: acc.skipped + r.skipped_count,
        duration: acc.duration + r.total_duration_ms,
        hints: acc.hints + countHintsInResult(r),
      }),
      { passed: 0, failed: 0, skipped: 0, duration: 0, hints: 0 }
    );
    const overallIcon = !hadFailure ? '✅' : '❌';
    const hintTail = totals.hints > 0 ? ` · ${totals.hints} hint${totals.hints === 1 ? '' : 's'}` : '';
    console.log(
      `${overallIcon} ${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped (${totals.duration}ms) across ${Object.keys(routing.agents).length} agents${hintTail}`
    );
    printWebhookWindowCapNotice(opts.maxWebhookWindowSeconds);
  }

  if (opts.summaryFile && opts.summaryFileExplicit) {
    console.error(`WARNING: --summary-file is not supported for agents-map runs; skipping.`);
  }
  if (opts.softFail && hadFailure) {
    printSoftFailBlock(
      results.filter(r => !r.overall_passed).map(r => r.storyboard_id),
      jsonOutput
    );
  }
  process.exit(opts.softFail ? 0 : hadFailure ? 3 : 0);
}

// Shared implementation: run all matching storyboards against an agent
// One remedy per way a run can end with no graded vector. Keeping them
// distinct matters: an unreachable agent and an over-broad
// `--signing-skip-vectors` need opposite actions from the operator.
const SIGNING_COVERAGE_REMEDIES = {
  probe_errored: 'the probes could not complete — fix the transport or auth failure reported above, then re-run',
  transport_unverified:
    'this runner has no request-signing dispatch for the run protocol — grade the MCP or REST binding, ' +
    'or set --signing-transport when that binding answers at the same URL',
  scope_excluded:
    "every vector was excluded by this run's own selection — drop the --signing-skip-vectors entries you did " +
    'not mean to exclude',
  self_check_only:
    'only the in-library SDK self-check ran, and it never contacts your agent — widen the selection so a wire ' +
    'vector is graded',
};

async function runFullAssessment(agentArg, rawArgs, parsedOpts) {
  const opts = parsedOpts || parseAgentOptions(rawArgs);

  const {
    agentUrl,
    protocol,
    authToken: finalAuthToken,
    authScheme: finalAuthScheme,
    oauthTokens,
    oauthClient,
    oauthClientCredentials,
    savedHeaders,
  } = await resolveAgent(agentArg, opts.authToken, opts.protocolFlag, opts.jsonOutput, opts.authScheme);

  const mergedAssessmentHeaders = mergeHeaders(savedHeaders, opts.customHeaders);

  // Parse --tracks
  const tracksIndex = rawArgs.indexOf('--tracks');
  let tracks;
  if (tracksIndex !== -1 && tracksIndex + 1 < rawArgs.length) {
    tracks = rawArgs[tracksIndex + 1].split(',');
  }

  // Parse --storyboards (explicit bundle or storyboard IDs); positional overrides.
  const storyboardsIndex = rawArgs.indexOf('--storyboards');
  let storyboards = opts.explicitStoryboards;
  if (!storyboards && storyboardsIndex !== -1 && storyboardsIndex + 1 < rawArgs.length) {
    storyboards = rawArgs[storyboardsIndex + 1].split(',');
  }
  const complianceResolveOptions = parseComplianceSelection(rawArgs).resolveOptions;
  const { listAllComplianceStoryboards, listBundles, resolveBundleOrStoryboard } =
    await import('../dist/lib/testing/storyboard/index.js');
  let selectedStoryboardCount = listAllComplianceStoryboards(complianceResolveOptions).length;
  if (storyboards?.length) {
    try {
      const knownStoryboardIds = new Set(listAllComplianceStoryboards(complianceResolveOptions).map(s => s.id));
      const knownBundleIds = new Set(listBundles(complianceResolveOptions).map(b => b.id));
      const unknown = storyboards.filter(id => !knownStoryboardIds.has(id) && !knownBundleIds.has(id));
      if (unknown.length > 0) {
        console.error(`ERROR: Unknown storyboard or bundle ID(s): ${unknown.join(', ')}`);
        console.error(`Run 'adcp storyboard list' to see all options.\n`);
        process.exit(2);
      }
      selectedStoryboardCount = new Set(
        storyboards.flatMap(id =>
          resolveBundleOrStoryboard(id, complianceResolveOptions).map(storyboard => storyboard.id)
        )
      ).size;
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    }
  }

  // Parse --timeout (seconds). The implicit budget scales with the selected
  // set so spec releases that add storyboards do not silently truncate runs.
  const timeoutFlagIndex = rawArgs.indexOf('--timeout');
  const DEFAULT_TIMEOUT_S = defaultComplianceTimeoutSeconds(selectedStoryboardCount);
  let timeoutMs = DEFAULT_TIMEOUT_S * 1000;
  if (timeoutFlagIndex !== -1) {
    if (timeoutFlagIndex + 1 >= rawArgs.length || rawArgs[timeoutFlagIndex + 1].startsWith('--')) {
      console.error('ERROR: --timeout requires a value (seconds)\n');
      process.exit(2);
    }
    const seconds = parseInt(rawArgs[timeoutFlagIndex + 1], 10);
    if (isNaN(seconds) || seconds <= 0) {
      console.error(`ERROR: --timeout must be a positive integer (seconds), got: ${rawArgs[timeoutFlagIndex + 1]}`);
      process.exit(2);
    }
    timeoutMs = seconds * 1000;
  }

  const { auth: authOption } = buildResolvedAuthOption({
    resolvedAuth: finalAuthToken,
    resolvedAuthScheme: finalAuthScheme,
    resolvedOauthTokens: oauthTokens,
    resolvedOauthClient: oauthClient,
    resolvedOauthClientCredentials: oauthClientCredentials,
  });

  // Validate the signing flags before `resolveWebhookReceiverOptions`, which
  // may spawn a tunnel child process: a bad flag value should exit 2 without
  // standing infrastructure up first.
  const requestSigningOpts = extractRequestSigningOptions(rawArgs);
  const webhookReceiverOpts = await resolveWebhookReceiverOptions(rawArgs, { jsonOutput: opts.jsonOutput });
  const parallelDispatchOpts = extractParallelDispatchOptions(rawArgs);

  await loadInvariantModules(rawArgs);

  const testOptions = {
    protocol,
    brief: opts.brief,
    tracks,
    storyboards,
    timeout_ms: timeoutMs,
    agent_alias: agentArg !== agentUrl ? agentArg : undefined,
    ...(authOption && { auth: authOption }),
    ...(opts.allowHttp && { allow_http: true }),
    ...(webhookReceiverOpts ?? {}),
    ...mergeStoryboardContracts(webhookReceiverOpts, parallelDispatchOpts),
    ...sandboxRunOptions(opts),
    ...(opts.assertsSeededState && { assertsSeededState: true }),
    ...(opts.mediaBuyLifecycleCompatibility && {
      mediaBuyLifecycleCompatibility: opts.mediaBuyLifecycleCompatibility,
    }),
    ...(mergedAssessmentHeaders && { headers: mergedAssessmentHeaders }),
    ...(opts.loadedTestKit !== undefined && { test_kit: opts.loadedTestKit }),
    ...(opts.testKitPath && { testKitPath: path.resolve(opts.testKitPath) }),
    ...(opts.complianceVersion && { version: opts.complianceVersion }),
    ...(opts.complianceDir && { complianceDir: opts.complianceDir }),
    ...(opts.schemaRoot && { schemaRoot: opts.schemaRoot }),
    ...(!opts.strictResponseSchemaValidation && { strictResponseSchemaValidation: false }),
    ...(opts.hostedStableLineAlias && { hostedStableLineAlias: opts.hostedStableLineAlias }),
    ...(requestSigningOpts ?? {}),
    ...webhookWindowCapRunOptions(opts),
  };

  if (!opts.jsonOutput) {
    const authLabel = !authOption
      ? 'none'
      : authOption.type === 'oauth'
        ? 'oauth (auto-refresh)'
        : authOption.type === 'oauth_client_credentials'
          ? 'oauth client credentials (auto-refresh)'
          : authOption.type === 'basic'
            ? 'basic'
            : 'bearer';
    console.log(`\nRunning storyboard assessment against ${agentUrl}`);
    console.log(`   Protocol: ${protocol.toUpperCase()}`);
    if (storyboards) console.log(`   Storyboards: ${storyboards.join(', ')}`);
    console.log(`   Timeout: ${timeoutMs / 1000}s`);
    if (opts.maxWebhookWindowSeconds !== undefined) {
      console.log(`   Webhook windows: capped at ${opts.maxWebhookWindowSeconds}s — not a full-window result`);
    }
    console.log(`   Auth: ${authLabel}`);
    if (opts.allowHttp) console.log(`   ⚠️  --allow-http set — results are not publishable`);
    console.log('');
  }

  // --summary-output <path>: write the narrow ComplianceSummaryArtifact JSON
  // (schema-stable: { schema_version, passed, failed, failures: [...] }) to
  // a file. The full ComplianceResult on stdout in --json mode evolves with
  // the protocol; the summary contract is what downstream tooling
  // (badges, Slack bots, dashboards) should pin to.
  const summaryOutputIndex = rawArgs.indexOf('--summary-output');
  let summaryOutputPath = null;
  if (summaryOutputIndex !== -1) {
    if (summaryOutputIndex + 1 >= rawArgs.length) {
      console.error('ERROR: --summary-output requires a file path\n');
      process.exit(2);
    }
    summaryOutputPath = rawArgs[summaryOutputIndex + 1];
  }

  const {
    comply,
    formatComplianceResults,
    formatComplianceResultsJSON,
    buildComplianceSummary,
    buildCrashSummary,
    evaluateExpectedFailures,
    formatComplianceSummaryText,
    formatComplianceSummaryMarkdown,
    formatExpectedFailuresText,
  } = await import('../dist/lib/testing/compliance/index.js');
  const { ADCP_VERSION } = await import('../dist/lib/version.js');

  function emitSummary(summary) {
    const expectations = summary.expectations ? formatExpectedFailuresText(summary.expectations) : '';
    process.stderr.write(formatComplianceSummaryText(summary) + expectations);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        const fs = require('fs');
        const markdown = formatComplianceSummaryMarkdown(summary) + '\n';
        fs.appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          expectations ? `${markdown}\n\`\`\`text\n${expectations}\`\`\`\n` : markdown
        );
      } catch (err) {
        process.stderr.write(`\nWarning: could not write GITHUB_STEP_SUMMARY: ${err.message}\n`);
      }
    }
    if (summaryOutputPath) {
      try {
        const fs = require('fs');
        fs.writeFileSync(summaryOutputPath, JSON.stringify(summary, null, 2) + '\n');
      } catch (err) {
        process.stderr.write(`\nWarning: could not write --summary-output to ${summaryOutputPath}: ${err.message}\n`);
      }
    }
  }

  const restoreLogs = opts.jsonOutput ? captureStdoutLogs() : null;
  const startedAt = new Date().toISOString();
  const runStartTime = Date.now();
  try {
    const { setAgentTesterLogger } = await import('../dist/lib/testing/client.js');
    if (!opts.debug) {
      setAgentTesterLogger({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
    }

    let result = await comply(agentUrl, testOptions);
    result = appendBuiltInVersionUnsupportedHint(result, agentArg, BUILT_IN_AGENTS);

    if (opts.summaryFile) {
      writeSummaryFile(opts.summaryFile, buildComplianceSummaryMarkdown(result, agentUrl));
    }

    if (opts.jsonOutput) {
      restoreLogs();
      await writeJsonOutput(formatComplianceResultsJSON(result));
    } else {
      console.log(formatComplianceResults(result));
    }

    // Always-on summary. STORYBOARD-FAIL fires on any non-passing run so
    // CI greppers see failures regardless of `continue-on-error: true` or
    // `|| true` shenanigans.
    const summary = buildComplianceSummary(result, {
      sdkVersion: LIBRARY_VERSION,
      adcpVersion: result.adcp_version || ADCP_VERSION,
    });
    if (opts.expectedFailuresGate) {
      summary.expectations = evaluateExpectedFailures(summary, opts.expectedFailuresGate);
    }
    emitSummary(summary);

    // Exit code policy: anything that doesn't represent "the agent
    // exercised its tracks and they passed" is a CI failure. `partial`
    // is preserved as exit 0 because some tracks were silent (wired but
    // unexercised) — that's a reportable observation, not a hard failure.
    //
    // One narrow exception (adcp-client#2954): a run whose request-signing
    // vectors were never dispatched verified nothing about the verifier, and
    // its steps are skip-shaped, so every count above reads clean. That is
    // the case #2956 exists to make visible in CI, so it exits nonzero — on
    // its own signal, without touching how any other `partial` run exits.
    const unverifiedSigning = unverifiedSigningCoverage(result);
    //
    // With --expected-failures or --min-passed, the comparison replaces the
    // overall status: known failures alone exit 0, and a green run with a
    // stale list or too few passes exits 3. The signing rule still applies.
    const isFailingExit =
      unverifiedSigning.length > 0 ||
      (summary.expectations
        ? !summary.expectations.met
        : result.overall_status === 'failing' ||
          result.overall_status === 'unreachable' ||
          result.overall_status === 'auth_required');

    if (unverifiedSigning.length > 0 && !opts.jsonOutput) {
      for (const gap of unverifiedSigning) {
        console.error(
          `\n❌ ${escapeTerminalControlChars(gap.storyboard_id)}: no request-signing vector reached the agent. ` +
            `${SIGNING_COVERAGE_REMEDIES[gap.coverage] ?? 'no vector was graded'}.`
        );
      }
      if (!opts.softFail) {
        console.error('   Pass --soft-fail to report this without failing the job.');
      }
    }
    if (opts.softFail && isFailingExit) {
      const failedNames = result.failures?.map(f => f.storyboard_id).filter((v, i, a) => a.indexOf(v) === i) ?? [];
      const unverifiedNames = unverifiedSigning.map(gap => gap.storyboard_id);
      printSoftFailBlock([...new Set([...failedNames, ...unverifiedNames])], opts.jsonOutput);
    }
    process.exit(opts.softFail ? 0 : isFailingExit ? 3 : 0);
  } catch (error) {
    if (restoreLogs) restoreLogs();
    console.error(`\nAssessment failed: ${error.message}`);
    if (opts.debug) console.error(error.stack);

    // Crash-path summary. Without this, a network drop or capabilities
    // parse error silently exits 1 with no `STORYBOARD-FAIL` marker —
    // breaking the always-on promise on the path where it matters most.
    try {
      const crashSummary = buildCrashSummary({
        sdkVersion: LIBRARY_VERSION,
        adcpVersion: ADCP_VERSION,
        agentUrl,
        error,
        startedAt,
        durationMs: Date.now() - runStartTime,
      });
      emitSummary(crashSummary);
    } catch {
      // Summary emission must never mask the original crash.
    }
    process.exit(1);
  }
}

async function handleStoryboardStepCmd(args) {
  const { getComplianceStoryboardById, runStoryboardStep } = await import('../dist/lib/testing/storyboard/index.js');
  let opts = parseAgentOptions(args);
  let {
    authToken,
    authScheme,
    protocolFlag,
    jsonOutput,
    positionalArgs,
    complianceVersion,
    schemaRoot,
    strictResponseSchemaValidation,
    mediaBuyLifecycleCompatibility,
  } = opts;

  enforceStrictFlags(args, warnRemovedFlags(args));

  try {
    const prepared = prepareTestKitComplianceSelection(args, opts);
    args = prepared.args;
    opts = prepared.opts;
  } catch (err) {
    await exitTestKitSelectionError(err, jsonOutput);
  }

  ({
    authToken,
    authScheme,
    protocolFlag,
    jsonOutput,
    positionalArgs,
    complianceVersion,
    schemaRoot,
    strictResponseSchemaValidation,
    mediaBuyLifecycleCompatibility,
  } = opts);
  const { resolveOptions } = parseComplianceSelection(args);

  const agentArg = positionalArgs[0];
  const storyboardId = positionalArgs[1];
  const stepId = positionalArgs[2];

  if (!agentArg || !storyboardId || !stepId) {
    console.error('Usage: adcp storyboard step <agent> <storyboard_id> <step_id> [options]');
    process.exit(2);
  }

  const storyboard = getComplianceStoryboardById(storyboardId, resolveOptions);
  if (!storyboard) {
    console.error(`Storyboard not found: ${storyboardId}`);
    process.exit(2);
  }

  // Same usage gate as `storyboard run`: fail a bad signing flag before the
  // OAuth browser flow and agent resolution.
  extractRequestSigningOptions(args);

  await maybeRunInlineOAuth(agentArg, args, { jsonOutput });

  const {
    agentUrl,
    protocol,
    authToken: resolvedAuth,
    authScheme: resolvedAuthScheme,
    oauthTokens: resolvedOauthTokens,
    oauthClient: resolvedOauthClient,
    oauthClientCredentials: resolvedOauthClientCredentials,
  } = await resolveAgent(agentArg, authToken, protocolFlag, jsonOutput, authScheme);

  // Parse --context, --contributions, and --request flags (supports inline JSON or @file.json)
  let context = {};
  let contributions;
  let request;
  const contextIndex = args.indexOf('--context');
  if (contextIndex !== -1 && args[contextIndex + 1]) {
    context = parseJsonFlag('--context', args[contextIndex + 1]);
  }
  const contributionsIndex = args.indexOf('--contributions');
  if (contributionsIndex !== -1 && args[contributionsIndex + 1]) {
    contributions = parseStringListFlag('--contributions', args[contributionsIndex + 1]);
  }
  const requestIndex = args.indexOf('--request');
  if (requestIndex !== -1 && args[requestIndex + 1]) {
    request = parseJsonFlag('--request', args[requestIndex + 1]);
  }

  const options = {
    protocol,
    context,
    ...(contributions && { contributions }),
    request,
    ...sandboxRunOptions(opts),
    ...(complianceVersion && { adcpVersion: complianceVersion }),
    ...(opts.complianceDir && { complianceDir: opts.complianceDir }),
    ...(schemaRoot && { schemaRoot }),
    ...(opts.loadedTestKit !== undefined && { test_kit: opts.loadedTestKit }),
    ...(!strictResponseSchemaValidation && { strictResponseSchemaValidation: false }),
    ...(mediaBuyLifecycleCompatibility && {
      mediaBuyLifecycleCompatibility,
    }),
    ...buildResolvedAuthOption({
      resolvedAuth,
      resolvedAuthScheme,
      resolvedOauthTokens,
      resolvedOauthClient,
      resolvedOauthClientCredentials,
    }),
    ...(extractRequestSigningOptions(args) ?? {}),
  };

  const restoreLogs = jsonOutput ? captureStdoutLogs() : null;
  let result;
  try {
    result = await runStoryboardStep(agentUrl, storyboard, stepId, options);
  } finally {
    if (restoreLogs) restoreLogs();
  }

  if (jsonOutput) {
    await writeJsonOutput(result);
  } else {
    console.log(`\n── Step: ${result.title} ──────────────────────────────`);
    console.log(`Task: ${result.task}`);
    console.log('');
    for (const line of formatStepVerdictLines(result, { durationMs: result.duration_ms })) {
      console.log(line);
    }

    if (result.error) {
      console.log(`Error: ${result.error}`);
    }
    // Hint renders at column zero to match this printer's Error/validation
    // style — unlike the phase-nested storyboard printer which uses a
    // 3-space indent. See adcp-client#879.
    printStepHints(result.hints, '');

    for (const v of result.validations) {
      const vIcon = v.passed ? '✅' : '❌';
      console.log(`  ${vIcon} ${v.description}`);
      if (v.error) console.log(`     ${v.error}`);
      if (v.warning) console.log(`     ⚠️  ${v.warning}`);
    }

    // Show context
    const contextKeys = Object.keys(result.context);
    if (contextKeys.length > 0) {
      console.log(`\nContext: ${contextKeys.map(k => `${k}=${JSON.stringify(result.context[k])}`).join(', ')}`);
    }

    // Show next step preview
    if (result.next) {
      console.log(`\n── Next: ${result.next.title} ──────────────────────────────`);
      console.log(`Task: ${result.next.task}`);
      if (result.next.narrative) {
        // Show first line of narrative
        const firstLine = result.next.narrative.trim().split('\n')[0];
        console.log(firstLine);
      }
    }
  }

  // A skipped step is `passed: true` — skip is not failure. That is right for
  // a step the agent opted out of, and wrong for one the runner could not
  // grade: `adcp storyboard step … && echo ok` would print ok for a vector
  // nothing verified. Exit 3 on that gap, matching what the verdict lines
  // above already say (adcp-client#2954) — and honour `--soft-fail` here as
  // every other exit site in this file does, because the help text and the
  // guide both offer it as the opt-out for exactly this.
  const stepFailed = !result.passed || isCoverageUnavailableStep(result);
  if (stepFailed && opts.softFail) {
    printSoftFailBlock([`${storyboardId}/${stepId}`], jsonOutput);
    process.exit(0);
  }
  process.exit(stepFailed ? 3 : 0);
}

async function handleCheckNetworkCommand(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
Validate a managed publisher network deployment.

USAGE:
  adcp check-network --url <authoritative-url> [options]
  adcp check-network --domains <domain1,domain2,...> [options]

OPTIONS:
  --url URL           URL of the authoritative adagents.json
  --domains LIST      Comma-separated domains to check
  --concurrency N     Max parallel fetches (default: 10)
  --timeout MS        Per-request timeout in ms (default: 10000)
  --json              Output raw JSON
  --help, -h          Show this help

EXAMPLES:
  adcp check-network --url https://network.example.com/adagents/v2/adagents.json
  adcp check-network --url https://network.example.com/adagents.json --domains extra1.com,extra2.com
  adcp check-network --domains cookingdaily.com,gardenweekly.com
`);
    return;
  }

  const urlIndex = args.indexOf('--url');
  const domainsIndex = args.indexOf('--domains');
  const concurrencyIndex = args.indexOf('--concurrency');
  const timeoutIndex = args.indexOf('--timeout');
  const jsonOutput = args.includes('--json');

  const url = urlIndex !== -1 ? args[urlIndex + 1] : undefined;
  const domainsStr = domainsIndex !== -1 ? args[domainsIndex + 1] : undefined;
  const concurrency = concurrencyIndex !== -1 ? parseInt(args[concurrencyIndex + 1], 10) : undefined;
  const timeout = timeoutIndex !== -1 ? parseInt(args[timeoutIndex + 1], 10) : undefined;

  if (concurrency !== undefined && (isNaN(concurrency) || concurrency < 1)) {
    console.error('ERROR: --concurrency must be a positive integer');
    process.exit(2);
  }
  if (timeout !== undefined && (isNaN(timeout) || timeout < 1)) {
    console.error('ERROR: --timeout must be a positive integer');
    process.exit(2);
  }

  if (!url && !domainsStr) {
    console.error('ERROR: --url or --domains is required\n');
    console.error('Run "adcp check-network --help" for usage');
    process.exit(2);
  }

  const domains = domainsStr
    ? domainsStr
        .split(',')
        .map(d => d.trim())
        .filter(Boolean)
    : undefined;

  const { NetworkConsistencyChecker } = require('../dist/lib/index.js');

  const progressHandler = jsonOutput
    ? undefined
    : ({ phase, completed, total }) => {
        process.stderr.write(`\r  ${phase}: ${completed}/${total}`);
        if (completed === total) process.stderr.write('\n');
      };

  const checker = new NetworkConsistencyChecker({
    authoritativeUrl: url,
    domains,
    concurrency,
    timeoutMs: timeout,
    logLevel: 'warn',
    onProgress: progressHandler,
  });

  try {
    const report = await checker.check();

    if (jsonOutput) {
      await writeJsonOutput(report);
      process.exit(report.summary.totalIssues > 0 ? 1 : 0);
      return;
    }

    // Pretty-print report
    console.log(`\nNetwork Consistency Report`);
    console.log(`${'='.repeat(50)}`);
    console.log(`Checked at: ${report.checkedAt}`);
    console.log(`Authoritative URL: ${report.authoritativeUrl}`);
    console.log(
      `Coverage: ${(report.coverage * 100).toFixed(1)}% (${report.summary.validPointers}/${report.summary.totalDomains})`
    );

    if (report.schemaErrors.length > 0) {
      console.log(`\nSchema Errors (${report.schemaErrors.length}):`);
      for (const err of report.schemaErrors) {
        console.log(`  - ${err.field}: ${err.message}`);
      }
    }

    if (report.agentHealth.length > 0) {
      console.log(`\nAgent Health:`);
      for (const agent of report.agentHealth) {
        const status = agent.reachable ? 'OK' : 'UNREACHABLE';
        const detail = agent.error ? ` (${agent.error})` : agent.statusCode ? ` (HTTP ${agent.statusCode})` : '';
        console.log(`  ${status} ${agent.url}${detail}`);
      }
    }

    if (report.missingPointers.length > 0) {
      console.log(`\nMissing Pointers (${report.missingPointers.length}):`);
      for (const p of report.missingPointers) {
        console.log(`  - ${p.domain}: ${p.error}`);
      }
    }

    if (report.stalePointers.length > 0) {
      console.log(`\nStale Pointers (${report.stalePointers.length}):`);
      for (const p of report.stalePointers) {
        console.log(`  - ${p.domain}: points to ${p.pointerUrl}, expected ${p.expectedUrl}`);
      }
    }

    if (report.orphanedPointers.length > 0) {
      console.log(`\nOrphaned Pointers (${report.orphanedPointers.length}):`);
      for (const p of report.orphanedPointers) {
        console.log(`  - ${p.domain}: points to ${p.pointerUrl} but not listed in properties`);
      }
    }

    if (report.summary.totalIssues === 0) {
      console.log(`\nAll checks passed.`);
    } else {
      console.log(`\n${report.summary.totalIssues} issue(s) found.`);
    }

    process.exit(report.summary.totalIssues > 0 ? 1 : 0);
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    process.exit(2);
  }
}

// ────────────────────────────────────────────────────────────
// diagnose-auth command
// ────────────────────────────────────────────────────────────

async function handleDiagnoseAuthCommand(args) {
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    console.log(`
Diagnose the OAuth handshake for a saved agent or URL.

Use this when: tools/call returns 401/403; a saved token has stopped working;
a refresh succeeds but the next call fails; or you're not sure whether the
agent or your client is at fault.

Probes the RFC 9728 protected-resource metadata, RFC 8414 auth-server metadata,
decodes the saved access token, optionally attempts a refresh with resource
indicator (RFC 8707), and calls tools/list + a tool on the agent. Reports
ranked hypotheses about what's likely wrong.

USAGE:
  adcp diagnose-auth <alias|url> [options]

OPTIONS:
  --json              Emit the full structured report as JSON
  --allow-http        Allow http:// and private-IP targets (dev loops only)
  --skip-refresh      Do not attempt a token refresh
  --skip-tool-call    Do not attempt the authenticated tool_call probe
  --tool NAME         Tool to exercise in the tool_call probe (default: get_products)
  --include-tokens    Include raw access/refresh tokens in JSON output (default: redacted)
  --help, -h          Show this help

EXIT CODES:
  0   No likely failures identified
  1   At least one hypothesis flagged as 'likely'
  2   Usage error (missing arg, invalid flag)

EXAMPLES:
  adcp diagnose-auth myagent
  adcp diagnose-auth myagent --json > diagnosis.json
  adcp diagnose-auth https://agent.example.com/mcp --allow-http
`);
    return;
  }

  const jsonOutput = args.includes('--json');
  const allowPrivateIp = args.includes('--allow-http');
  const skipRefresh = args.includes('--skip-refresh');
  const skipToolCall = args.includes('--skip-tool-call');
  const includeTokens = args.includes('--include-tokens');
  const toolIndex = args.indexOf('--tool');
  let probeToolName;
  if (toolIndex !== -1) {
    const value = args[toolIndex + 1];
    if (!value || value.startsWith('--')) {
      console.error('ERROR: --tool requires a tool name\n');
      process.exit(2);
    }
    probeToolName = value;
  }

  const positional = args.filter((a, i) => {
    if (a.startsWith('--')) return false;
    if (i > 0 && args[i - 1] === '--tool') return false;
    return true;
  });
  const target = positional[0];
  if (!target) {
    console.error('ERROR: diagnose-auth requires an alias or URL\n');
    console.error('Run "adcp diagnose-auth --help" for usage');
    process.exit(2);
  }

  // Resolve the agent config (alias, built-in, or bare URL). Protocol is fixed
  // to MCP because diagnose-auth exercises MCP-specific wire behavior.
  let agentConfig;
  if (BUILT_IN_AGENTS[target]) {
    const builtIn = BUILT_IN_AGENTS[target];
    agentConfig = {
      id: target,
      name: target,
      agent_uri: builtIn.url,
      protocol: builtIn.protocol || 'mcp',
      auth_token: builtIn.auth_token,
    };
  } else if (isAlias(target)) {
    const saved = getAgent(target);
    agentConfig = {
      id: target,
      name: target,
      agent_uri: saved.url,
      protocol: saved.protocol || 'mcp',
      oauth_tokens: saved.oauth_tokens,
      oauth_client: saved.oauth_client,
      auth_token: saved.auth_token,
    };
  } else if (target.startsWith('http://') || target.startsWith('https://')) {
    agentConfig = {
      id: target,
      name: target,
      agent_uri: target,
      protocol: 'mcp',
    };
  } else {
    console.error(`ERROR: '${target}' is not a valid alias or URL\n`);
    process.exit(2);
  }

  const { runAuthDiagnosis } = require('../dist/lib/auth/oauth/index.js');
  const report = await runAuthDiagnosis(agentConfig, {
    allowPrivateIp,
    skipRefresh,
    skipToolCall,
    probeToolName,
    includeTokens,
  });

  if (jsonOutput) {
    await writeJsonOutput(report);
    process.exit(hasLikelyHypothesis(report) ? 1 : 0);
  }

  renderDiagnosisReport(report);
  process.exit(hasLikelyHypothesis(report) ? 1 : 0);
}

function hasLikelyHypothesis(report) {
  return report.hypotheses.some(h => h.verdict === 'likely');
}

const STEP_LABELS = {
  probe_protected_resource_metadata: 'RFC 9728 protected-resource metadata',
  probe_authorization_server_metadata: 'RFC 8414 authorization-server metadata',
  decode_current_token: 'Decode current access token',
  token_refresh_attempt: 'Refresh grant (RFC 8707 `resource`)',
  decode_refreshed_token: 'Decode refreshed access token',
  list_tools_probe: 'Unauthenticated tools/list probe',
  tool_call_probe: 'Authenticated tool_call probe',
};

function renderDiagnosisReport(report) {
  // Everything below except the step labels and verdict badges can come from
  // the agent or its authorization server, so escape it before printing.
  const esc = escapeTerminalControlChars;
  console.log(`\n🔍 OAuth Diagnosis — ${esc(report.agentUrl)}`);
  if (report.aliasId && report.aliasId !== report.agentUrl) {
    console.log(`   Alias: ${esc(report.aliasId)}`);
  }
  console.log(`   Generated: ${report.generatedAt}\n`);

  console.log(`WIRE STEPS`);
  for (const step of report.steps) {
    const label = STEP_LABELS[step.name] || step.name;
    const prefix = `  • ${label}`;
    if (step.error) {
      console.log(`${prefix}  ↳ skipped: ${escapeTerminalControlChars(step.error)}`);
      continue;
    }
    if (step.http) {
      const statusBadge = step.http.status === 0 ? 'ERR' : `HTTP ${step.http.status}`;
      console.log(`${prefix}  ↳ ${step.http.method} ${esc(step.http.url)}  ${statusBadge}`);
      if (step.http.error) console.log(`      error: ${esc(step.http.error)}`);
      const wwwAuth = step.http.headers['www-authenticate'];
      if (wwwAuth) console.log(`      WWW-Authenticate: ${esc(wwwAuth)}`);
    } else if (step.decodedToken) {
      const audClaim = step.decodedToken.claims.aud;
      const aud = audClaim === undefined ? '(missing)' : esc(JSON.stringify(audClaim));
      const issClaim = step.decodedToken.claims.iss;
      const iss =
        issClaim === undefined ? '(missing)' : esc(typeof issClaim === 'string' ? issClaim : JSON.stringify(issClaim));
      const expStr = formatJwtExpClaim(step.decodedToken.claims.exp);
      console.log(`${prefix}  ↳ JWT: iss=${iss}  aud=${aud}  exp=${expStr}`);
    } else {
      console.log(`${prefix}  ↳ (no token / opaque token)`);
    }
    if (step.notes) {
      for (const note of step.notes) console.log(`      note: ${esc(note)}`);
    }
  }

  console.log(`\nHYPOTHESES (ranked)`);
  for (const h of report.hypotheses) {
    const badge = formatVerdict(h.verdict);
    const id = h.id.padEnd(3);
    console.log(`\n  ${id} ${badge}  ${esc(h.title)}`);
    console.log(`       ${esc(h.summary)}`);
    for (const ev of h.evidence) console.log(`       · ${esc(ev)}`);
  }

  const likely = report.hypotheses.filter(h => h.verdict === 'likely');
  if (likely.length === 0) {
    console.log(`\n✅ No likely failures identified.\n`);
  } else {
    console.log(`\n⚠️  ${likely.length} likely issue(s) identified.\n`);
    console.log(`NEXT STEPS`);
    for (const h of likely) {
      const fix = h.evidence.find(e => e.startsWith('Fix:'));
      if (fix) {
        console.log(`  ${h.id}: ${esc(fix.replace(/^Fix:\s*/, ''))}`);
      } else {
        console.log(`  ${h.id}: ${esc(h.summary)}`);
      }
    }
    console.log();
  }
}

function formatVerdict(verdict) {
  switch (verdict) {
    case 'likely':
      return '[likely]   ';
    case 'possible':
      return '[possible] ';
    case 'ruled_out':
      return '[ruled-out]';
    default:
      return '[n/a]      ';
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg === '--allow-v2' || arg.startsWith('--allow-v2='))) {
    console.error(
      'ERROR: --allow-v2 has been removed. AdCP 2 reached end of life on 2026-08-01; upgrade the agent to AdCP 3. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/migration-drop-adcp-2.md'
    );
    process.exit(2);
  }
  if (args[0] === 'identity') return require('./adcp-identity.js').handleIdentityCommand(args.slice(1));

  // `--version` / `-v` is handled before subcommands and before the
  // staleness probe — it should be a fast, side-effect-free identity
  // check. Adds a (compat shim) note when invoked through @adcp/client
  // so users know which package they're actually running. The shim sets
  // ADCP_INVOKED_VIA_SHIM=1 in its bin wrapper.
  if (args[0] === '--version' || args[0] === '-v') {
    const viaShim = process.env.ADCP_INVOKED_VIA_SHIM === '1';
    process.stdout.write(`@adcp/sdk@${LIBRARY_VERSION}${viaShim ? ' (invoked via @adcp/client compat shim)' : ''}\n`);
    process.exit(0);
  }

  // Fire a staleness check in the background so a months-old cached
  // CLI doesn't run silently. Fails silent on any network/FS hiccup;
  // skipped in CI, non-TTY, --json, and when ADCP_SKIP_VERSION_CHECK=1.
  scheduleVersionCheck(LIBRARY_VERSION);

  // Handle subcommands before global --help so their own --help works
  if (args[0] === 'registry') {
    const code = await handleRegistryCommand(args.slice(1));
    process.exitCode = code;
    return;
  }

  if (args[0] === 'init') {
    const { handleInitCommand } = require('./adcp-project.js');
    await handleInitCommand(
      args.slice(1).filter(arg => arg !== '--allow-http'),
      { libraryVersion: LIBRARY_VERSION }
    );
    return;
  }

  if (args[0] === 'doctor') {
    const { handleDoctorCommand } = require('./adcp-project.js');
    await handleDoctorCommand(
      args.slice(1).filter(arg => arg !== '--allow-http'),
      {
        libraryVersion: LIBRARY_VERSION,
        adcpVersion: ADCP_VERSION,
        AdCPClient,
        detectProtocol,
        isAdcpVersionSupported,
        resolveAgent(name) {
          return BUILT_IN_AGENTS[name] ?? getAgent(name) ?? { url: name };
        },
      }
    );
    return;
  }

  if (args[0] === 'test') {
    await handleTestCommand(args.slice(1));
    return;
  }

  if (args[0] === 'comply') {
    await handleComplyCommand(args.slice(1));
    return;
  }

  if (args[0] === 'storyboard') {
    await handleStoryboardCommand(args.slice(1));
    return;
  }

  if (args[0] === 'specialism') {
    await handleSpecialismCommand(args.slice(1));
    return;
  }

  if (args[0] === 'check-network') {
    await handleCheckNetworkCommand(args.slice(1));
    return;
  }

  if (args[0] === 'mock-server') {
    await handleMockServerCommand(args.slice(1));
    return;
  }

  if (args[0] === 'signing') {
    const { handleSigningCommand } = require('./adcp-signing.js');
    await handleSigningCommand(args.slice(1));
    return;
  }

  if (args[0] === 'grade') {
    const { handleGradeCommand } = require('./adcp-grade.js');
    await handleGradeCommand(args.slice(1));
    return;
  }

  if (args[0] === 'reference-seller') {
    const { handleReferenceSellerCommand } = require('./adcp-reporting.js');
    process.exitCode = await handleReferenceSellerCommand(args.slice(1));
    return;
  }

  if (args[0] === 'reporting') {
    const { handleReportingCommand } = require('./adcp-reporting.js');
    process.exitCode = await handleReportingCommand(args.slice(1), { resolveAgent, AdCPClient });
    return;
  }

  if (args[0] === 'fuzz') {
    const { handleFuzzCommand } = require('./adcp-fuzz.js');
    await handleFuzzCommand(args.slice(1));
    return;
  }

  if (args[0] === 'resolve') {
    const { handleResolveCommand } = require('./adcp-resolve.js');
    await handleResolveCommand(args.slice(1));
    return;
  }

  if (args[0] === 'diagnose-auth') {
    await handleDiagnoseAuthCommand(args.slice(1));
    return;
  }

  // `adcp diagnose oauth <alias>` — subcommand alias for `adcp diagnose-auth`.
  // The hyphenated form remains canonical (historical + shorter to type); the
  // subcommand form matches the `<noun> <verb>` convention some docs and
  // tooling expect.
  if (args[0] === 'diagnose' && args[1] === 'oauth') {
    await handleDiagnoseAuthCommand(args.slice(2));
    return;
  }

  // Handle help — guarded so `--save-auth --help` falls through to the
  // subcommand's dedicated help block below (that flow has its own --help
  // handler at the top).
  if (args[0] !== '--save-auth' && (args.includes('--help') || args.includes('-h') || args.length === 0)) {
    printUsage();
    process.exit(0);
  }

  // Handle agent management commands
  if (args[0] === '--save-auth') {
    // `adcp --save-auth --help` / `-h`: dedicated subcommand help. Kept up
    // top so it short-circuits before the parser rejects a missing alias.
    if (args.includes('--help') || args.includes('-h')) {
      console.log(`
adcp --save-auth <alias> <url> [protocol] [auth flags]

Save an agent URL under an alias in ~/.adcp/config.json so future commands
can use the alias in place of the URL.

AUTH METHODS (pick one):
  Static bearer token (default):
    --auth <token>            Pre-issued bearer token
    --no-auth                 Agent requires no auth

  HTTP Basic auth (RFC 7617, for gateways like Apigee/Kong/AWS API GW that
  front the agent with a BasicAuthentication policy):
    --auth <user:pass>        Credentials in 'user:pass' form
    --auth-scheme basic       Required to switch from bearer to Basic. The
                              username is checked for the RFC 7617 ban on
                              ':', and both halves are checked for CR/LF/NUL.

HEADERS (compose with any auth method):
    -H, --header K=V          Extra HTTP header on every request to this agent.
                              Repeatable. Persists in ~/.adcp/config.json.
                              Common use: -H x-adcp-tenant=<id> for routing behind
                              a reverse proxy. Authorization headers are reserved
                              for --auth and dropped here with a warning.

  Browser OAuth (authorization code flow):
    --oauth                   Opens a browser to authorize; stores tokens
                              so the SDK can refresh via refresh_token.

  OAuth client credentials (machine-to-machine, RFC 6749 §4.4):
    --client-id <value>       Literal client id
    --client-id-env <VAR>     Env var holding the client id
    --client-secret <value>   Literal client secret (stored in config 0600)
    --client-secret-env <VAR> Env var holding the secret (stored as
                              '$ENV:VAR' — nothing sensitive on disk)
    --scope <scope>           OAuth scope, if required
    --oauth-token-url <url>   Optional: AS token endpoint. Omit to discover
                              from the agent's RFC 9728 metadata + RFC 8414
                              authorization-server metadata.
    --oauth-auth-method basic|body
                              Where to send creds on the token request.
                              Default: basic (RFC 6749 §2.3.1). Some AS
                              deployments only accept body.

EXAMPLES:
  # Static bearer (local dev)
  adcp --save-auth mine https://agent.example.com/mcp --auth AB12

  # HTTP Basic (gateway-fronted agent — Apigee, Kong, AWS API GW)
  adcp --save-auth mine https://agent.example.com/mcp --auth user:pass --auth-scheme basic

  # Browser OAuth
  adcp --save-auth mine https://agent.example.com/mcp --oauth

  # Client credentials — token endpoint discovered from the agent
  adcp --save-auth mine https://agent.example.com/mcp \\
    --client-id abc123 --client-secret xyz789 --scope adcp

  # Client credentials with env-var indirection (CI)
  adcp --save-auth mine https://agent.example.com/mcp \\
    --client-id-env ADCP_CLIENT_ID --client-secret-env ADCP_CLIENT_SECRET

  # Override the discovered token endpoint
  adcp --save-auth mine https://agent.example.com/mcp \\
    --oauth-token-url https://auth.example.com/oauth/token \\
    --client-id abc123 --client-secret xyz789

OTHER FLAGS:
  --dry-run                   Print the resolved plan (discovered token
                              endpoint, scope, secret source) and exit
                              without exchanging tokens or writing the
                              config. Client-credentials only.

EXIT CODES:
  0  success
  1  runtime failure (discovery, exchange, network)
  2  usage / validation error

Secret storage: ~/.adcp/config.json is written with mode 0600. Treat it as
credential material — never sync or commit.
`);
      process.exit(0);
    }

    // Extract value-bearing flags and the positional args in one pass so we
    // don't have to reason about interleaving. Flags that take a value
    // consume the next token; boolean flags consume only themselves.
    const valueFlags = new Set([
      '--auth',
      '--auth-scheme',
      '--oauth-token-url',
      '--client-id',
      '--client-id-env',
      '--client-secret',
      '--client-secret-env',
      '--scope',
      '--oauth-auth-method',
    ]);
    const booleanFlags = new Set(['--no-auth', '--oauth', '--dry-run']);
    const parsedFlags = {};
    const positional = [];
    // `--header` / `-H KEY=VALUE` pairs accumulate (repeatable) and are persisted
    // alongside the alias as `agentConfig.headers`.
    const savedHeadersFromFlags = parseHeaderFlags(args.slice(1));
    {
      const rest = args.slice(1);
      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (savedHeadersFromFlags.consumedTokens.has(tok)) {
          // --header / -H consumed by parseHeaderFlags above; skip the value too
          // when it's the long-form `--header KEY=VALUE` or `-H KEY=VALUE` shape.
          if (tok === '-H' || tok === '--header') i++;
          continue;
        }
        if (valueFlags.has(tok)) {
          const val = rest[i + 1];
          if (val === undefined || val.startsWith('--')) {
            console.error(`ERROR: ${tok} requires a value\n`);
            process.exit(2);
          }
          parsedFlags[tok] = val;
          i++;
        } else if (booleanFlags.has(tok)) {
          parsedFlags[tok] = true;
        } else {
          // Equals-form: `--auth-scheme=basic` (no space). The long-form
          // valueFlags check above only matches the bare flag name; the
          // equals form lands here. Mirror the parsing pattern used at the
          // top-level parseAuthSchemeFlag so the two surfaces stay aligned.
          const eqMatch = /^(--[a-z-]+)=(.+)$/i.exec(tok);
          if (eqMatch && valueFlags.has(eqMatch[1])) {
            parsedFlags[eqMatch[1]] = eqMatch[2];
          } else {
            positional.push(tok);
          }
        }
      }
    }
    const savedHeaders = savedHeadersFromFlags.customHeaders;

    const providedAuthToken = parsedFlags['--auth'] ?? null;
    // Honor `ADCP_AUTH_SCHEME` on the save path too — CI scripts that set it
    // globally shouldn't have to re-pass the flag on every `adcp --save-auth`.
    // The CLI flag wins on conflict (consistent with the runtime path).
    const providedAuthScheme = parsedFlags['--auth-scheme'] ?? process.env.ADCP_AUTH_SCHEME ?? null;
    if (providedAuthScheme !== null && providedAuthScheme !== 'bearer' && providedAuthScheme !== 'basic') {
      const sourceLabel = parsedFlags['--auth-scheme'] !== undefined ? '--auth-scheme' : 'ADCP_AUTH_SCHEME env var';
      console.error(`ERROR: ${sourceLabel} must be 'bearer' or 'basic', got: ${providedAuthScheme}\n`);
      process.exit(2);
    }
    if (providedAuthScheme === 'basic' && providedAuthToken !== null) {
      // Validate at register time so a typo (missing `:`) doesn't get persisted
      // to disk and then surface as a confusing decode error on every later call.
      decodeBasicCredentials(providedAuthToken, '--auth');
    }
    if (providedAuthScheme !== null && providedAuthToken === null) {
      console.error('ERROR: --auth-scheme requires --auth (no token to interpret)\n');
      process.exit(2);
    }
    const noAuthFlag = parsedFlags['--no-auth'] === true;
    const oauthFlag = parsedFlags['--oauth'] === true;
    const dryRunFlag = parsedFlags['--dry-run'] === true;
    const oauthEndpoint = parsedFlags['--oauth-token-url'] ?? null;
    const clientId = parsedFlags['--client-id'] ?? null;
    const clientIdEnv = parsedFlags['--client-id-env'] ?? null;
    const clientSecret = parsedFlags['--client-secret'] ?? null;
    const clientSecretEnv = parsedFlags['--client-secret-env'] ?? null;
    const scope = parsedFlags['--scope'] ?? null;
    const oauthAuthMethod = parsedFlags['--oauth-auth-method'] ?? null;
    const clientCredentialsRequested =
      oauthEndpoint !== null ||
      clientId !== null ||
      clientIdEnv !== null ||
      clientSecret !== null ||
      clientSecretEnv !== null;

    let alias = positional[0];
    let url = positional[1] || null;
    const protocol = positional[2] || null;

    if (!alias) {
      console.error('ERROR: --save-auth requires an alias\n');
      console.error(
        'Usage: adcp --save-auth <alias> [url] [protocol] [--auth token | --no-auth | --oauth | --client-id ... --client-secret ...]\n'
      );
      console.error('Example: adcp --save-auth myagent https://agent.example.com --auth your_token\n');
      console.error('         adcp --save-auth myagent https://oauth-server.com/mcp --oauth\n');
      console.error('         adcp --save-auth myagent https://agent.example.com \\\n');
      console.error('           --client-id myid --client-secret mysecret --scope adcp\n');
      console.error('           (token endpoint discovered from the agent URL — see --save-auth --help)\n');
      process.exit(2);
    }

    // Check if first arg looks like a URL (common mistake)
    if (alias.startsWith('http://') || alias.startsWith('https://')) {
      console.error('\n⚠️  It looks like you provided a URL without an alias.\n');
      console.error('The --save-auth command requires an alias name first:\n');
      console.error(`  adcp --save-auth <alias> <url>\n`);
      console.error('Example:\n');
      console.error(`  adcp --save-auth myagent ${alias}\n`);
      process.exit(2);
    }

    // Mutex: --auth and --no-auth are incompatible with each other and with
    // any OAuth mode. Browser --oauth is incompatible with client-credentials
    // flags (they're two different OAuth flows). `--oauth` with credentials
    // is allowed — harmless redundancy since credentials already imply M2M.
    if (providedAuthToken !== null && (noAuthFlag || oauthFlag || clientCredentialsRequested)) {
      console.error('ERROR: --auth cannot be combined with --no-auth, --oauth, or client-credentials flags\n');
      process.exit(2);
    }
    if (noAuthFlag && (oauthFlag || clientCredentialsRequested)) {
      console.error('ERROR: --no-auth cannot be combined with --oauth or client-credentials flags\n');
      process.exit(2);
    }
    if (oauthFlag && clientCredentialsRequested && !clientId && !clientIdEnv && !clientSecret && !clientSecretEnv) {
      // Only `--oauth-token-url` (no actual credentials) alongside `--oauth`
      // is ambiguous — a token URL isn't useful for the browser flow.
      console.error(
        'ERROR: --oauth (browser) cannot be combined with --oauth-token-url; omit --oauth or supply --client-id / --client-secret\n'
      );
      process.exit(2);
    }

    if (oauthAuthMethod !== null && !clientCredentialsRequested) {
      console.error('ERROR: --oauth-auth-method is only valid with client credentials\n');
      process.exit(2);
    }
    if (oauthAuthMethod !== null && oauthAuthMethod !== 'basic' && oauthAuthMethod !== 'body') {
      console.error("ERROR: --oauth-auth-method must be 'basic' or 'body'\n");
      process.exit(2);
    }

    // Handle client credentials save flow (RFC 6749 §4.4 — M2M OAuth)
    if (clientCredentialsRequested) {
      if (!url) {
        console.error('ERROR: client credentials require a URL\n');
        console.error(
          'Usage: adcp --save-auth <alias> <url> --client-id ID --client-secret SECRET [--scope adcp]\n' +
            '       (token endpoint is discovered from the agent URL; pass --oauth-token-url to override)\n'
        );
        process.exit(2);
      }

      // Arg-shape validation first — these are pure flag checks, no reason
      // to do network discovery before we know the inputs even compose.
      if (clientId !== null && clientIdEnv !== null) {
        console.error('ERROR: Cannot combine --client-id and --client-id-env — pick one\n');
        process.exit(2);
      }
      if (clientSecret !== null && clientSecretEnv !== null) {
        console.error('ERROR: Cannot combine --client-secret and --client-secret-env — pick one\n');
        process.exit(2);
      }
      if (clientId === null && clientIdEnv === null) {
        console.error('ERROR: --client-id or --client-id-env is required for client credentials\n');
        process.exit(2);
      }
      if (clientSecret === null && clientSecretEnv === null) {
        console.error('ERROR: --client-secret or --client-secret-env is required for client credentials\n');
        process.exit(2);
      }

      // Discover the token endpoint from the agent if --oauth-token-url was
      // omitted. Walks the RFC 9728 protected-resource metadata, RFC 8414
      // authorization-server metadata, and OIDC Discovery 1.0 fallback
      // (same probe that powers `adcp diagnose-auth`). `allowPrivateIp:
      // true` matches the CLI's operator-driven trust model (the operator
      // typed this URL).
      let resolvedOauthEndpoint = oauthEndpoint;
      let discoveredRequirements = null;
      if (!resolvedOauthEndpoint) {
        console.log(`\n🔍 Discovering OAuth token endpoint from ${url}...`);
        console.log('   Probing /.well-known/oauth-protected-resource → authorization-server metadata');
        try {
          discoveredRequirements = await discoverAuthorizationRequirements(url, { allowPrivateIp: true });
          if (discoveredRequirements && discoveredRequirements.tokenEndpoint) {
            resolvedOauthEndpoint = discoveredRequirements.tokenEndpoint;
            // Print only the host so the operator can confirm the discovered
            // realm without exposing query-string or path components that
            // sometimes carry tenant identifiers. CodeQL flags this site as
            // clear-text logging when it sees the full URL flowing from the
            // discovery probe.
            const endpointHost = (() => {
              try {
                return new URL(resolvedOauthEndpoint).host;
              } catch {
                return '<unparseable>';
              }
            })();
            console.log(`   Found token endpoint host: ${endpointHost}`);
            if (discoveredRequirements.authorizationServer) {
              console.log(`   Authorization server: ${discoveredRequirements.authorizationServer}`);
            }
            // PRM is allowed to list multiple authorization_servers. We take
            // [0] per RFC 9728 §3.3 preference ordering — warn the operator
            // when there's more than one so a silently-wrong tenant surfaces
            // during debugging rather than at runtime.
            if (
              Array.isArray(discoveredRequirements.authorizationServers) &&
              discoveredRequirements.authorizationServers.length > 1
            ) {
              console.log(
                `   ⚠️  Multiple authorization_servers advertised (${discoveredRequirements.authorizationServers.length}); using the first: ${discoveredRequirements.authorizationServers[0]}`
              );
              for (const alt of discoveredRequirements.authorizationServers.slice(1)) {
                console.log(`        also: ${alt}`);
              }
            }
            if (discoveredRequirements.metadataSource === 'openid-configuration') {
              console.log('   (metadata via OpenID Connect Discovery fallback)');
            }
          } else {
            console.error('\n❌ Could not discover an OAuth token endpoint from the agent.\n');
            console.error('   The agent did not advertise RFC 9728 protected-resource metadata, or');
            console.error('   its authorization server metadata did not include a token_endpoint.\n');
            console.error(`   Run 'adcp diagnose-auth ${url}' to see exactly what the agent advertises.`);
            console.error('   Or pass --oauth-token-url <url> explicitly.\n');
            process.exit(1);
          }
        } catch (err) {
          console.error(`\n❌ Token-endpoint discovery failed while probing the agent: ${err.message}\n`);
          console.error(`   Run 'adcp diagnose-auth ${url}' for details, or pass --oauth-token-url explicitly.\n`);
          process.exit(1);
        }
      }

      // TLS enforcement. Parse as a URL so `http://localhost.attacker.com`
      // (which naively `startsWith`ed `http://localhost`) doesn't sneak
      // through. The library does the same check one call later, but the
      // CLI error message here is more actionable than the library's.
      {
        let parsedTokenUrl;
        try {
          parsedTokenUrl = new URL(resolvedOauthEndpoint);
        } catch {
          console.error(`ERROR: token endpoint is not a valid URL: ${resolvedOauthEndpoint}\n`);
          process.exit(2);
        }
        const tokenHost = parsedTokenUrl.hostname;
        const isLoopback =
          tokenHost === 'localhost' || tokenHost === '127.0.0.1' || tokenHost === '[::1]' || tokenHost === '::1';
        if (parsedTokenUrl.protocol !== 'https:' && !(parsedTokenUrl.protocol === 'http:' && isLoopback)) {
          console.error('ERROR: token endpoint must be an HTTPS URL (or http://localhost for testing)\n');
          process.exit(2);
        }
        if (parsedTokenUrl.username || parsedTokenUrl.password) {
          console.error(
            'ERROR: token endpoint must not contain user:pass@ userinfo — use --client-id / --client-secret instead\n'
          );
          process.exit(2);
        }
      }

      // Pre-check grant_types_supported when the AS published it. RFC 8414
      // says the field is optional (default: ["authorization_code",
      // "implicit"]), so absence is "unknown, try your grant"; presence
      // without `client_credentials` is a hard no and worth bailing on
      // before we leak the secret to an AS that can't use it.
      if (
        discoveredRequirements &&
        Array.isArray(discoveredRequirements.grantTypesSupported) &&
        !discoveredRequirements.grantTypesSupported.includes('client_credentials')
      ) {
        console.error('\n❌ The discovered authorization server does not support the client_credentials grant.');
        console.error(
          `   grant_types_supported = [${discoveredRequirements.grantTypesSupported.join(', ')}] at ${discoveredRequirements.authorizationServer}`
        );
        console.error('   Register a CC-capable client with the AS, or pass --oauth-token-url to override.\n');
        process.exit(1);
      }

      const credentials = {
        token_endpoint: resolvedOauthEndpoint,
        client_id: clientIdEnv !== null ? toEnvSecretReference(clientIdEnv) : clientId,
        client_secret: clientSecretEnv !== null ? toEnvSecretReference(clientSecretEnv) : clientSecret,
        ...(scope ? { scope } : {}),
        ...(oauthAuthMethod ? { auth_method: oauthAuthMethod } : {}),
      };

      console.log(`\n🔐 Setting up OAuth client credentials for '${alias}'...`);
      if (oauthFlag) {
        // Accept --oauth alongside credentials but tell the user it's a
        // no-op — credentials already imply M2M. Leaving it silent would be
        // a did-my-flag-do-anything moment.
        console.log('   Note: --oauth is redundant with client credentials and was ignored.');
      }
      console.log(`Agent URL:     ${url}`);
      console.log(`Token URL:     ${resolvedOauthEndpoint}${oauthEndpoint ? '' : ' (discovered)'}`);
      if (discoveredRequirements && discoveredRequirements.authorizationServer && !oauthEndpoint) {
        console.log(`AS:            ${discoveredRequirements.authorizationServer}`);
      }
      console.log(`Scope:         ${scope || '(none)'}`);
      console.log(
        `Secret source: ${clientSecretEnv !== null ? `env var $${clientSecretEnv}` : 'literal (stored in config)'}\n`
      );

      if (dryRunFlag) {
        console.log('🧪 Dry run — would save the agent with the above config.');
        console.log('   No token exchange, no config file write. Rerun without --dry-run to persist.\n');
        process.exit(0);
      }

      let tokens;
      try {
        console.log('Exchanging credentials for an access token...');
        // CLI is operator-driven — the user explicitly pointed us at the URL,
        // so localhost / private-IP endpoints are expected for dev setups.
        // Library consumers accepting untrusted configs omit this flag and
        // get the default SSRF guard.
        tokens = await exchangeClientCredentials(credentials, { allowPrivateIp: true });
      } catch (err) {
        if (err instanceof MissingEnvSecretError) {
          console.error(`\n❌ ${err.message}\n`);
          process.exit(1);
        }
        if (err instanceof ClientCredentialsExchangeError) {
          console.error(`\n❌ ${err.message}`);
          if (err.oauthError === 'invalid_client') {
            console.error('   Check that --client-id and --client-secret are correct.');
          } else if (err.oauthError === 'invalid_scope') {
            console.error('   The authorization server rejected the requested --scope.');
          } else if (err.oauthError === 'unauthorized_client') {
            console.error('   The client is not authorized to use the client_credentials grant.');
          } else if (err.oauthError === 'invalid_grant') {
            console.error("   Confirm the client is enabled for the 'client_credentials' grant type.");
          } else if (err.oauthError === 'invalid_request') {
            console.error('   Token endpoint rejected the request shape.');
            console.error('   Try --oauth-auth-method body (or basic, if you used body).');
          } else if (err.kind === 'malformed' && !err.oauthError) {
            // The #1 CC footgun: user pastes the issuer URL (or the
            // authorization endpoint, or a .well-known metadata doc) as
            // --oauth-token-url. We land here for any non-OAuth response
            // shape — HTML 200, redirect, 404/405, no-JSON-body, HTTP 200
            // without access_token. All the same user mistake.
            const statusHint = err.httpStatus ? `HTTP ${err.httpStatus} ` : '';
            console.error(`   The token endpoint returned an unexpected ${statusHint}response.`);
            console.error('   The most common cause is --oauth-token-url pointing at the issuer,');
            console.error('   authorization endpoint, or a .well-known metadata URL instead of the');
            console.error('   token endpoint. Check the AS docs for the exact URL');
            console.error('   (commonly /oauth/token, /oauth2/token, or /connect/token).');
          } else if (err.kind === 'network') {
            console.error('   The token endpoint is unreachable. Check the URL, DNS, and firewall.');
          }
          console.error('');
          process.exit(1);
        }
        throw err;
      }

      console.log(`✅ Token exchange succeeded (expires_in: ${tokens.expires_in ?? 'unspecified'})\n`);

      saveAgent(alias, {
        url,
        protocol: protocol || 'mcp',
        oauth_client_credentials: credentials,
        oauth_tokens: tokens,
        ...(Object.keys(savedHeaders).length > 0 && { headers: savedHeaders }),
      });

      console.log(`✅ Agent '${alias}' saved with client credentials.`);
      console.log(`Use: adcp ${alias} <tool> <payload>`);
      console.log('Tokens will refresh automatically when they expire.\n');
      process.exit(0);
    }

    // Handle OAuth save flow
    if (oauthFlag) {
      if (!url) {
        console.error('ERROR: --oauth requires a URL\n');
        console.error('Usage: adcp --save-auth <alias> <url> --oauth\n');
        process.exit(2);
      }

      // OAuth is only for MCP
      const detectedProtocol = protocol || (url.includes('/mcp') ? 'mcp' : null);
      if (detectedProtocol && detectedProtocol !== 'mcp') {
        console.error('ERROR: OAuth is only supported for MCP protocol\n');
        process.exit(2);
      }

      // Inverse of the client-credentials `grant_types_supported` pre-check:
      // bail early if the AS the agent points at can't actually do the
      // browser flow. Don't gate when `grant_types_supported` is absent
      // (RFC 8414 default is ['authorization_code', 'implicit'], so absence
      // is still consistent with browser flow).
      try {
        const req = await discoverAuthorizationRequirements(url, { allowPrivateIp: true });
        if (req && Array.isArray(req.grantTypesSupported) && !req.grantTypesSupported.includes('authorization_code')) {
          console.error('\n❌ The discovered authorization server does not support the authorization_code grant.');
          console.error(
            `   grant_types_supported = [${req.grantTypesSupported.join(', ')}] at ${req.authorizationServer}`
          );
          console.error('   Use client credentials instead: --client-id <id> --client-secret <secret>\n');
          process.exit(1);
        }
      } catch {
        // Discovery is best-effort for this pre-check — if it fails, let the
        // MCP SDK's OAuth provider surface the real error at connect time.
      }

      console.log(`\n🔐 Setting up OAuth for '${alias}'...`);
      console.log(`URL: ${url}\n`);

      // Create a temporary agent config for OAuth
      const tempAgent = {
        id: alias,
        name: alias,
        agent_uri: url,
        protocol: 'mcp',
      };

      const { Client: MCPClient } = require('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');

      const oauthProvider = createCLIOAuthProvider(tempAgent, { allowHttp: args.includes('--allow-http') });
      const mcpClient = new MCPClient(
        { name: 'adcp-cli', version: '1.0.0' },
        { jsonSchemaValidator: sharedLegacyJsonSchemaValidator }
      );
      const createTransport = () => new StreamableHTTPClientTransport(new URL(url), { authProvider: oauthProvider });

      let transport = createTransport();

      try {
        console.log('Connecting to verify OAuth support...');
        await mcpClient.connect(transport);
        // If we connected without OAuth, the server doesn't require it
        console.log('\n⚠️  Server connected without requiring OAuth.');
        console.log('Saving agent without OAuth tokens.\n');
        await oauthProvider.cleanup();
        await mcpClient.close();
        saveAgent(alias, {
          url,
          protocol: 'mcp',
          ...(Object.keys(savedHeaders).length > 0 && { headers: savedHeaders }),
        });
        console.log(`✅ Agent '${alias}' saved.`);
        console.log(`Use: adcp ${alias} <tool> <payload>\n`);
      } catch (error) {
        if (error instanceof UnauthorizedError || error.name === 'UnauthorizedError') {
          console.log('OAuth authorization required.');
          console.log('Opening browser for authentication...\n');

          try {
            const code = await oauthProvider.waitForCallback();
            console.log('Authorization received!');
            await transport.finishAuth(code);

            // Save agent with OAuth tokens
            const agentConfig = {
              url,
              protocol: 'mcp',
              oauth_tokens: tempAgent.oauth_tokens,
              oauth_client: tempAgent.oauth_client,
              ...(Object.keys(savedHeaders).length > 0 && { headers: savedHeaders }),
            };
            saveAgent(alias, agentConfig);

            console.log(`\n✅ Agent '${alias}' saved with OAuth tokens.`);
            console.log(`Use: adcp ${alias} <tool> <payload>\n`);

            await oauthProvider.cleanup();
            await mcpClient.close();
          } catch (authError) {
            await oauthProvider.cleanup();
            console.error('\n❌ OAuth failed:', authError.message);
            process.exit(1);
          }
        } else {
          await oauthProvider.cleanup();
          console.error('\n❌ Connection failed:', error.message);
          process.exit(1);
        }
      }
      process.exit(0);
    }

    // Determine mode:
    // - If URL provided AND (--auth or --no-auth): fully non-interactive
    // - Otherwise: interactive (prompts for missing values)
    const hasAuthDecision = providedAuthToken !== null || noAuthFlag;
    const nonInteractive = url && hasAuthDecision;

    await interactiveSetup(
      alias,
      url,
      protocol,
      providedAuthToken,
      nonInteractive,
      noAuthFlag,
      savedHeaders,
      providedAuthScheme
    );
    process.exit(0);
  }

  if (args[0] === '--list-agents') {
    const agents = listAgents();
    const aliases = Object.keys(agents);

    if (aliases.length === 0) {
      console.log('\nNo saved agents found.');
      console.log('Use: adcp --save-auth <alias> <url>\n');
      process.exit(0);
    }

    console.log('\n📋 Saved Agents:\n');
    aliases.forEach(alias => {
      const agent = agents[alias];
      console.log(`  ${alias}`);
      console.log(`    URL: ${agent.url}`);
      if (agent.protocol) {
        console.log(`    Protocol: ${agent.protocol}`);
      }
      if (agent.auth_token) {
        if (agent.auth_scheme === 'basic') {
          // For basic, show the username — it's already on disk in cleartext
          // and seeing it makes the alias immediately recognizable (e.g. tells
          // you which gateway tenant this alias talks to). Password is the
          // sensitive half and stays hidden.
          const colonIdx = agent.auth_token.indexOf(':');
          const username = colonIdx > 0 ? agent.auth_token.slice(0, colonIdx) : '(malformed)';
          console.log(`    Auth: HTTP Basic (user=${username})`);
        } else {
          console.log(`    Auth: bearer token configured`);
        }
      }
      if (agent.oauth_client_credentials) {
        // Intentionally minimal: show only that CC is configured and the
        // token endpoint. Reading any other field from
        // oauth_client_credentials here trips CodeQL's clear-text-logging
        // rule regardless of whether the value is actually sensitive. For
        // the full secret-source breakdown, consult ~/.adcp/config.json
        // (via --show-config).
        console.log('    OAuth: client credentials');
      } else if (agent.oauth_tokens) {
        const hasValid = hasValidOAuthTokens(agent);
        console.log(`    OAuth: ${hasValid ? 'valid tokens' : 'expired (use --oauth to refresh)'}`);
      }
      if (agent.headers && Object.keys(agent.headers).length > 0) {
        // Header NAMES only — values may carry tenant routing tokens or other
        // sensitive context. Mirrors the CodeQL-driven minimalism applied to
        // oauth_client_credentials above.
        console.log(`    Headers: ${Object.keys(agent.headers).join(', ')}`);
      }
      console.log('');
    });
    console.log(`Config: ${getConfigPath()}\n`);
    process.exit(0);
  }

  if (args[0] === '--remove-agent') {
    const alias = args[1];

    if (!alias) {
      console.error('ERROR: --remove-agent requires an alias\n');
      process.exit(2);
    }

    if (removeAgent(alias)) {
      console.log(`\n✅ Removed agent '${alias}'\n`);
    } else {
      console.error(`\nERROR: Agent '${alias}' not found\n`);
      process.exit(2);
    }
    process.exit(0);
  }

  if (args[0] === '--show-config') {
    console.log(`\nConfig file: ${getConfigPath()}\n`);
    process.exit(0);
  }

  // Handle --clear-oauth command
  if (args.includes('--clear-oauth')) {
    const positionalArgs = args.filter(arg => !arg.startsWith('--'));
    const alias = positionalArgs[0];

    if (!alias) {
      console.error('ERROR: --clear-oauth requires an agent alias\n');
      console.error('Usage: adcp <alias> --clear-oauth\n');
      process.exit(2);
    }

    if (!isAlias(alias)) {
      console.error(`ERROR: '${alias}' is not a saved agent alias\n`);
      process.exit(2);
    }

    const agentConfig = getAgent(alias);
    if (
      !agentConfig.oauth_tokens &&
      !agentConfig.oauth_client &&
      !agentConfig.oauth_code_verifier &&
      !agentConfig.oauth_discovery_state
    ) {
      console.log(`\nAgent '${alias}' has no OAuth tokens to clear.\n`);
      process.exit(0);
    }

    // Clear OAuth tokens from agent config
    delete agentConfig.oauth_tokens;
    delete agentConfig.oauth_client;
    delete agentConfig.oauth_code_verifier;
    delete agentConfig.oauth_discovery_state;
    saveAgent(alias, agentConfig);

    console.log(`\n✅ Cleared OAuth tokens for '${alias}'`);
    console.log('Use --oauth to re-authenticate.\n');
    process.exit(0);
  }

  // Parse arguments
  if (args.length < 1) {
    console.error('ERROR: Missing required arguments\n');
    printUsage();
    process.exit(2);
  }

  // Parse options first
  const authIndex = args.indexOf('--auth');
  let authToken = authIndex !== -1 ? args[authIndex + 1] : process.env.ADCP_AUTH_TOKEN;
  // `--auth-scheme bearer|basic`. Default null → defer to saved alias's
  // `auth_scheme`, then fall back to `bearer`. `--auth user:pass --auth-scheme
  // basic` is the gateway-Basic shape (e.g. an Apigee BasicAuthentication policy).
  let authScheme = parseAuthSchemeFlag(args);
  // adcp-client#1612: accept `--transport` as an alias for `--protocol`.
  // Hard-fail when the flag is present without a value, matching sites 1
  // and 2 — security review of #1619 flagged the silent-fallthrough as a
  // UX asymmetry: `adcp <cmd> --protocol` would auto-detect here while
  // exiting 2 with a clear error elsewhere.
  const protocolIndex = args.indexOf('--protocol');
  const transportIndex = args.indexOf('--transport');
  const flagIndex = protocolIndex !== -1 ? protocolIndex : transportIndex;
  const flagName = protocolIndex !== -1 ? '--protocol' : '--transport';
  let protocolFlag = null;
  if (flagIndex !== -1) {
    if (flagIndex + 1 >= args.length || args[flagIndex + 1].startsWith('--')) {
      console.error(`ERROR: ${flagName} requires a value (mcp or a2a)\n`);
      process.exit(2);
    }
    protocolFlag = args[flagIndex + 1];
  }
  const jsonOutput = args.includes('--json');
  const debug = args.includes('--debug') || process.env.ADCP_DEBUG === 'true';
  const waitForAsync = args.includes('--wait');
  const useLocalWebhook = args.includes('--local');
  const timeoutIndex = args.indexOf('--timeout');
  const timeout = timeoutIndex !== -1 ? parseInt(args[timeoutIndex + 1]) : 300000;
  // --header / -H KEY=VALUE: arbitrary outbound headers. Repeatable. Auth wins on conflict.
  const { customHeaders: cliHeaders, consumedTokens: headerTokens } = parseHeaderFlags(args);
  const useOAuth = args.includes('--oauth');
  const clearOAuth = args.includes('--clear-oauth');

  // Validate protocol flag if provided
  if (protocolFlag && protocolFlag !== 'mcp' && protocolFlag !== 'a2a') {
    console.error(`ERROR: Invalid protocol '${protocolFlag}'. Must be 'mcp' or 'a2a'\n`);
    printUsage();
    process.exit(2);
  }

  // Filter out flag arguments to find positional arguments
  const positionalArgs = args.filter(
    arg =>
      !arg.startsWith('--') &&
      arg !== authToken && // Don't include the auth token value
      arg !== authScheme && // Don't include the auth-scheme value
      arg !== protocolFlag && // Don't include the protocol value
      arg !== (timeoutIndex !== -1 ? args[timeoutIndex + 1] : null) && // Don't include timeout value
      !headerTokens.has(arg) // Drop -H and its KEY=VALUE payload
  );

  // Determine if first arg is alias or URL
  let protocol = protocolFlag; // Start with flag if provided
  let agentUrl;
  let toolName;
  let payloadArg;
  let savedAgent = null;

  const firstArg = positionalArgs[0];

  // Check if first arg is a built-in alias or saved alias
  if (BUILT_IN_AGENTS[firstArg]) {
    // Built-in test helper mode
    savedAgent = BUILT_IN_AGENTS[firstArg];
    agentUrl = savedAgent.url;

    // Protocol priority: --protocol flag > built-in config
    if (!protocol) {
      protocol = savedAgent.protocol;
    }

    toolName = positionalArgs[1];
    payloadArg = positionalArgs[2] || '{}';

    // Use built-in auth token if not overridden and available
    if (!authToken && savedAgent.auth_token) {
      authToken = savedAgent.auth_token;
    }

    if (debug) {
      console.error(`DEBUG: Using built-in agent '${firstArg}'`);
      console.error(`  ${savedAgent.description}`);
      console.error(`  URL: ${agentUrl}`);
      console.error(`  Protocol: ${protocol}`);
      console.error('');
    }
  } else if (isAlias(firstArg)) {
    // Alias mode - load saved agent config
    savedAgent = getAgent(firstArg);
    agentUrl = savedAgent.url;

    // Protocol priority: --protocol flag > saved config > auto-detect
    if (!protocol) {
      protocol = savedAgent.protocol || null;
    }

    toolName = positionalArgs[1];
    payloadArg = positionalArgs[2] || '{}';

    if (!authToken) {
      authToken = getEffectiveAuthToken(savedAgent);
    }
    // Honor the alias's saved scheme only when the caller didn't override
    // it explicitly. Lets a basic-auth alias work without `--auth-scheme basic`
    // on every invocation.
    if (authScheme === null && savedAgent.auth_scheme) {
      authScheme = savedAgent.auth_scheme;
    }

    if (debug) {
      console.error(`DEBUG: Using saved agent '${firstArg}'`);
      console.error(`  URL: ${agentUrl}`);
      if (protocol) {
        console.error(`  Protocol: ${protocol}`);
      }
      console.error('');
    }
  } else if (firstArg && (firstArg.startsWith('http://') || firstArg.startsWith('https://'))) {
    // URL mode
    agentUrl = firstArg;
    toolName = positionalArgs[1];
    payloadArg = positionalArgs[2] || '{}';
    // protocol already set from flag, or null for auto-detect
  } else {
    console.error(`ERROR: First argument must be an alias or URL\n`);
    console.error(`Available aliases: ${Object.keys(listAgents()).join(', ') || 'none'}\n`);
    printUsage();
    process.exit(2);
  }

  // Parse payload
  let payload;
  try {
    if (payloadArg === '-') {
      // Read from stdin
      const stdin = readFileSync(0, 'utf-8');
      payload = JSON.parse(stdin);
    } else if (payloadArg.startsWith('@')) {
      // Read from file
      const filePath = payloadArg.substring(1);
      const fileContent = readFileSync(filePath, 'utf-8');
      payload = JSON.parse(fileContent);
    } else {
      // Parse inline JSON
      payload = JSON.parse(payloadArg);
    }
  } catch (error) {
    console.error(`ERROR: Invalid JSON payload: ${error.message}\n`);
    process.exit(2);
  }

  // Auto-detect protocol if not specified
  if (!protocol) {
    if (debug || !jsonOutput) {
      console.error('🔍 Auto-detecting protocol...');
    }

    try {
      protocol = await detectProtocol(agentUrl);
      if (debug || !jsonOutput) {
        console.error(`✓ Detected protocol: ${protocol.toUpperCase()}\n`);
      }
    } catch (error) {
      console.error(`ERROR: Failed to detect protocol: ${error.message}\n`);
      console.error('Please specify protocol explicitly: adcp mcp <url> or adcp a2a <url>\n');
      process.exit(2);
    }
  }

  if (debug) {
    console.error('DEBUG: Configuration');
    console.error(`  Protocol: ${protocol}`);
    console.error(`  Agent URL: ${agentUrl}`);
    console.error(`  Tool: ${toolName || '(list tools)'}`);
    const authLabel = authToken
      ? authScheme === 'basic'
        ? 'basic (user:pass)'
        : 'bearer'
      : useOAuth
        ? 'oauth'
        : 'none';
    console.error(`  Auth: ${authLabel}`);
    console.error(`  Payload: ${JSON.stringify(payload, null, 2)}`);
    console.error('');
  }

  // Check OAuth requirements
  if (useOAuth && protocol !== 'mcp') {
    console.error('\n❌ ERROR: OAuth is only supported for MCP protocol\n');
    console.error('Use --auth TOKEN for A2A protocol authentication.\n');
    process.exit(2);
  }

  // Build agent config
  // If using OAuth (auth code or client credentials) with a saved alias,
  // attach the saved OAuth material so the library call path can refresh.
  let agentOAuthTokens = null;
  let agentOAuthClient = null;
  let agentOAuthClientCredentials = null;
  let agentAlias = null;

  if (savedAgent && isAlias(firstArg)) {
    agentAlias = firstArg;
    const fullSavedConfig = getAgent(firstArg);
    if (fullSavedConfig.oauth_client_credentials) {
      agentOAuthClientCredentials = fullSavedConfig.oauth_client_credentials;
      agentOAuthTokens = fullSavedConfig.oauth_tokens ?? null;
    } else if (useOAuth && fullSavedConfig.oauth_tokens) {
      agentOAuthTokens = fullSavedConfig.oauth_tokens;
      agentOAuthClient = fullSavedConfig.oauth_client;
      if (!jsonOutput && hasValidOAuthTokens({ oauth_tokens: agentOAuthTokens })) {
        console.log('Using saved OAuth tokens...\n');
      }
    }
  }

  // Runtime mutex: `--auth-scheme basic` is incompatible with any OAuth shape
  // (browser flow, refresh-token alias, or client credentials). The
  // `--save-auth` flow catches this at register time, but a user invoking
  // `adcp <oauth-alias> <tool> --auth user:pass --auth-scheme basic` would
  // previously have the basic credential silently dropped because the gating
  // logic below excludes basic when any OAuth material is present. Fail
  // closed instead — better a clear error than a credential silently ignored.
  if (authScheme === 'basic' && (useOAuth || agentOAuthClientCredentials || agentOAuthTokens)) {
    console.error(
      '\n❌ ERROR: --auth-scheme basic cannot be combined with --oauth or with an alias that has OAuth tokens / client credentials.\n' +
        '   The agent is already configured for OAuth — pick one auth method, not both.\n'
    );
    process.exit(2);
  }

  // Merge saved-alias headers (per-agent routing context, e.g. x-adcp-tenant)
  // with `-H KEY=VALUE` flags from the current invocation. CLI wins on conflict.
  let mergedHeaders = mergeHeaders(savedAgent && savedAgent.headers, cliHeaders);

  // Basic auth path: gateways like Apigee/Kong/AWS API GW with a
  // BasicAuthentication policy speak RFC 7617 (`Authorization: Basic
  // <base64(user:pass)>`), not OAuth bearer. We inject the encoded header
  // AFTER `mergeHeaders` runs so the reserved-key filter doesn't strip it.
  // The protocol layer (`src/lib/protocols/mcp.ts:475-477`,
  // `src/lib/protocols/a2a.ts:283-292`) spreads `customHeaders` before the
  // SDK-supplied Authorization, so suppressing `auth_token` here lets our
  // injected Basic header reach the wire intact.
  const useBasicAuth = authScheme === 'basic' && authToken;
  if (useBasicAuth) {
    // Helper extraction protects the invariant: this MUST run after
    // mergeHeaders() so the reserved-key filter doesn't strip the injection.
    // See `injectBasicAuthHeader`'s docstring for the full rationale.
    mergedHeaders = injectBasicAuthHeader(mergedHeaders, authToken);
  }

  // Advisory warning: surface ADCP_AUTH_SCHEME=basic when no token resolved
  // (otherwise the env var is silently no-op and adopters wonder why their
  // Basic gateway keeps 401ing). Only fires in the env-set-but-not-applied
  // case — the inverse (token-without-scheme → silent bearer) is the safe
  // direction.
  maybeWarnAuthSchemeIneffective(authToken, authScheme || 'bearer');

  // Create agent config
  const agentConfig = {
    id: 'cli-agent',
    name: 'CLI Agent',
    agent_uri: agentUrl,
    protocol: protocol,
    ...(authToken &&
      !useOAuth &&
      !agentOAuthClientCredentials &&
      !useBasicAuth && { auth_token: authToken, requiresAuth: true }),
    ...(useBasicAuth && { requiresAuth: true }),
    ...(agentOAuthTokens && { oauth_tokens: agentOAuthTokens }),
    ...(agentOAuthClient && { oauth_client: agentOAuthClient }),
    ...(agentOAuthClientCredentials && { oauth_client_credentials: agentOAuthClientCredentials }),
    ...(mergedHeaders && { headers: mergedHeaders }),
  };

  // For saved aliases with any OAuth material, attach a file-backed storage
  // so token refreshes (SDK auto-refresh for auth-code flow, client-credentials
  // re-exchange for CC flow) persist back to the config file. The storage
  // keys writes under the actual alias regardless of the synthetic
  // `cli-agent` id we use in memory.
  if (agentAlias && (agentOAuthTokens || agentOAuthClientCredentials)) {
    const storage = createFileOAuthStorage({
      configPath: getConfigPath(),
      agentKey: agentAlias,
    });
    bindAgentStorage(agentConfig, storage);
  }

  try {
    // If no tool name provided, display agent info
    if (!toolName) {
      if (debug) {
        console.error('DEBUG: No tool specified, displaying agent info...\n');
      }

      // For OAuth without a tool, just authenticate and list tools
      if (useOAuth && protocol === 'mcp') {
        const { Client: MCPClient } = require('@modelcontextprotocol/sdk/client/index.js');
        const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
        const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');

        const oauthProvider = createCLIOAuthProvider(agentConfig, {
          quiet: jsonOutput,
          allowHttp: args.includes('--allow-http'),
        });
        const mcpClient = new MCPClient(
          { name: 'adcp-cli', version: '1.0.0' },
          { jsonSchemaValidator: sharedLegacyJsonSchemaValidator }
        );
        const createTransport = () =>
          new StreamableHTTPClientTransport(new URL(agentUrl), { authProvider: oauthProvider });

        let transport = createTransport();

        try {
          if (!jsonOutput) {
            console.log('Connecting to MCP agent...');
          }
          await mcpClient.connect(transport);
        } catch (error) {
          if (error instanceof UnauthorizedError || error.name === 'UnauthorizedError') {
            if (!jsonOutput) {
              console.log('\nOAuth authorization required.');
              console.log('Opening browser for authentication...\n');
            }
            const code = await oauthProvider.waitForCallback();
            await transport.finishAuth(code);
            if (agentAlias && agentConfig.oauth_tokens) {
              const savedConfig = getAgent(agentAlias);
              savedConfig.oauth_tokens = agentConfig.oauth_tokens;
              savedConfig.oauth_client = agentConfig.oauth_client;
              saveAgent(agentAlias, savedConfig);
              if (!jsonOutput) {
                console.log(`OAuth tokens saved to '${agentAlias}'.\n`);
              }
            }
            transport = createTransport();
            await mcpClient.connect(transport);
          } else {
            await oauthProvider.cleanup();
            throw error;
          }
        }

        if (!jsonOutput) {
          console.log('Connected!\n');
        }

        // List tools
        const toolsResult = await mcpClient.listTools();
        await oauthProvider.cleanup();
        await mcpClient.close();

        if (jsonOutput) {
          await writeJsonOutput({ tools: toolsResult.tools, protocol: 'mcp', oauth: true });
        } else {
          console.log(`\n📋 Agent Information (OAuth)\n`);
          console.log(`Protocol: MCP`);
          console.log(`URL: ${agentUrl}`);
          console.log(`\nAvailable Tools (${toolsResult.tools.length}):\n`);
          toolsResult.tools.forEach((tool, i) => {
            console.log(`${i + 1}. ${tool.name}`);
            if (tool.description) {
              console.log(`   ${tool.description}`);
            }
            console.log('');
          });
        }
        process.exit(0);
      }

      await displayAgentInfo(agentConfig, jsonOutput);
      process.exit(0);
    }

    // Set up webhook handler if --wait flag is used
    let webhookHandler = null;
    let webhookUrl = null;
    let webhookSecret = null;

    if (waitForAsync) {
      const useNgrok = !useLocalWebhook;

      // Check if ngrok is available (unless using --local)
      if (useNgrok) {
        const ngrokAvailable = await AsyncWebhookHandler.isNgrokAvailable();
        if (!ngrokAvailable) {
          console.error('\n❌ ERROR: --wait flag requires ngrok to be installed\n');
          console.error('Install ngrok:');
          console.error('  Mac:     brew install ngrok');
          console.error('  Windows: choco install ngrok');
          console.error('  Linux:   Download from https://ngrok.com/download');
          console.error('\nOr use --local flag for local agents (e.g., http://localhost:3000)\n');
          process.exit(2);
        }
      }

      if (debug) {
        console.error(`DEBUG: Setting up ${useNgrok ? 'ngrok' : 'local'} webhook handler...\n`);
      }

      webhookSecret = randomBytes(32).toString('base64url');
      webhookHandler = new AsyncWebhookHandler({
        timeout: timeout,
        debug: debug,
        webhookSecret,
      });

      try {
        webhookUrl = await webhookHandler.start(useNgrok);

        if (!jsonOutput) {
          console.log(`\n🌐 ${useNgrok ? 'Public webhook' : 'Local webhook'} endpoint ready`);
          console.log(`   URL: ${webhookUrl}`);
          console.log(`   Timeout: ${timeout / 1000}s`);
          if (useLocalWebhook) {
            console.log(`   ⚠️  Local mode: Agent must be accessible at localhost`);
          }
          console.log('');
        }
      } catch (error) {
        console.error('\n❌ ERROR: Failed to start webhook handler\n');
        console.error(error.message);
        if (debug) {
          console.error('\nStack trace:');
          console.error(error.stack);
        }
        process.exit(1);
      }
    }

    // Handle OAuth flow for MCP if --oauth is specified
    if (useOAuth && protocol === 'mcp') {
      const { Client: MCPClient } = require('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');

      // Create OAuth provider
      const oauthProvider = createCLIOAuthProvider(agentConfig, {
        quiet: jsonOutput,
        allowHttp: args.includes('--allow-http'),
      });

      // Create MCP client
      const mcpClient = new MCPClient(
        { name: 'adcp-cli', version: '1.0.0' },
        { jsonSchemaValidator: sharedLegacyJsonSchemaValidator }
      );

      const createTransport = () =>
        new StreamableHTTPClientTransport(new URL(agentUrl), {
          authProvider: oauthProvider,
        });

      let transport = createTransport();
      let needsOAuth = !hasValidOAuthTokens(agentConfig);

      try {
        if (!jsonOutput) {
          console.log('Connecting to MCP agent...');
        }
        await mcpClient.connect(transport);
      } catch (error) {
        if (error instanceof UnauthorizedError || error.name === 'UnauthorizedError') {
          needsOAuth = true;
          if (!jsonOutput) {
            console.log('\nOAuth authorization required.');
            console.log('Opening browser for authentication...\n');
          }

          try {
            // Wait for user to complete OAuth in browser
            const code = await oauthProvider.waitForCallback();
            if (!jsonOutput) {
              console.log('Authorization received!');
            }

            // Finish OAuth flow
            await transport.finishAuth(code);

            // Save tokens to alias if using a saved agent
            if (agentAlias && agentConfig.oauth_tokens) {
              const savedConfig = getAgent(agentAlias);
              savedConfig.oauth_tokens = agentConfig.oauth_tokens;
              savedConfig.oauth_client = agentConfig.oauth_client;
              saveAgent(agentAlias, savedConfig);
              if (!jsonOutput) {
                console.log(`OAuth tokens saved to '${agentAlias}'.\n`);
              }
            }

            // Reconnect with new tokens
            if (!jsonOutput) {
              console.log('Reconnecting with OAuth tokens...');
            }
            transport = createTransport();
            await mcpClient.connect(transport);
          } catch (authError) {
            await oauthProvider.cleanup();
            throw authError;
          }
        } else {
          await oauthProvider.cleanup();
          throw error;
        }
      }

      if (!jsonOutput) {
        console.log('Connected!\n');
      }

      // Execute tool call directly via MCP
      try {
        const startTime = Date.now();
        const toolResult = await mcpClient.callTool({ name: toolName, arguments: payload });
        const responseTime = Date.now() - startTime;

        await oauthProvider.cleanup();
        await mcpClient.close();

        // Format result similar to AdCPClient response
        let resultData = toolResult;
        if (toolResult.content && Array.isArray(toolResult.content)) {
          const textContent = toolResult.content.find(c => c.type === 'text');
          if (textContent && textContent.text) {
            try {
              resultData = JSON.parse(textContent.text);
            } catch {
              resultData = textContent.text;
            }
          }
        }

        if (jsonOutput) {
          await writeJsonOutput({
            data: resultData,
            metadata: {
              protocol: 'mcp',
              responseTimeMs: responseTime,
              oauth: true,
            },
          });
        } else {
          console.log('\n✅ SUCCESS\n');
          console.log('Response:');
          console.log(JSON.stringify(resultData, null, 2));
          console.log('');
          console.log(`Protocol: MCP (OAuth)`);
          console.log(`Response Time: ${responseTime}ms`);
        }
        process.exit(0);
      } catch (toolError) {
        await oauthProvider.cleanup();
        await mcpClient.close();
        throw toolError;
      }
    }

    // Create ADCP client with optional webhook configuration
    // Note: AdCPClient (multi-agent) expects an array of configs
    const client = new AdCPClient([agentConfig], {
      debug: debug,
      ...(webhookUrl && {
        webhookUrlTemplate: webhookUrl,
        // Per-invocation random secret. A constant here would ship in npm, and
        // because `push_notification_config.authentication` is a scheme
        // selector rather than a fallback, registering it would actively
        // downgrade every `--wait` webhook to legacy HMAC keyed by a value
        // anyone can read out of the published package.
        webhookSecret,
      }),
    });

    if (debug) {
      console.error('DEBUG: Executing task...\n');
    }

    // Execute the task using the single agent client API
    const agentClient = client.agent('cli-agent');
    const result = await agentClient.executeTask(toolName, payload);

    // If waiting for async response, handle webhook
    if (waitForAsync && webhookHandler) {
      if (result.status === 'submitted' || result.status === 'working') {
        if (!jsonOutput) {
          console.log('📤 Task submitted, waiting for async response...');
        }

        try {
          const webhookResponse = await webhookHandler.waitForResponse();

          // Clean up webhook handler
          await webhookHandler.cleanup();

          // Output webhook response
          if (jsonOutput) {
            await writeJsonOutput(webhookResponse.result || webhookResponse);
          } else {
            console.log('\n✅ ASYNC RESPONSE RECEIVED\n');
            console.log('Response:');
            console.log(JSON.stringify(webhookResponse.result || webhookResponse, null, 2));
          }

          process.exit(0);
        } catch (error) {
          await webhookHandler.cleanup();
          console.error('\n❌ WEBHOOK TIMEOUT\n');
          console.error(error.message);
          process.exit(3);
        }
      } else {
        // Task completed synchronously, clean up webhook
        await webhookHandler.cleanup();
      }
    }

    // Check for deprecated assets_required usage in list_creative_formats response
    let deprecationWarnings = [];
    if (toolName === 'list_creative_formats' && result.success && result.data) {
      const formats = result.data.formats || result.data;
      const deprecatedFormats = checkDeprecatedFormats(formats);
      if (deprecatedFormats.length > 0) {
        deprecationWarnings.push({
          type: 'assets_required_deprecated',
          message: `⚠️  DEPRECATION: ${deprecatedFormats.length} format(s) using deprecated 'assets_required' field. Please migrate to use 'assets' instead.`,
          formats: deprecatedFormats,
        });
      }
    }

    // Handle result
    if (result.success) {
      if (jsonOutput) {
        // Raw JSON output - include protocol metadata and warnings
        await writeJsonOutput({
          data: result.data,
          metadata: {
            taskId: result.metadata.taskId,
            protocol: result.metadata.agent.protocol,
            responseTimeMs: result.metadata.responseTimeMs,
            ...(result.conversation &&
              result.conversation.length > 0 && {
                protocolMessage: extractProtocolMessage(result.conversation, result.metadata.agent.protocol),
                contextId: result.metadata.taskId, // Using taskId as context identifier
              }),
          },
          ...(deprecationWarnings.length > 0 && { warnings: deprecationWarnings }),
        });
      } else {
        // Pretty output
        console.log('\n✅ SUCCESS\n');

        // Show deprecation warnings if any
        if (deprecationWarnings.length > 0) {
          for (const warning of deprecationWarnings) {
            console.log(warning.message);
            if (warning.formats && warning.formats.length > 0) {
              const displayFormats = warning.formats.slice(0, 5).join(', ');
              const remaining = warning.formats.length - 5;
              console.log(`   Affected formats: ${displayFormats}${remaining > 0 ? `, (+${remaining} more)` : ''}`);
            }
            console.log('');
          }
        }

        // Show protocol message if available
        if (result.conversation && result.conversation.length > 0) {
          const message = extractProtocolMessage(result.conversation, result.metadata.agent.protocol);
          if (message) {
            console.log('Protocol Message:');
            console.log(message);
            console.log('');
          }
        }

        console.log('Response:');
        console.log(JSON.stringify(result.data, null, 2));
        console.log('');
        console.log(`Protocol: ${result.metadata.agent.protocol.toUpperCase()}`);
        console.log(`Response Time: ${result.metadata.responseTimeMs}ms`);
        console.log(`Task ID: ${result.metadata.taskId}`);
        if (result.conversation && result.conversation.length > 0) {
          console.log(`Context ID: ${result.metadata.taskId}`);
        }
      }
      process.exit(0);
    } else {
      console.error('\n❌ TASK FAILED\n');
      console.error(`Error: ${result.error || 'Unknown error'}`);
      if (result.metadata?.clarificationRounds) {
        console.error(`Clarifications: ${result.metadata.clarificationRounds}`);
      }
      if (debug) {
        if (result.metadata) {
          console.error('\nMetadata:');
          console.error(JSON.stringify(result.metadata, null, 2));
        }
        if (result.debug_logs && result.debug_logs.length > 0) {
          console.error('\nDebug Logs:');
          console.error(JSON.stringify(result.debug_logs, null, 2));
        }
        if (result.conversation && result.conversation.length > 0) {
          console.error('\nConversation:');
          console.error(JSON.stringify(result.conversation, null, 2));
        }
      }
      process.exit(3);
    }
  } catch (error) {
    // Defense-in-depth: the library already strips ASCII control chars from
    // server-supplied strings before storing them on `requirements`, but
    // re-apply at the output call site in case a downstream field is added
    // that bypasses the library's sanitizer.
    const safe = s => (typeof s === 'string' ? s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') : s);

    // NeedsAuthorizationError carries walked discovery metadata. Route it
    // through the CLI's existing auto-OAuth flow when conditions are right,
    // so the user gets a browser prompt instead of a cold error message.
    if (error instanceof NeedsAuthorizationError) {
      // Auto-browser requires:
      //   - stdout + stdin are TTYs (the OAuth flow blocks on stdin/terminal focus)
      //   - no explicit opt-out (ADCP_NO_BROWSER) and not in CI
      //   - a protocol we can drive interactively (MCP only today)
      //   - no conflicting auth source already provided
      //   - not asked for JSON (scripts/dashboards must stay deterministic)
      const canAutoBrowse =
        !jsonOutput &&
        !!process.stdout.isTTY &&
        !!process.stdin.isTTY &&
        !process.env.CI &&
        !process.env.ADCP_NO_BROWSER &&
        process.env.TERM !== 'dumb' &&
        protocol === 'mcp' &&
        !useOAuth &&
        !authToken;

      if (!canAutoBrowse) {
        if (jsonOutput) {
          await writeJsonOutput({
            error: {
              code: error.code,
              subCode: error.subCode,
              message: error.message,
              requirements: error.requirements,
            },
          });
        } else {
          console.error('\n🔐 Agent requires OAuth authorization.');
          console.error(`   Authorization server: ${safe(error.requirements.authorizationServer) ?? '(unknown)'}`);
          if (error.requirements.registrationEndpoint) {
            console.error(`   Dynamic client registration: supported`);
          }
          if (error.requirements.scopesSupported?.length) {
            console.error(`   Scopes: ${error.requirements.scopesSupported.map(safe).join(', ')}`);
          }
          if (agentAlias) {
            console.error(`\n   Run: adcp --save-auth ${agentAlias} ${agentUrl} --oauth`);
          } else {
            console.error(`\n   Save the agent with OAuth: adcp --save-auth <alias> ${agentUrl} --oauth`);
          }
          console.error('');
        }
        process.exit(1);
      }

      // Interactive context: print a short header on stderr (so stdout stays
      // clean for the eventual tool result) then fall through to the
      // auto-OAuth branch below which opens the browser and retries the call.
      console.error('\n🔐 Agent requires OAuth authorization.');
      if (error.requirements.authorizationServer) {
        console.error(`   Authorization server: ${safe(error.requirements.authorizationServer)}`);
      }
      if (error.requirements.scopesSupported?.length) {
        console.error(`   Scopes: ${error.requirements.scopesSupported.map(safe).join(', ')}`);
      }
      // Let execution fall through to the auto-OAuth path below.
    }

    // Check if this is an OAuth-required error for MCP and offer auto-authentication.
    // `NeedsAuthorizationError` is the richer form (already extended from
    // AuthenticationRequiredError); the string-match branches cover older
    // error shapes from the MCP SDK and other 401 paths.
    // `Authentication required` matches the plain `AuthenticationRequiredError`
    // (thrown when the SDK got 401 but couldn't walk OAuth metadata) — that's
    // the exact shape a Basic-fronted gateway produces, so it's critical the
    // Basic-hint path catches it.
    const isUnauthorized =
      error instanceof NeedsAuthorizationError ||
      error.name === 'UnauthorizedError' ||
      error.name === 'AuthenticationRequiredError' ||
      error.message?.toLowerCase().includes('unauthorized') ||
      error.message?.toLowerCase().includes('authentication required') ||
      error.message?.includes('401');

    if (isUnauthorized && protocol === 'mcp' && !useOAuth && !authToken) {
      console.log('\n🔐 Server requires authentication.');
      // Some agents sit behind an API gateway with a BasicAuthentication policy
      // (Apigee, Kong, AWS API GW, nginx auth_basic). OAuth won't succeed
      // against those gateways no matter how the browser flow goes — surface
      // the alternative before opening the browser so a Basic-fronted adopter
      // doesn't bounce through a doomed OAuth handshake first.
      console.log(
        'If your agent is fronted by an HTTP-Basic gateway, retry with: --auth <user:pass> --auth-scheme basic'
      );
      console.log('Starting OAuth authentication...\n');

      // Run OAuth flow automatically
      const { Client: MCPClient } = require('@modelcontextprotocol/sdk/client/index.js');
      const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
      const { UnauthorizedError } = require('@modelcontextprotocol/sdk/client/auth.js');

      const oauthProvider = createCLIOAuthProvider(agentConfig, {
        quiet: jsonOutput,
        allowHttp: args.includes('--allow-http'),
      });
      const mcpClient = new MCPClient(
        { name: 'adcp-cli', version: '1.0.0' },
        { jsonSchemaValidator: sharedLegacyJsonSchemaValidator }
      );
      const createTransport = () =>
        new StreamableHTTPClientTransport(new URL(agentUrl), { authProvider: oauthProvider });

      let transport = createTransport();

      try {
        await mcpClient.connect(transport);
      } catch (connectError) {
        if (connectError instanceof UnauthorizedError || connectError.name === 'UnauthorizedError') {
          console.log('Opening browser for authentication...\n');
          const code = await oauthProvider.waitForCallback();
          console.log('Authorization received!');
          await transport.finishAuth(code);

          // Save tokens if using a saved alias
          if (agentAlias && agentConfig.oauth_tokens) {
            const savedConfig = getAgent(agentAlias);
            savedConfig.oauth_tokens = agentConfig.oauth_tokens;
            savedConfig.oauth_client = agentConfig.oauth_client;
            saveAgent(agentAlias, savedConfig);
            console.log(`OAuth tokens saved to '${agentAlias}'.\n`);
          }

          // Reconnect and execute
          console.log('Reconnecting with OAuth tokens...');
          transport = createTransport();
          await mcpClient.connect(transport);
          console.log('Connected!\n');

          // Execute the tool if specified
          if (toolName) {
            const startTime = Date.now();
            const toolResult = await mcpClient.callTool({ name: toolName, arguments: payload });
            const responseTime = Date.now() - startTime;

            await oauthProvider.cleanup();
            await mcpClient.close();

            let resultData = toolResult;
            if (toolResult.content && Array.isArray(toolResult.content)) {
              const textContent = toolResult.content.find(c => c.type === 'text');
              if (textContent && textContent.text) {
                try {
                  resultData = JSON.parse(textContent.text);
                } catch {
                  resultData = textContent.text;
                }
              }
            }

            if (jsonOutput) {
              await writeJsonOutput({
                data: resultData,
                metadata: { protocol: 'mcp', responseTimeMs: responseTime, oauth: true },
              });
            } else {
              console.log('\n✅ SUCCESS\n');
              console.log('Response:');
              console.log(JSON.stringify(resultData, null, 2));
              console.log('');
              console.log(`Protocol: MCP (OAuth)`);
              console.log(`Response Time: ${responseTime}ms`);
            }
            process.exit(0);
          } else {
            // List tools
            const toolsResult = await mcpClient.listTools();
            await oauthProvider.cleanup();
            await mcpClient.close();

            if (jsonOutput) {
              await writeJsonOutput({ tools: toolsResult.tools, protocol: 'mcp', oauth: true });
            } else {
              console.log(`\n📋 Agent Information (OAuth)\n`);
              console.log(`Protocol: MCP`);
              console.log(`URL: ${agentUrl}`);
              console.log(`\nAvailable Tools (${toolsResult.tools.length}):\n`);
              toolsResult.tools.forEach((tool, i) => {
                console.log(`${i + 1}. ${tool.name}`);
                if (tool.description) console.log(`   ${tool.description}`);
                console.log('');
              });
            }
            process.exit(0);
          }
        } else {
          await oauthProvider.cleanup();
          throw connectError;
        }
      }
    }

    console.error('\n❌ ERROR\n');
    console.error(error.message);
    if (debug) {
      console.error('\nStack trace:');
      console.error(error.stack);
    }
    process.exit(1);
  }
}

// Clean up cached MCP connections before exit to avoid hanging
process.on('beforeExit', async () => {
  try {
    const { closeMCPConnections } = require('../dist/lib/protocols/mcp.js');
    await closeMCPConnections();
  } catch {
    /* ignore */
  }
});

main().catch(error => {
  console.error('FATAL ERROR:', error.message);
  process.exit(1);
});
