/**
 * A same-key replay of a request whose first call returned `submitted` must
 * reach the seller. AdCP's idempotency contract (security.mdx rules 4, 5 and 9)
 * lets the seller replay the cached submitted envelope (`replayed: true`, same
 * task_id), answer IDEMPOTENCY_IN_FLIGHT, or reject a changed payload with
 * IDEMPOTENCY_CONFLICT. The `media_buy_seller/get_products_async` storyboard in
 * the AdCP 3.3.0 bundle runs exactly this sequence on one client:
 * get_products_submitted, get_products_submitted_replay, then
 * get_products_submitted_conflict. 17.0.0 refused the last two locally with
 * "A call with this idempotency_key is already in progress on this client".
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { ProtocolClient, TaskExecutor } = require('../../dist/lib/index.js');
const { idempotentOperationId } = require('../../dist/lib/core/task-deadline.js');

const agent = { id: 'async-products-seller', name: 'Async', agent_uri: 'https://seller.example/mcp/', protocol: 'mcp' };
const KEY = '7f0c1a8e-2b7d-4c55-9a51-2f3d1c0b9e11';
const SERVER_TASK_ID = 'task_async_products_acme_q3';

// The storyboard's get_products request, with the caller's own webhook.
function storyboardRequest(brief) {
  return {
    idempotency_key: KEY,
    buying_mode: 'brief',
    brief,
    pagination: { max_results: 5 },
    account: {
      brand: { domain: 'acmeoutdoor.example' },
      operator: 'pinnacle-agency.example',
      sandbox: true,
    },
    push_notification_config: {
      url: 'https://runner.example/webhooks/get_products_submitted',
      operation_id: 'op_get_products_async_terminal',
    },
    context: { correlation_id: 'get_products_async--get_products_submitted' },
  };
}

/** A seller with a first-insert-wins idempotency cache keyed on the canonical payload. */
function installIdempotentSeller(t, { gate, cacheReplays = true, taskIdFor = () => SERVER_TASK_ID } = {}) {
  const original = ProtocolClient.callTool;
  t.after(() => {
    ProtocolClient.callTool = original;
  });
  const cache = new Map();
  const calls = [];
  ProtocolClient.callTool = async (_agent, toolName, params) => {
    calls.push({ toolName, params: structuredClone(params) });
    if (gate?.current) {
      const armed = gate.current;
      gate.current = undefined;
      armed.started.resolve();
      await armed.release.promise;
    }
    const { idempotency_key: key, ...rest } = params;
    const canonical = JSON.stringify(rest);
    const cached = cache.get(key);
    if (cached && cached.canonical !== canonical) {
      return {
        structuredContent: {
          status: 'failed',
          adcp_error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Payload differs from the original request.' },
        },
      };
    }
    if (cached && cacheReplays) return { structuredContent: { ...cached.response, replayed: true } };
    const response = {
      status: 'submitted',
      task_id: taskIdFor(calls.length),
      message: 'Custom product curation queued',
    };
    if (!cached) cache.set(key, { canonical, response });
    return { structuredContent: response };
  };
  return calls;
}

test('get_products_async: submitted, same-key replay, then changed-payload conflict all reach the seller', async t => {
  const calls = installIdempotentSeller(t);
  const executor = new TaskExecutor({ agentId: agent.id, validation: { requests: 'off', responses: 'off' } });
  const brief = 'Curate display and video inventory for an Acme Outdoor fall trail campaign.';

  const submitted = await executor.executeTask(agent, 'get_products', storyboardRequest(brief));
  assert.equal(submitted.status, 'submitted', submitted.error);
  assert.equal(submitted.submitted.taskId, SERVER_TASK_ID);

  const replay = await executor.executeTask(agent, 'get_products', storyboardRequest(brief));
  assert.equal(replay.success, true, replay.error);
  assert.equal(replay.status, 'submitted');
  assert.equal(replay.submitted.taskId, SERVER_TASK_ID, 'replay returns the original task, not a duplicate');
  assert.equal(replay.data?.replayed, true, 'replay is the seller idempotency-cache response');

  const conflict = await executor.executeTask(
    agent,
    'get_products',
    storyboardRequest('Curate only connected-TV inventory for a materially different campaign.')
  );
  assert.equal(conflict.success, false);
  assert.equal(
    conflict.adcpError?.code,
    'IDEMPOTENCY_CONFLICT',
    'the seller, not the SDK, rejects the changed payload'
  );

  assert.equal(calls.length, 3, 'every request reached the seller');
  for (const call of calls) {
    assert.equal(call.params.idempotency_key, KEY);
    assert.deepEqual(call.params.push_notification_config, storyboardRequest(brief).push_notification_config);
  }

  // Each dispatch has its own local tracking key, derived from the same wire id.
  const derived = idempotentOperationId(agent.id, 'get_products', KEY);
  assert.equal(submitted.metadata.taskId, derived);
  assert.ok(replay.metadata.taskId.startsWith(`${derived}.replay-`), replay.metadata.taskId);
  assert.ok(conflict.metadata.taskId.startsWith(`${derived}.replay-`), conflict.metadata.taskId);
  assert.notEqual(replay.metadata.taskId, conflict.metadata.taskId);
});

