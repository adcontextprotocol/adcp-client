/**
 * A seller that declares `account.sandbox: false` in get_adcp_capabilities has
 * no sandbox accounts, so it correctly refuses sandbox provisioning
 * (`sync_accounts` with `sandbox: true`), natural-key accounts carrying
 * `sandbox: true`, and every comply_test_controller call. Storyboards and
 * phases that need a sandbox account are graded not_applicable for it instead
 * of being run and failed. `sandbox: true` and an undeclared field keep the
 * previous behavior.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { runStoryboard, storyboardCapabilityGateUnmet } = require('../../dist/lib/testing/storyboard/runner.js');
const {
  agentDeclaresNoSandbox,
  collectSandboxDependentPhases,
  storyboardRootSandboxReason,
} = require('../../dist/lib/testing/storyboard/sandbox-applicability.js');
const { getComplianceStoryboardById, listBundles } = require('../../dist/lib/testing/storyboard/compliance.js');
const { buildComplianceBundleResults } = require('../../dist/lib/testing/compliance/comply.js');

const NO_SANDBOX = { account: { sandbox: false } };
const SANDBOX = { account: { sandbox: true } };
const UNDECLARED = { account: { supported_billing: ['operator'] } };

function profileWith(rawCapabilities, tools) {
  return { name: 'Test Agent', tools: ['get_adcp_capabilities', ...tools], raw_capabilities: rawCapabilities };
}

function makeClient() {
  const calls = [];
  return {
    calls,
    client: {
      async executeTask(name, params) {
        calls.push({ name, params });
        return { success: true, data: {} };
      },
    },
  };
}

function runWith(storyboard, rawCapabilities, tools) {
  const { client, calls } = makeClient();
  const promise = runStoryboard('https://example.invalid/mcp', storyboard, {
    protocol: 'mcp',
    allow_http: false,
    strictResponseSchemaValidation: false,
    agentTools: ['get_adcp_capabilities', ...tools],
    _profile: profileWith(rawCapabilities, tools),
    _client: client,
  });
  return promise.then(result => ({ result, calls }));
}

function base(id, phases, extra = {}) {
  return {
    id,
    version: '1.0.0',
    title: id,
    category: 'test',
    summary: '',
    narrative: '',
    agent: { interaction_model: 'media_buy_seller', capabilities: [] },
    caller: { role: 'buyer_agent' },
    phases,
    ...extra,
  };
}

const ACCOUNT = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.example' };

// Shape of universal/notification-config-*: provision a sandbox account via sync_accounts.
const sandboxProvisioningStoryboard = base('sandbox_provisioning_gate_test', [
  {
    id: 'provision',
    title: 'Provision a sandbox account',
    steps: [
      {
        id: 'sync_sandbox_account',
        title: 'sync_accounts with sandbox: true',
        task: 'sync_accounts',
        sample_request: { accounts: [{ ...ACCOUNT, billing: 'operator', sandbox: true }] },
      },
    ],
  },
]);

// Discovery runs anywhere; the buy targets a sandbox account; the read builds on the buy.
const mixedStoryboard = base('sandbox_phase_gate_test', [
  {
    id: 'discover',
    title: 'Discovery',
    steps: [{ id: 'discover_products', title: 'get_products', task: 'get_products', sample_request: { brief: 'x' } }],
  },
  {
    id: 'buy',
    title: 'Buy under a sandbox account',
    steps: [
      {
        id: 'create_buy',
        title: 'create_media_buy',
        task: 'create_media_buy',
        sample_request: { account: { ...ACCOUNT, sandbox: true }, packages: [] },
      },
    ],
  },
  {
    id: 'read_back',
    title: 'Read the buy back',
    steps: [{ id: 'read_buys', title: 'get_media_buys', task: 'get_media_buys', sample_request: {} }],
  },
]);

// Shape of 3.2+ invalid_transitions / read_tool_idempotency: sandbox fixture accounts.
const fixtureStoryboard = base(
  'sandbox_fixture_gate_test',
  [
    {
      id: 'discover',
      title: 'Discovery',
      steps: [{ id: 'discover_products', title: 'get_products', task: 'get_products', sample_request: { brief: 'x' } }],
    },
  ],
  {
    fixtures: {
      accounts: [
        { account_id: 'acct_sandbox', fixture: { ...ACCOUNT, sandbox: true } },
        { account_id: 'acct_live', fixture: { ...ACCOUNT, sandbox: false } },
      ],
    },
  }
);

const controllerStoryboard = base('sandbox_controller_gate_test', [
  {
    id: 'force',
    title: 'Force a state',
    steps: [
      {
        id: 'force_status',
        title: 'comply_test_controller',
        task: 'comply_test_controller',
        sample_request: { scenario: 'force_media_buy_status', params: { media_buy_id: 'mb', status: 'active' } },
      },
    ],
  },
]);

const noSandboxStoryboard = base('no_sandbox_needed_test', [
  {
    id: 'discover',
    title: 'Discovery',
    steps: [{ id: 'discover_products', title: 'get_products', task: 'get_products', sample_request: { brief: 'x' } }],
  },
]);

function assertRootNotApplicable(result) {
  assert.equal(result.overall_passed, true);
  assert.equal(result.passed_count, 0);
  assert.equal(result.failed_count, 0);
  assert.equal(result.skipped_count, 1);
  const step = result.phases[0].steps[0];
  assert.equal(step.skip_reason, 'capability_unsupported');
  assert.equal(step.skip.reason, 'not_applicable');
  assert.match(step.skip.detail, /account\.sandbox: false/);
  return step.skip.detail;
}

describe('agentDeclaresNoSandbox', () => {
  test('only an explicit false declares no sandbox', () => {
    assert.equal(agentDeclaresNoSandbox(NO_SANDBOX), true);
    assert.equal(agentDeclaresNoSandbox(SANDBOX), false);
    assert.equal(agentDeclaresNoSandbox(UNDECLARED), false);
    assert.equal(agentDeclaresNoSandbox({}), false);
    assert.equal(agentDeclaresNoSandbox(undefined), false);
    assert.equal(agentDeclaresNoSandbox({ account: { sandbox: 'false' } }), false);
  });
});

describe('sandbox-account applicability: storyboard level', () => {
  test('account.sandbox: false grades sandbox provisioning not_applicable without calling the agent', async () => {
    const { result, calls } = await runWith(sandboxProvisioningStoryboard, NO_SANDBOX, ['sync_accounts']);
    const detail = assertRootNotApplicable(result);
    assert.match(detail, /sync_sandbox_account/);
    assert.match(detail, /sandbox: true/);
    assert.deepEqual(calls, []);
  });

  test('account.sandbox: true runs the storyboard as before', async () => {
    const { result, calls } = await runWith(sandboxProvisioningStoryboard, SANDBOX, ['sync_accounts']);
    assert.equal(result.skipped_count, 0);
    assert.deepEqual(
      calls.map(call => call.name),
      ['sync_accounts']
    );
  });

  test('an undeclared account.sandbox keeps the previous behavior', async () => {
    for (const raw of [UNDECLARED, {}]) {
      const { result, calls } = await runWith(sandboxProvisioningStoryboard, raw, ['sync_accounts']);
      assert.equal(result.skipped_count, 0);
      assert.deepEqual(
        calls.map(call => call.name),
        ['sync_accounts']
      );
    }
  });

  test('sandbox fixture accounts make the whole storyboard not_applicable', async () => {
    const { result, calls } = await runWith(fixtureStoryboard, NO_SANDBOX, ['get_products']);
    assert.match(assertRootNotApplicable(result), /fixtures\.accounts/);
    assert.deepEqual(calls, []);
  });

  test('comply_test_controller steps need a sandbox account', async () => {
    const { result, calls } = await runWith(controllerStoryboard, NO_SANDBOX, ['comply_test_controller']);
    assert.match(assertRootNotApplicable(result), /comply_test_controller/);
    assert.deepEqual(calls, []);
  });

  test('a storyboard that needs no sandbox account still runs for account.sandbox: false', async () => {
    const { result, calls } = await runWith(noSandboxStoryboard, NO_SANDBOX, ['get_products']);
    assert.equal(result.skipped_count, 0);
    assert.deepEqual(
      calls.map(call => call.name),
      ['get_products']
    );
  });

  test('storyboardCapabilityGateUnmet reports the sandbox gate (comply routing pre-check)', () => {
    assert.match(
      storyboardCapabilityGateUnmet(sandboxProvisioningStoryboard, { _profile: profileWith(NO_SANDBOX, []) }),
      /account\.sandbox: false/
    );
    assert.equal(
      storyboardCapabilityGateUnmet(sandboxProvisioningStoryboard, { _profile: profileWith(SANDBOX, []) }),
      null
    );
    assert.equal(
      storyboardCapabilityGateUnmet(sandboxProvisioningStoryboard, { _profile: profileWith(UNDECLARED, []) }),
      null
    );
  });
});

describe('sandbox-account applicability: phase level', () => {
  test('the sandbox phase and the phases that build on it are not_applicable; earlier phases run', async () => {
    const { result, calls } = await runWith(mixedStoryboard, NO_SANDBOX, [
      'get_products',
      'create_media_buy',
      'get_media_buys',
    ]);
    assert.deepEqual(
      calls.map(call => call.name),
      ['get_products']
    );
    assert.equal(result.failed_count, 0);
    assert.equal(result.overall_passed, true);
    const byPhase = Object.fromEntries(result.phases.map(phase => [phase.phase_id, phase]));
    assert.equal(byPhase.discover.steps[0].skipped, undefined);
    for (const id of ['buy', 'read_back']) {
      const step = byPhase[id].steps[0];
      assert.equal(step.skipped, true, id);
      assert.equal(step.skip.reason, 'not_applicable', id);
      assert.match(step.skip.detail, /account\.sandbox: false/, id);
    }
    assert.match(byPhase.buy.steps[0].skip.detail, /create_buy/);
    assert.match(byPhase.read_back.steps[0].skip.detail, /builds on phase "buy"/);
  });

  test('account.sandbox: true runs every phase', async () => {
    const { result, calls } = await runWith(mixedStoryboard, SANDBOX, [
      'get_products',
      'create_media_buy',
      'get_media_buys',
    ]);
    assert.equal(
      result.phases.flatMap(phase => phase.steps).filter(step => step.skip?.detail?.includes('account.sandbox')).length,
      0
    );
    assert.deepEqual(
      calls.map(call => call.name),
      ['get_products', 'create_media_buy', 'get_media_buys']
    );
  });

  test('static analysis is independent of the declaration', () => {
    assert.deepEqual([...collectSandboxDependentPhases(mixedStoryboard).keys()], ['buy', 'read_back']);
    assert.equal(storyboardRootSandboxReason(mixedStoryboard), null);
    assert.notEqual(storyboardRootSandboxReason(sandboxProvisioningStoryboard), null);
    assert.equal(storyboardRootSandboxReason(noSandboxStoryboard), null);
  });
});

describe('sandbox-account applicability: bundle rollup', () => {
  test('a sandbox-gated storyboard rolls up not_applicable, not as missing coverage', async () => {
    const storyboard = { ...sandboxProvisioningStoryboard, adcp_version: '3.2.8' };
    const { result } = await runWith(storyboard, NO_SANDBOX, ['sync_accounts']);
    const [bundle] = buildComplianceBundleResults(
      [{ ref: { kind: 'protocol', id: 'accounts', path: '/unused' }, storyboards: [storyboard] }],
      [result]
    );
    assert.equal(bundle.status, 'not_applicable');
  });
});

// End to end against storyboards from the shipped compliance cache that a real
// production agent (declaring account.sandbox: false) was failing.
const CACHE_AVAILABLE = (() => {
  try {
    return listBundles().length > 0;
  } catch {
    return false;
  }
})();

function cached(id, version) {
  try {
    return getComplianceStoryboardById(id, { version });
  } catch {
    return undefined;
  }
}

describe('sandbox-account applicability: cached storyboards', { skip: !CACHE_AVAILABLE }, () => {
  const NAMED = [
    'notification_config_lifecycle',
    'notification_config_event_scope',
    'notification_config_rejections',
    'media_buy_seller/creative_fate_after_cancellation',
    'media_buy_seller/measurement_terms_rejected',
    'media_buy_seller/invalid_transitions',
    'read_tool_idempotency',
    'stale_response_advisory',
  ];

  test('every named storyboard needs a sandbox account in the default cache', () => {
    for (const id of NAMED) {
      const storyboard = cached(id);
      assert.ok(storyboard, `${id} is in the compliance cache`);
      {
        assert.ok(
          storyboardRootSandboxReason(storyboard) !== null || collectSandboxDependentPhases(storyboard).size > 0,
          `${id} should be recognised as needing a sandbox account`
        );
      }
    }
  });

  test('notification_config_lifecycle is not_applicable for account.sandbox: false and runs otherwise', async () => {
    const storyboard = cached('notification_config_lifecycle');
    assert.ok(storyboard, 'notification_config_lifecycle is in the compliance cache');
    const tools = ['sync_accounts', 'list_accounts'];

    const refused = await runWith(storyboard, NO_SANDBOX, tools);
    assert.match(assertRootNotApplicable(refused.result), /sync_accounts/);
    assert.deepEqual(refused.calls, []);

    // The real storyboard dispatches outside the injected client, so assert
    // the gate's absence on the result: the provisioning step was attempted.
    for (const raw of [SANDBOX, UNDECLARED]) {
      const { result } = await runWith(storyboard, raw, tools);
      assert.notEqual(result.phases[0].phase_id, 'capability_unsupported');
      const first = result.phases[0].steps[0];
      assert.equal(first.step_id, 'sync_accounts_create_paused_notification_config');
      assert.notEqual(first.skipped, true, 'the sync_accounts step is attempted, not skipped');
      assert.ok(
        result.phases.flatMap(phase => phase.steps).every(step => !step.skip?.detail?.includes('account.sandbox')),
        'no step is gated on account.sandbox'
      );
    }
  });

  test('media_buy_seller/invalid_transitions is not_applicable for account.sandbox: false', async () => {
    const storyboard = cached('media_buy_seller/invalid_transitions');
    assert.ok(storyboard);
    const { result, calls } = await runWith(storyboard, NO_SANDBOX, [
      'get_products',
      'create_media_buy',
      'update_media_buy',
      'comply_test_controller',
    ]);
    assert.match(assertRootNotApplicable(result), /fixtures\.accounts/);
    assert.deepEqual(calls, []);
  });
});
