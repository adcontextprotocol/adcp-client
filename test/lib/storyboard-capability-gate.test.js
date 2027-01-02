/**
 * Tests for the requires_capability storyboard-level skip gate (adcp-client#933).
 *
 * Uses _profile injection so the tests run without the schema cache — the gate
 * fires before any phase or network call, so we only need the raw_capabilities
 * value the profile carries.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  runStoryboard,
  resolveCapabilityPath,
  evaluateCapabilityPredicate,
} = require('../../dist/lib/testing/storyboard/index.js');
const { DETAILED_SKIP_TO_CANONICAL } = require('../../dist/lib/testing/storyboard/types.js');

// Storyboard that requires adcp.idempotency.supported === true — the shape that
// the universal idempotency storyboard will carry once wired (#933).
const idempotencyGatedStoryboard = {
  id: 'idempotency_replay_gate_test',
  version: '1.0.0',
  title: 'Idempotency replay (capability-gated)',
  category: 'test',
  summary: 'Skipped when agent declares idempotency unsupported.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: { path: 'adcp.idempotency.supported', equals: true },
  phases: [
    {
      id: 'replay',
      title: 'Replay phase',
      steps: [
        {
          id: 'replay_step',
          title: 'Submit duplicate mutating request',
          task: 'create_media_buy',
          sample_request: { brand_id: 'brand_test', packages: [] },
        },
      ],
    },
  ],
};

// Profile that declares idempotency unsupported — equivalent to createAdcpServer
// running with idempotency: 'disabled' (PR #931).
const disabledProfile = {
  name: 'Test Agent (idempotency disabled)',
  tools: ['get_adcp_capabilities', 'create_media_buy'],
  raw_capabilities: { adcp: { idempotency: { supported: false } } },
};

const inlineCreativeGatedStoryboard = {
  id: 'inline_creatives_optional_feature_gate_test',
  version: '1.0.0',
  title: 'Inline creative management (optional feature gated)',
  category: 'test',
  summary: 'Skipped when media-buy inline creative management is not advertised.',
  narrative: '',
  agent: { interaction_model: 'media_buy_seller', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: { path: 'media_buy.features.inline_creative_management', equals: true },
  phases: [
    {
      id: 'inline_creatives',
      title: 'Inline creative phase',
      steps: [
        {
          id: 'create_inline_buy',
          title: 'Create media buy with inline creative',
          task: 'create_media_buy',
          sample_request: { brand_id: 'brand_test', packages: [] },
        },
      ],
    },
  ],
};

const proposalLifecycleGatedStoryboard = {
  id: 'proposal_lifecycle_optional_feature_gate_test',
  version: '1.0.0',
  title: 'Proposal lifecycle (optional feature gated)',
  category: 'test',
  summary: 'Skipped when media-buy proposal lifecycle support is not advertised.',
  narrative: '',
  agent: { interaction_model: 'media_buy_seller', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: { path: 'media_buy.supports_proposals', equals: true },
  phases: [
    {
      id: 'proposal_lifecycle',
      title: 'Proposal lifecycle phase',
      steps: [
        {
          id: 'proposal_finalize',
          title: 'Finalize a proposal',
          task: 'proposal_finalize',
          sample_request: { proposal_id: 'proposal_test' },
        },
      ],
    },
  ],
};

const creativeApprovalModeGatedStoryboard = {
  id: 'creative_approval_mode_equals_gate_test',
  version: '1.0.0',
  title: 'Creative approval auto-approve mode (equals-gated)',
  category: 'test',
  summary: 'Runs only when media_buy.creative_approval_mode is auto_approve.',
  narrative: '',
  agent: { interaction_model: 'media_buy_seller', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: { path: 'media_buy.creative_approval_mode', equals: 'auto_approve' },
  phases: [
    {
      id: 'creative_approval',
      title: 'Creative approval phase',
      steps: [
        {
          id: 'discover_products',
          title: 'Discover products',
          task: 'get_products',
          sample_request: { brief: 'coffee' },
          validations: [],
        },
      ],
    },
  ],
};

describe('requires_capability storyboard skip gate (#933)', () => {
  test('emits capability_unsupported skip when agent declares supported: false', async () => {
    // _profile bypasses discoverAgentProfile; no network calls made because
    // the capability gate fires before any phase or tool call.
    const result = await runStoryboard('http://fake-local-99999', idempotencyGatedStoryboard, {
      _profile: disabledProfile,
    });

    // Overall counts
    assert.equal(result.overall_passed, true, 'capability skip is not a failure');
    assert.equal(result.skipped_count, 1, 'exactly one synthetic skip step');
    assert.equal(result.passed_count, 0);
    assert.equal(result.failed_count, 0);

    // Synthetic phase
    assert.equal(result.phases.length, 1);
    const phase = result.phases[0];
    assert.equal(phase.phase_id, 'capability_unsupported');
    assert.equal(phase.passed, true);

    // Synthetic step shape (the spec-required runner-output contract fields)
    const step = phase.steps[0];
    assert.equal(step.step_id, 'capability_unsupported');
    assert.equal(step.skipped, true, 'step.skipped must be true');
    assert.equal(step.skip_reason, 'capability_unsupported', 'detailed skip reason');

    // Structured skip block: canonical spec reason + human-readable detail
    assert.ok(step.skip, 'step.skip block present');
    assert.equal(step.skip.reason, 'not_applicable', 'canonical spec reason');
    assert.ok(
      step.skip.detail.includes('adcp.idempotency.supported'),
      `detail must mention the capability path: ${step.skip.detail}`
    );
    assert.ok(step.skip.detail.includes('false'), `detail must mention the declared value: ${step.skip.detail}`);

    // JUnit-compatible: extraction must not be undefined (runner-output contract)
    assert.ok(step.extraction, 'extraction record present');
    assert.equal(step.extraction.path, 'none');
  });

  test('equals gate skips when the capability path is absent', async () => {
    const result = await runStoryboard('http://fake-local-99988', creativeApprovalModeGatedStoryboard, {
      _profile: {
        name: 'Test Agent (no creative approval mode declared)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: { media_buy: {} },
      },
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    assert.equal(result.passed_count, 0);
    assert.equal(result.failed_count, 0);

    const step = result.phases[0].steps[0];
    assert.equal(step.step_id, 'capability_unsupported');
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('media_buy.creative_approval_mode'));
    assert.ok(step.skip.detail.includes('auto_approve'));
    assert.ok(step.skip.detail.includes('did not declare'));
  });

  test('equals gate runs when the declared value exactly matches', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', creativeApprovalModeGatedStoryboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_adcp_capabilities', 'get_products'],
      _profile: {
        name: 'Test Agent (auto-approve creative approval)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: { media_buy: { creative_approval_mode: 'auto_approve' } },
      },
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 0);
    assert.equal(result.passed_count, 1);
    assert.equal(result.failed_count, 0);
    assert.equal(result.phases[0].phase_id, 'creative_approval');
    assert.equal(result.phases[0].steps[0].skipped, undefined);
    assert.equal(result.phases[0].steps[0].passed, true);
    assert.deepEqual(
      calls.map(c => c.name),
      ['get_products']
    );
  });

  test('equals gate skips when the declared value mismatches', async () => {
    const result = await runStoryboard('http://fake-local-99987', creativeApprovalModeGatedStoryboard, {
      _profile: {
        name: 'Test Agent (human-review creative approval)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: { media_buy: { creative_approval_mode: 'require_human' } },
      },
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.ok(step.skip.detail.includes('media_buy.creative_approval_mode'));
    assert.ok(step.skip.detail.includes('auto_approve'));
    assert.ok(step.skip.detail.includes('require_human'));
  });

  test('equals gate skips when raw capabilities are unavailable', async () => {
    const result = await runStoryboard('http://fake-local-99986', creativeApprovalModeGatedStoryboard, {
      _profile: {
        name: 'Test Agent (no raw capabilities available)',
        tools: ['get_products'],
      },
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('media_buy.creative_approval_mode'));
    assert.ok(step.skip.detail.includes('did not declare'));
  });

  test('equals gate skips with caller-owned client and agentTools but no profile', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', creativeApprovalModeGatedStoryboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_products'],
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('media_buy.creative_approval_mode'));
    assert.ok(step.skip.detail.includes('did not declare'));
    assert.deepEqual(calls, [], 'top-level gate should skip before dispatching');
  });

  test('resolveCapabilityPath: dotted path traversal (real exported helper)', () => {
    // Tests the actual function the gate uses — not an inline copy. If
    // the runtime behavior ever drifts (null prototypes, Symbol keys,
    // prototype-chain access), this test catches it.
    const raw = { adcp: { idempotency: { supported: false, nested: { deep: 42 } } } };
    assert.equal(resolveCapabilityPath(raw, 'adcp.idempotency.supported'), false);
    assert.equal(resolveCapabilityPath(raw, 'adcp.idempotency.nested.deep'), 42);
    assert.equal(resolveCapabilityPath(raw, 'adcp.idempotency.replay_ttl_seconds'), undefined);
    assert.equal(resolveCapabilityPath(raw, 'nonexistent.path'), undefined);
    assert.equal(resolveCapabilityPath(null, 'any.path'), undefined);
    assert.equal(resolveCapabilityPath(undefined, 'any.path'), undefined);
    assert.equal(resolveCapabilityPath({}, 'adcp.idempotency.supported'), undefined);
    // Non-object intermediate returns undefined rather than crashing —
    // ensures the gate doesn't throw on agents that misdeclare nested
    // capability fields as scalars.
    assert.equal(resolveCapabilityPath({ adcp: 'not an object' }, 'adcp.idempotency.supported'), undefined);
    assert.equal(resolveCapabilityPath({ adcp: 42 }, 'adcp.idempotency.supported'), undefined);
  });

  test('resolveCapabilityPath: prototype-chain keys are NOT walkable', () => {
    // Defensive: a malicious or malformed capabilities response shouldn't
    // be able to expose Object.prototype values via dotted-path lookup.
    // Values inherited from Object.prototype must not be reachable as if
    // they were declared on the agent.
    const obj = {};
    assert.equal(resolveCapabilityPath(obj, 'toString'), undefined);
    assert.equal(resolveCapabilityPath(obj, 'constructor'), undefined);
  });

  test('inline creative equals gate skips when omitted', async () => {
    const result = await runStoryboard('http://fake-local-99994', inlineCreativeGatedStoryboard, {
      _profile: {
        name: 'Test Agent (no inline creative feature declared)',
        tools: ['get_adcp_capabilities', 'create_media_buy'],
        raw_capabilities: { media_buy: { features: {} } },
      },
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('media_buy.features.inline_creative_management'));
    assert.ok(step.skip.detail.includes('did not declare'));
  });

  test('inline creative equals gate skips when raw capabilities are unavailable', async () => {
    const result = await runStoryboard('http://fake-local-99993', inlineCreativeGatedStoryboard, {
      _profile: {
        name: 'Test Agent (no raw capabilities available)',
        tools: ['create_media_buy'],
      },
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('media_buy.features.inline_creative_management'));
    assert.ok(step.skip.detail.includes('did not declare'));
  });

  test('proposal lifecycle equals gate skips when omitted', async () => {
    const result = await runStoryboard('http://fake-local-99990', proposalLifecycleGatedStoryboard, {
      _profile: {
        name: 'Test Agent (no proposal support declared)',
        tools: ['get_adcp_capabilities', 'proposal_finalize'],
        raw_capabilities: { media_buy: {} },
      },
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('media_buy.supports_proposals'));
    assert.ok(step.skip.detail.includes('false'));
  });

  test('proposal lifecycle equals gate skips when raw capabilities are unavailable', async () => {
    const result = await runStoryboard('http://fake-local-99989', proposalLifecycleGatedStoryboard, {
      _profile: {
        name: 'Test Agent (proposal capability unavailable)',
        tools: ['proposal_finalize'],
      },
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('media_buy.supports_proposals'));
    assert.ok(step.skip.detail.includes('did not declare'));
  });

  test('DETAILED_SKIP_TO_CANONICAL maps capability_unsupported to not_applicable', () => {
    assert.equal(
      DETAILED_SKIP_TO_CANONICAL['capability_unsupported'],
      'not_applicable',
      'canonical spec reason for capability_unsupported'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `present:` matcher (adcp-client#1811) — presence-only capability gates for
// spec capabilities whose contract is "presence of this object indicates
// support" (e.g. `media_buy.conversion_tracking`).
// ─────────────────────────────────────────────────────────────────────────────

const conversionTrackingGatedStoryboard = {
  id: 'conversion_tracking_present_gate_test',
  version: '1.0.0',
  title: 'Conversion tracking (presence-gated)',
  category: 'test',
  summary: 'Runs only when the seller advertises media_buy.conversion_tracking.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: { path: 'media_buy.conversion_tracking', present: true },
  phases: [
    {
      id: 'attribution',
      title: 'Attribution phase',
      steps: [
        {
          id: 'log_event_step',
          title: 'Log conversion event',
          task: 'log_event',
          sample_request: {},
        },
      ],
    },
  ],
};

const presentAbsentGatedStoryboard = {
  ...conversionTrackingGatedStoryboard,
  id: 'conversion_tracking_absent_gate_test',
  requires_capability: { path: 'media_buy.conversion_tracking', present: false },
};

// `signals.discovery_modes` is a presence-gated field that ALSO carries a
// schema default (`["brief"]`). It is the one capability where the #2278
// default-materialization could collide with `present:` semantics, so it gets
// dedicated coverage below.
const discoveryModesPresentGatedStoryboard = {
  id: 'signals_discovery_present_gate_test',
  version: '1.0.0',
  title: 'Signal discovery (presence-gated, schema-defaulted field)',
  category: 'test',
  summary: 'Runs only when the seller advertises signals.discovery_modes.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: { path: 'signals.discovery_modes', present: true },
  phases: [
    {
      id: 'discovery',
      title: 'Discovery phase',
      steps: [
        {
          id: 'get_signals_step',
          title: 'Discover signals',
          task: 'get_signals',
          sample_request: {},
        },
      ],
    },
  ],
};

describe('requires_capability `present:` matcher (#1811)', () => {
  test('present: true — skips when agent does not declare the capability at all', async () => {
    const profile = {
      name: 'Test Agent (no conversion tracking declared)',
      tools: ['get_adcp_capabilities', 'log_event'],
      raw_capabilities: { media_buy: {} },
    };
    const result = await runStoryboard('http://fake-local-99998', conversionTrackingGatedStoryboard, {
      _profile: profile,
    });
    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(
      step.skip.detail.includes('media_buy.conversion_tracking'),
      `detail must mention the capability path: ${step.skip.detail}`
    );
    assert.ok(
      step.skip.detail.includes('must be present'),
      `detail must explain presence requirement: ${step.skip.detail}`
    );
  });

  test('present: true — skips when agent declares the field as null', async () => {
    // null is the explicit "not supported" wire signal for object-typed
    // capabilities; presence-only matcher treats it the same as absent.
    const profile = {
      name: 'Test Agent (conversion tracking explicitly null)',
      tools: ['get_adcp_capabilities', 'log_event'],
      raw_capabilities: { media_buy: { conversion_tracking: null } },
    };
    const result = await runStoryboard('http://fake-local-99997', conversionTrackingGatedStoryboard, {
      _profile: profile,
    });
    assert.equal(result.skipped_count, 1);
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
  });

  test('present: true — empty object counts as present (storyboard runs, gate does not skip)', () => {
    // Spec: "Presence of this object indicates support." An empty {} IS
    // presence. We use the predicate helper directly because asserting "the
    // gate didn't skip" without a real wire path requires running phases.
    assert.equal(
      evaluateCapabilityPredicate({ path: 'media_buy.conversion_tracking', present: true }, {}),
      null,
      'empty object satisfies `present: true`'
    );
    assert.equal(
      evaluateCapabilityPredicate(
        { path: 'media_buy.conversion_tracking', present: true },
        { multi_source_event_dedup: true }
      ),
      null,
      'populated object satisfies `present: true`'
    );
  });

  test('present: false — skips when agent declares the capability', async () => {
    const profile = {
      name: 'Test Agent (does declare conversion tracking)',
      tools: ['get_adcp_capabilities', 'log_event'],
      raw_capabilities: { media_buy: { conversion_tracking: {} } },
    };
    const result = await runStoryboard('http://fake-local-99996', presentAbsentGatedStoryboard, {
      _profile: profile,
    });
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.ok(
      step.skip.detail.includes('must be absent'),
      `detail must explain absence requirement: ${step.skip.detail}`
    );
  });

  test('present: true — schema defaults are NOT materialized; absent defaulted field still skips (#2278)', async () => {
    // signals.discovery_modes has schema default ["brief"]. The #2278 default
    // materialization must NOT apply to `present:` — absence is the gate's
    // signal. A seller that declares a `signals` block but omits
    // discovery_modes must still skip, not run. (Without the present-matcher
    // exclusion, the default would materialize and flip this gate skip→run.)
    const profile = {
      name: 'Test Agent (signals declared, discovery_modes omitted)',
      tools: ['get_adcp_capabilities', 'get_signals'],
      raw_capabilities: { signals: { data_providers: ['example.com'] } },
    };
    const result = await runStoryboard('http://fake-local-99995', discoveryModesPresentGatedStoryboard, {
      _profile: profile,
    });
    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.ok(
      step.skip.detail.includes('signals.discovery_modes'),
      `detail must mention the capability path: ${step.skip.detail}`
    );
    assert.ok(
      step.skip.detail.includes('must be present'),
      `detail must explain presence requirement: ${step.skip.detail}`
    );
  });

  test('evaluateCapabilityPredicate: pins matcher semantics', () => {
    const presentTrue = { path: 'x.y', present: true };
    const presentFalse = { path: 'x.y', present: false };
    const equalsTrue = { path: 'x.y', equals: true };

    // present: true
    assert.equal(evaluateCapabilityPredicate(presentTrue, undefined)?.includes('must be present'), true);
    assert.equal(evaluateCapabilityPredicate(presentTrue, null)?.includes('must be present'), true);
    assert.equal(evaluateCapabilityPredicate(presentTrue, false), null, 'false is present (declared scalar)');
    assert.equal(evaluateCapabilityPredicate(presentTrue, 0), null, '0 is present');
    assert.equal(evaluateCapabilityPredicate(presentTrue, ''), null, "'' is present");
    assert.equal(evaluateCapabilityPredicate(presentTrue, {}), null, '{} is present');

    // present: false
    assert.equal(evaluateCapabilityPredicate(presentFalse, undefined), null);
    assert.equal(evaluateCapabilityPredicate(presentFalse, null), null);
    assert.equal(evaluateCapabilityPredicate(presentFalse, {})?.includes('must be absent'), true);

    // equals
    assert.equal(
      evaluateCapabilityPredicate(equalsTrue, undefined)?.includes('did not declare'),
      true,
      'absent equals gate skips as unsupported'
    );
    assert.equal(evaluateCapabilityPredicate(equalsTrue, true), null);
    assert.equal(
      evaluateCapabilityPredicate(equalsTrue, false)?.includes('not satisfied'),
      true,
      'declared mismatch skips with `not satisfied` detail'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `contains:` matcher (adcp-client#1817) — array-membership capability gates
// for capabilities whose declaration shape is an array of allowed values
// (e.g. `media_buy.conversion_tracking.supported_targets`).
// ─────────────────────────────────────────────────────────────────────────────

const supportedTargetsGatedStoryboard = {
  id: 'performance_buy_flow_roas_gate_test',
  version: '1.0.0',
  title: 'ROAS flow (array-membership-gated)',
  category: 'test',
  summary: 'Runs only when seller advertises per_ad_spend in supported_targets.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: {
    path: 'media_buy.conversion_tracking.supported_targets',
    contains: 'per_ad_spend',
  },
  phases: [
    {
      id: 'roas',
      title: 'ROAS phase',
      steps: [
        {
          id: 'log_event_step',
          title: 'Log conversion event',
          task: 'log_event',
          sample_request: {},
        },
      ],
    },
  ],
};

const propagationSurfacesGatedStoryboard = {
  id: 'dependency_impairment_snapshot_gate_test',
  version: '1.0.0',
  title: 'Dependency impairment snapshot surface (array-membership-gated)',
  category: 'test',
  summary: 'Runs only when seller surfaces dependency impairments on snapshots.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  requires_capability: {
    path: 'media_buy.propagation_surfaces',
    contains: 'snapshot',
  },
  phases: [
    {
      id: 'snapshot_impairment',
      title: 'Snapshot impairment phase',
      steps: [
        {
          id: 'get_products_step',
          title: 'Discover products after snapshot gate',
          task: 'get_products',
          sample_request: { brief: 'snapshot impairment gated flow' },
          validations: [],
        },
      ],
    },
  ],
};

describe('requires_capability `contains:` matcher (#1817)', () => {
  test('contains: skips when array is missing the required value', async () => {
    const profile = {
      name: 'Test Agent (cost_per only, no per_ad_spend)',
      tools: ['get_adcp_capabilities', 'log_event'],
      raw_capabilities: {
        media_buy: { conversion_tracking: { supported_targets: ['cost_per'] } },
      },
    };
    const result = await runStoryboard('http://fake-local-99995', supportedTargetsGatedStoryboard, {
      _profile: profile,
    });
    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'capability_unsupported');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(
      step.skip.detail.includes('media_buy.conversion_tracking.supported_targets'),
      `detail must mention capability path: ${step.skip.detail}`
    );
    assert.ok(
      step.skip.detail.includes('must contain') && step.skip.detail.includes('per_ad_spend'),
      `detail must explain membership requirement: ${step.skip.detail}`
    );
  });

  test('contains: skips when path resolves to undefined (capability not declared)', async () => {
    const profile = {
      name: 'Test Agent (no supported_targets declared)',
      tools: ['get_adcp_capabilities', 'log_event'],
      raw_capabilities: { media_buy: { conversion_tracking: {} } },
    };
    const result = await runStoryboard('http://fake-local-99994', supportedTargetsGatedStoryboard, {
      _profile: profile,
    });
    assert.equal(result.skipped_count, 1);
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
  });

  test('contains: materializes get_adcp_capabilities schema default when parent capability is present (#2278)', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', propagationSurfacesGatedStoryboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_adcp_capabilities', 'get_products'],
      _profile: {
        name: 'Test Agent (implicit snapshot propagation surface)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: {
          media_buy: { buying_modes: ['brief'] },
        },
      },
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 0);
    assert.equal(result.passed_count, 1);
    assert.equal(result.failed_count, 0);
    assert.equal(result.phases[0].phase_id, 'snapshot_impairment');
    assert.equal(result.phases[0].steps[0].skipped, undefined);
    assert.equal(result.phases[0].steps[0].passed, true);
    assert.deepEqual(
      calls.map(c => c.name),
      ['get_products']
    );
  });

  test('contains: does not apply nested schema defaults when the parent capability is absent (#2278)', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', propagationSurfacesGatedStoryboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_adcp_capabilities', 'get_products'],
      _profile: {
        name: 'Test Agent (no media-buy capability block)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: {
          supported_protocols: ['media_buy'],
        },
      },
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    assert.equal(result.passed_count, 0);
    assert.equal(result.failed_count, 0);
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
    assert.deepEqual(calls, [], 'top-level gate should skip before dispatching');
  });

  test('contains: explicit propagation_surfaces declaration overrides the schema default (#2278)', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', propagationSurfacesGatedStoryboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_adcp_capabilities', 'get_products'],
      _profile: {
        name: 'Test Agent (webhook-only propagation surface)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: {
          media_buy: { propagation_surfaces: ['webhook'] },
        },
      },
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.skipped_count, 1);
    assert.equal(result.failed_count, 0);
    assert.equal(result.phases[0].steps[0].skip_reason, 'capability_unsupported');
    assert.ok(result.phases[0].steps[0].skip.detail.includes('media_buy.propagation_surfaces'));
    assert.ok(result.phases[0].steps[0].skip.detail.includes('snapshot'));
    assert.ok(result.phases[0].steps[0].skip.detail.includes('webhook'));
    assert.deepEqual(calls, [], 'top-level gate should skip before dispatching');
  });

  test('evaluateCapabilityPredicate: pins contains semantics', () => {
    const containsString = { path: 'x.y', contains: 'per_ad_spend' };
    const containsNumber = { path: 'x.y', contains: 42 };
    const containsBool = { path: 'x.y', contains: true };

    // Happy path: array includes the value
    assert.equal(
      evaluateCapabilityPredicate(containsString, ['cost_per', 'per_ad_spend']),
      null,
      'array containing value satisfies the predicate'
    );
    assert.equal(evaluateCapabilityPredicate(containsString, ['per_ad_spend']), null);
    assert.equal(evaluateCapabilityPredicate(containsNumber, [1, 42, 100]), null);
    assert.equal(evaluateCapabilityPredicate(containsBool, [false, true]), null);

    // Empty array fails
    assert.ok(evaluateCapabilityPredicate(containsString, [])?.includes('must contain'));

    // Array missing the value fails
    assert.ok(evaluateCapabilityPredicate(containsString, ['cost_per'])?.includes('must contain'));

    // Non-array values fail
    assert.ok(evaluateCapabilityPredicate(containsString, 'per_ad_spend')?.includes('must contain'));
    assert.ok(evaluateCapabilityPredicate(containsString, { 0: 'per_ad_spend' })?.includes('must contain'));
    assert.ok(evaluateCapabilityPredicate(containsString, null)?.includes('must contain'));

    // Absent path fails — load-bearing absence, like `present: true`
    const detailUndefined = evaluateCapabilityPredicate(containsString, undefined);
    assert.ok(detailUndefined?.includes('must contain'));
    assert.ok(
      detailUndefined?.includes('no value'),
      `detail must distinguish undefined from typed mismatch: ${detailUndefined}`
    );

    // Strict equality — no type coercion across number/string
    assert.ok(evaluateCapabilityPredicate(containsNumber, ['42'])?.includes('must contain'));
    assert.ok(evaluateCapabilityPredicate(containsString, [42])?.includes('must contain'));
  });

  test('contains: structurally matches object-valued capability entries', async () => {
    const governanceTask = {
      task: 'activate_signal',
      modes: ['signed_context'],
    };
    const storyboard = {
      ...supportedTargetsGatedStoryboard,
      requires_capability: {
        path: 'adcp.governance_enforcement.tasks',
        contains: governanceTask,
      },
    };
    const profile = {
      name: 'Test Agent (signed signal governance)',
      tools: ['get_adcp_capabilities', 'log_event'],
      raw_capabilities: {
        adcp: {
          governance_enforcement: {
            tasks: [{ modes: ['signed_context'], task: 'activate_signal' }],
          },
        },
      },
    };

    const { client } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', storyboard, {
      protocol: 'mcp',
      agentTools: profile.tools,
      _profile: profile,
      _client: client,
    });

    assert.equal(result.skipped_count, 0, 'matching object gate must not be skipped');
    assert.equal(
      evaluateCapabilityPredicate(
        storyboard.requires_capability,
        profile.raw_capabilities.adcp.governance_enforcement.tasks
      ),
      null,
      'object key order must not affect membership'
    );
    assert.equal(
      evaluateCapabilityPredicate(storyboard.requires_capability, [
        { task: 'activate_signal', modes: ['signed_context', 'online_execution_check'] },
      ]),
      null,
      'a seller combines all supported modes for one task, so requested modes match as a subset'
    );
    assert.ok(
      evaluateCapabilityPredicate(storyboard.requires_capability, [
        { task: 'activate_signal', modes: ['unsigned_context'] },
      ])?.includes('must contain'),
      'nested array values remain significant'
    );
    assert.ok(
      evaluateCapabilityPredicate(
        { path: 'adcp.governance_enforcement.tasks', contains: { ...governanceTask, min_version: '3.2' } },
        [{ task: 'activate_signal', modes: ['signed_context'] }]
      )?.includes('must contain'),
      'unknown predicate keys must not be silently ignored'
    );
    assert.ok(
      evaluateCapabilityPredicate(
        { path: 'adcp.governance_enforcement.tasks', contains: { task: 'activate_signal', modes: [] } },
        [{ task: 'activate_signal', modes: ['signed_context'] }]
      )?.includes('must contain'),
      'an empty modes predicate must not match every declaration'
    );
  });
});

describe('requires_capability `not_contains:` matcher', () => {
  test('evaluateCapabilityPredicate: pins negative membership semantics', () => {
    const notContainsString = { path: 'account.supported_billing', not_contains: 'advertiser' };
    const notContainsNumber = { path: 'x.y', not_contains: 42 };

    assert.equal(evaluateCapabilityPredicate(notContainsString, ['operator', 'agent']), null);
    assert.equal(evaluateCapabilityPredicate(notContainsString, []), null);
    assert.ok(evaluateCapabilityPredicate(notContainsString, ['operator', 'advertiser'])?.includes('must not contain'));

    assert.ok(evaluateCapabilityPredicate(notContainsString, undefined)?.includes('no value'));
    assert.ok(evaluateCapabilityPredicate(notContainsString, 'operator')?.includes('must not contain'));
    assert.ok(evaluateCapabilityPredicate(notContainsString, null)?.includes('must not contain'));

    assert.equal(evaluateCapabilityPredicate(notContainsNumber, ['42']), null, 'membership is strict');
    assert.ok(evaluateCapabilityPredicate(notContainsNumber, [42])?.includes('must not contain'));

    const notContainsObject = {
      path: 'adcp.governance_enforcement.tasks',
      not_contains: { task: 'activate_signal', modes: ['signed_context'] },
    };
    assert.ok(
      evaluateCapabilityPredicate(notContainsObject, [
        { modes: ['signed_context'], task: 'activate_signal' },
      ])?.includes('must not contain')
    );
    assert.ok(
      evaluateCapabilityPredicate(notContainsObject, [
        { task: 'activate_signal', modes: ['signed_context', 'online_execution_check'] },
      ])?.includes('must not contain'),
      'negative governance membership also recognizes a subset of declared modes'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase-level `requires_capability` gates (adcp-client#2224) — same matcher
// dialect as storyboard-level gates, but scoped to one phase.
// ─────────────────────────────────────────────────────────────────────────────

const deterministicSessionPhaseGatedStoryboard = {
  id: 'phase_capability_gate_deterministic_session_test',
  version: '1.0.0',
  title: 'Deterministic testing with SI-gated phase',
  category: 'test',
  summary: 'Skips deterministic_session for non-SI sellers.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  phases: [
    {
      id: 'deterministic_session',
      title: 'Deterministic SI session',
      requires_capability: {
        path: 'supported_protocols',
        contains: 'sponsored_intelligence',
      },
      steps: [
        {
          id: 'si_initiate_session',
          title: 'Start deterministic SI session',
          task: 'si_initiate_session',
          sample_request: {},
        },
      ],
    },
  ],
};

const creativeApprovalPhaseGatedStoryboard = {
  id: 'phase_capability_gate_creative_approval_test',
  version: '1.0.0',
  title: 'Creative approval with equals-gated phase',
  category: 'test',
  summary: 'Skips creative approval phase when the mode is absent.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  phases: [
    {
      id: 'creative_approval',
      title: 'Creative approval phase',
      requires_capability: {
        path: 'media_buy.creative_approval_mode',
        equals: 'auto_approve',
      },
      steps: [
        {
          id: 'approval_step',
          title: 'Exercise auto-approve flow',
          task: 'get_products',
          sample_request: { brief: 'auto-approve gated phase' },
          validations: [],
        },
      ],
    },
    {
      id: 'ungated_discovery',
      title: 'Ungated discovery',
      steps: [
        {
          id: 'get_products',
          title: 'Discover products',
          task: 'get_products',
          sample_request: { brief: 'ungated discovery phase' },
          validations: [],
        },
      ],
    },
  ],
};

const unsupportedBillingPhaseGatedStoryboard = {
  id: 'phase_capability_gate_unsupported_billing_test',
  version: '1.0.0',
  title: 'Unsupported billing rejection',
  category: 'test',
  summary: 'Runs only when advertiser billing is not advertised.',
  narrative: '',
  agent: { interaction_model: 'sync', capabilities: [] },
  caller: { role: 'buyer_agent' },
  phases: [
    {
      id: 'unsupported_advertiser_billing',
      title: 'Reject unsupported advertiser billing',
      requires_capability: {
        path: 'account.supported_billing',
        not_contains: 'advertiser',
      },
      steps: [
        {
          id: 'sync_accounts_unsupported_billing',
          title: 'Submit unsupported billing',
          task: 'sync_accounts',
          sample_request: {},
          validations: [],
        },
      ],
    },
  ],
};

function makeCapabilityGateClient(responder = () => ({ success: true, data: {} })) {
  const calls = [];
  const client = {
    async executeTask(name, params) {
      calls.push({ name, params });
      return responder({ name, params });
    },
  };
  return { client, calls };
}

describe('mixed capability and tool gates (#4127)', () => {
  async function run({ gate, fail = false, tools = ['get_products'] } = {}) {
    const { client } = makeCapabilityGateClient(() => ({ success: false, error: 'read failed' }));
    const storyboard = {
      id: 'product_coverage_filters_test',
      title: 'Product coverage filters',
      required_tools: ['get_products', 'list_products'],
      phases: [
        {
          id: 'legacy',
          title: 'Wholesale coverage',
          requires_capability: { path: 'media_buy.buying_modes', contains: 'wholesale' },
          steps: [{ id: 'legacy_read', title: 'Read products', task: 'get_products' }],
        },
        {
          id: 'compact',
          title: 'Compact coverage',
          depends_on: [],
          steps: [
            { id: 'compact_read', title: 'List products', task: 'list_products', ...(gate && { requires_tool: gate }) },
            ...(fail ? [{ id: 'read', title: 'Read products', task: 'get_products', sample_request: {} }] : []),
          ],
        },
      ],
    };
    return runStoryboard('https://example.invalid/mcp', storyboard, {
      protocol: 'mcp',
      agentTools: tools,
      _profile: { name: 'Retail seller', tools, raw_capabilities: { media_buy: { buying_modes: [] } } },
      _client: client,
    });
  }

  test('two inapplicable phases do not fail or count as executed passes', async () => {
    const result = await run({ gate: 'list_products' });
    assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
    assert.equal(result.phases[1].steps[0].skip_reason, 'missing_tool');
    assert.equal(result.skipped_count, 2);
    assert.equal(result.passed_count, 0);
    assert.equal(result.failed_count, 0);
    assert.equal(result.overall_passed, true);
    assert.equal(result.verdict_reason, undefined);
  });

  test('a real failure still fails the storyboard', async () => {
    const result = await run({ gate: 'list_products', fail: true });
    assert.equal(result.failed_count, 1);
    assert.equal(result.overall_passed, false);
  });

  for (const gate of [undefined, 'get_products']) {
    test(`a missing task with ${gate ? 'a satisfied gate' : 'no gate'} is not an applicability skip`, async () => {
      const result = await run({ gate });
      assert.equal(result.phases[1].steps[0].skip_reason, 'missing_tool');
      assert.equal(result.overall_passed, false);
      assert.equal(result.verdict_reason, 'no_executed_steps');
    });
  }

  test('a storyboard-level required_tools gap stays visible', async () => {
    const result = await run({ gate: 'list_products', tools: ['get_adcp_capabilities'] });
    assert.equal(result.phases[0].phase_id, 'missing_tool');
    assert.equal(result.phases[0].steps[0].skip_reason, 'missing_tool');
    assert.equal(result.passed_count, 0);
  });
});

describe('phase-level requires_capability gate (#2224)', () => {
  test('not_contains runs a phase when the advertised array omits the value', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', unsupportedBillingPhaseGatedStoryboard, {
      protocol: 'mcp',
      agentTools: ['get_adcp_capabilities', 'sync_accounts'],
      _profile: {
        name: 'Test Agent (operator billing only)',
        tools: ['get_adcp_capabilities', 'sync_accounts'],
        raw_capabilities: { account: { supported_billing: ['operator'] } },
      },
      _client: client,
    });

    assert.equal(result.skipped_count, 0);
    assert.equal(result.passed_count, 1);
    assert.deepEqual(
      calls.map(call => call.name),
      ['sync_accounts']
    );
  });

  test('not_contains skips a phase when the advertised array includes the value', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', unsupportedBillingPhaseGatedStoryboard, {
      protocol: 'mcp',
      agentTools: ['get_adcp_capabilities', 'sync_accounts'],
      _profile: {
        name: 'Test Agent (advertiser billing supported)',
        tools: ['get_adcp_capabilities', 'sync_accounts'],
        raw_capabilities: { account: { supported_billing: ['operator', 'advertiser'] } },
      },
      _client: client,
    });

    assert.equal(result.skipped_count, 1);
    assert.equal(result.failed_count, 0);
    assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
    assert.ok(result.phases[0].steps[0].skip.detail.includes('must not contain'));
    assert.deepEqual(calls, []);
  });

  test('skips deterministic_session as not_applicable when sponsored_intelligence is not advertised', async () => {
    const result = await runStoryboard('http://fake-local-99992', deterministicSessionPhaseGatedStoryboard, {
      _profile: {
        name: 'Test Agent (media-buy only)',
        tools: ['get_adcp_capabilities', 'comply_test_controller'],
        raw_capabilities: { supported_protocols: ['media_buy'] },
      },
    });

    assert.equal(result.overall_passed, true, 'phase gate is not a failure');
    assert.equal(result.skipped_count, 1);
    assert.equal(result.failed_count, 0);
    assert.equal(result.passed_count, 0);
    assert.equal(result.phases.length, 1);

    const phase = result.phases[0];
    assert.equal(phase.phase_id, 'deterministic_session');
    assert.equal(phase.passed, true);
    assert.equal(phase.steps.length, 1);

    const step = phase.steps[0];
    assert.equal(step.step_id, 'si_initiate_session');
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'not_applicable');
    assert.equal(step.skip.reason, 'not_applicable');
    assert.ok(step.skip.detail.includes('supported_protocols'));
    assert.ok(step.skip.detail.includes('sponsored_intelligence'));
    assert.ok(step.skip.detail.includes('media_buy'));
  });

  test('runs the phase gate when sponsored_intelligence is advertised, preserving missing_tool', async () => {
    const result = await runStoryboard('http://fake-local-99991', deterministicSessionPhaseGatedStoryboard, {
      _profile: {
        name: 'Test Agent (SI declared, tool omitted)',
        tools: ['get_adcp_capabilities', 'comply_test_controller'],
        raw_capabilities: { supported_protocols: ['media_buy', 'sponsored_intelligence'] },
      },
    });

    const step = result.phases[0].steps[0];
    assert.equal(step.skipped, true);
    assert.equal(step.skip_reason, 'missing_tool');
    assert.equal(step.skip.reason, 'missing_tool');
    assert.ok(step.skip.detail.includes('si_initiate_session'));
  });

  test('skips only the gated phase and continues later phases', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const storyboard = {
      ...deterministicSessionPhaseGatedStoryboard,
      phases: [
        deterministicSessionPhaseGatedStoryboard.phases[0],
        {
          id: 'media_buy_discovery',
          title: 'Media buy discovery',
          steps: [
            {
              id: 'get_products',
              title: 'Discover products',
              task: 'get_products',
              sample_request: { brief: 'coffee' },
              validations: [],
            },
          ],
        },
      ],
    };

    const result = await runStoryboard('https://example.invalid/mcp', storyboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_adcp_capabilities', 'get_products'],
      _profile: {
        name: 'Test Agent (media-buy only)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: { supported_protocols: ['media_buy'] },
      },
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.phases.length, 2);
    assert.equal(result.phases[0].phase_id, 'deterministic_session');
    assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
    assert.equal(result.phases[1].phase_id, 'media_buy_discovery');
    assert.equal(result.phases[1].steps[0].skipped, undefined);
    assert.equal(result.phases[1].steps[0].passed, true);
    assert.deepEqual(
      calls.map(c => c.name),
      ['get_products'],
      'only the ungated later phase should dispatch'
    );
  });

  test('phase-level equals gate skips when the capability path is absent', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', creativeApprovalPhaseGatedStoryboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_adcp_capabilities', 'get_products'],
      _profile: {
        name: 'Test Agent (no creative approval mode declared)',
        tools: ['get_adcp_capabilities', 'get_products'],
        raw_capabilities: { media_buy: {} },
      },
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.phases.length, 2);
    assert.equal(result.phases[0].phase_id, 'creative_approval');
    assert.equal(result.phases[0].steps[0].skipped, true);
    assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
    assert.equal(result.phases[0].steps[0].skip.reason, 'not_applicable');
    assert.ok(result.phases[0].steps[0].skip.detail.includes('media_buy.creative_approval_mode'));
    assert.ok(result.phases[0].steps[0].skip.detail.includes('did not declare'));
    assert.equal(result.phases[1].phase_id, 'ungated_discovery');
    assert.equal(result.phases[1].steps[0].passed, true);
    assert.deepEqual(
      calls.map(c => c.name),
      ['get_products']
    );
    assert.deepEqual(
      calls.map(c => c.params.brief),
      ['ungated discovery phase']
    );
  });

  test('phase-level equals gate skips with caller-owned client and agentTools but no profile', async () => {
    const { client, calls } = makeCapabilityGateClient();
    const result = await runStoryboard('https://example.invalid/mcp', creativeApprovalPhaseGatedStoryboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_products'],
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.phases.length, 2);
    assert.equal(result.phases[0].phase_id, 'creative_approval');
    assert.equal(result.phases[0].steps[0].skipped, true);
    assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
    assert.ok(result.phases[0].steps[0].skip.detail.includes('media_buy.creative_approval_mode'));
    assert.ok(result.phases[0].steps[0].skip.detail.includes('did not declare'));
    assert.equal(result.phases[1].steps[0].passed, true);
    assert.deepEqual(
      calls.map(c => c.name),
      ['get_products']
    );
    assert.deepEqual(
      calls.map(c => c.params.brief),
      ['ungated discovery phase']
    );
  });

  test('optional-only gated phases do not create a vacuous overall pass', async () => {
    const result = await runStoryboard(
      'http://fake-local-99990',
      {
        ...deterministicSessionPhaseGatedStoryboard,
        phases: [{ ...deterministicSessionPhaseGatedStoryboard.phases[0], optional: true }],
      },
      {
        _profile: {
          name: 'Test Agent (media-buy only)',
          tools: ['get_adcp_capabilities'],
          raw_capabilities: { supported_protocols: ['media_buy'] },
        },
      }
    );

    assert.equal(result.failed_count, 0);
    assert.equal(result.passed_count, 0);
    assert.equal(result.skipped_count, 1);
    assert.equal(result.overall_passed, false, 'optional-only skip remains no executed required coverage');
  });

  test('does not run controller seeding when every executable phase is gated not_applicable', async () => {
    const { client, calls } = makeCapabilityGateClient(({ name }) => {
      throw new Error(`unexpected call: ${name}`);
    });
    const storyboard = {
      ...deterministicSessionPhaseGatedStoryboard,
      prerequisites: { description: 'needs seeds', controller_seeding: true },
      fixtures: { products: [{ product_id: 'p-1' }] },
    };

    const result = await runStoryboard('https://example.invalid/mcp', storyboard, {
      protocol: 'mcp',
      allow_http: false,
      agentTools: ['get_adcp_capabilities', 'comply_test_controller'],
      _profile: {
        name: 'Test Agent (media-buy only)',
        tools: ['get_adcp_capabilities', 'comply_test_controller'],
        raw_capabilities: { supported_protocols: ['media_buy'] },
      },
      _client: client,
    });

    assert.equal(result.overall_passed, true);
    assert.equal(result.phases.length, 1);
    assert.equal(result.phases[0].phase_id, 'deterministic_session');
    assert.equal(result.phases[0].steps[0].skip_reason, 'not_applicable');
    assert.deepEqual(calls, [], 'phase gate should skip before controller seeding or step dispatch');
  });
});