function deferred() {
  let resolve;
  const promise = new Promise(r => {
    resolve = r;
  });
  return { promise, resolve };
}

const durableHook = async () => ({ action: 'dispatch_ready' });

test('a terminal push for the wire operation id settles the original task and its live replay', async t => {
  installIdempotentSeller(t);
  const executor = new TaskExecutor({ agentId: agent.id, validation: { requests: 'off', responses: 'off' } });
  const brief = 'Curate display inventory.';

  const first = await executor.executeTask(agent, 'get_products', storyboardRequest(brief));
  const replay = await executor.executeTask(agent, 'get_products', storyboardRequest(brief));
  const derived = idempotentOperationId(agent.id, 'get_products', KEY);
  assert.equal(first.metadata.wireOperationId, undefined, 'the first call has no separate wire id');
  assert.equal(replay.metadata.wireOperationId, derived, 'the replay reports the wire id webhooks carry');
  const status = id => executor.getActiveTasks().find(task => task.taskId === id)?.status;
  assert.equal(status(first.metadata.taskId), 'submitted');
  assert.equal(status(replay.metadata.taskId), 'submitted');

  const updates = [];
  executor.onTaskUpdate(agent.id, task => updates.push(`${task.taskId}:${task.status}`));
  // A non-terminal push changes nothing on either.
  await executor.observeExternalTaskStatus(derived, 'working', undefined, { serverTaskId: SERVER_TASK_ID });
  assert.equal(status(replay.metadata.taskId), 'submitted');

  await executor.observeExternalTaskStatus(derived, 'completed', { products: [] }, { serverTaskId: SERVER_TASK_ID });
  assert.equal(status(derived), 'completed');
  assert.equal(status(replay.metadata.taskId), 'completed', 'the replay is the same seller task');
  assert.ok(updates.includes(`${replay.metadata.taskId}:completed`), updates.join(', '));
});

test('a terminal push for a different seller task leaves the replay alone', async t => {
  // A seller that does not replay its cache hands the second call a new task.
  installIdempotentSeller(t, { cacheReplays: false, taskIdFor: n => `task_${n}` });
  const executor = new TaskExecutor({ agentId: agent.id, validation: { requests: 'off', responses: 'off' } });
  const brief = 'Curate display inventory.';

  const first = await executor.executeTask(agent, 'get_products', storyboardRequest(brief));
  const replay = await executor.executeTask(agent, 'get_products', storyboardRequest(brief));
  assert.equal(first.submitted.taskId, 'task_1');
  assert.equal(replay.submitted.taskId, 'task_2');
  const derived = idempotentOperationId(agent.id, 'get_products', KEY);
  const status = id => executor.getActiveTasks().find(task => task.taskId === id)?.status;

  await executor.observeExternalTaskStatus(derived, 'completed', { products: [] }, { serverTaskId: 'task_1' });
  assert.equal(status(derived), 'completed');
  assert.equal(status(replay.metadata.taskId), 'submitted');
});

test('a new durable dispatch refuses to replay a key whose call is still live', async t => {
  installIdempotentSeller(t);
  const executor = new TaskExecutor({ agentId: agent.id, validation: { requests: 'off', responses: 'off' } });
  const brief = 'Curate display inventory.';
  await executor.executeTask(agent, 'get_products', storyboardRequest(brief));

  // A dispatch hook that owns terminal settlement keys its durable claim by
  // operation id, one claim per id, so it is not given a replay alias.
  await assert.rejects(
    executor.executeTask(
      agent,
      'get_products',
      storyboardRequest(brief),
      undefined,
      {},
      undefined,
      undefined,
      durableHook
    ),
    error => {
      assert.equal(error.name, 'ConfigurationError');
      assert.match(error.message, /durably settled dispatch cannot replay an idempotency_key/);
      return true;
    }
  );
});

test('a replay is refused while the live call is a durable dispatch, before its claim commits', async t => {
  const gate = { current: undefined };
  const calls = installIdempotentSeller(t, { gate });
  const executor = new TaskExecutor({ agentId: agent.id, validation: { requests: 'off', responses: 'off' } });
  const brief = 'Curate display inventory.';
  const started = deferred();
  const release = deferred();
  gate.current = { started, release };
  t.after(() => release.resolve());

  // The durable call is in flight: its hook returned dispatch_ready, so no
  // settlement fence exists yet, but it owns durable settlement for the id.
  const first = executor.executeTask(
    agent,
    'get_products',
    storyboardRequest(brief),
    undefined,
    {},
    undefined,
    undefined,
    durableHook
  );
  await started.promise;

  await assert.rejects(executor.executeTask(agent, 'get_products', storyboardRequest(brief)), error => {
    assert.equal(error.name, 'ConfigurationError');
    assert.match(error.message, /durably settled call with this idempotency_key is already in progress/);
    return true;
  });
  assert.equal(calls.length, 1, 'the refused replay never reached the seller');

  release.resolve();
  const settled = await first;
  assert.equal(settled.status, 'submitted', settled.error);
});
