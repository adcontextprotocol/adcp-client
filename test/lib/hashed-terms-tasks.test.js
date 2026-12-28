/**
 * Tasks that finish later follow the rule of `hashed-terms-older-peers.test.js`:
 * a commitment arrives as it was hashed, and a completed task whose drafts the
 * buyer's release cannot carry reads as failed, in its webhook and in every
 * poll. A task that did fail, or was rejected, keeps its own outcome
 * (adcontextprotocol/adcp-client#4111). Settlement through PostgreSQL is in
 * `server-decisioning-external-push-settlement.test.js`.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { createAdcpServerFromPlatform } = require('../../dist/lib/server/decisioning/runtime/from-platform');
const { createInMemoryTaskRegistry } = require('../../dist/lib/server/decisioning/runtime/task-registry');
const { projectTaskResultForRelease } = require('../../dist/lib/server/decisioning/runtime/task-result-release.js');
const { validateResponse } = require('../../dist/lib/validation/schema-validator.js');
const { ADCP_VERSION } = require('../../dist/lib/version.js');
const { countValidations } = require('../helpers/count-validations.js');
const objects = require('../helpers/hashed-objects.js');

const { DIGESTS, commercialTerms } = objects;

const daypart = commercialTerms({
  targeting: { daypart_targets: [{ days: ['monday'], start_time: '06:30', end_time: '09:30' }] },
});
const drafts = (...terms) => ({
  outcome: 'proposed',
  proposals: terms.map((entry, index) => objects.proposal(entry, { proposal_id: `draft-${index}` })),
  products: [{ product_id: 'product-1', name: 'Product' }],
});
/** Copies of a completed task. The buyer can read the draft of every third one. */
const readableAt = index => index % 3 === 0;
const draftTasks = ({ result: _result, ...task }, length) =>
  Array.from({ length }, (_, index) => ({
    ...task,
    taskId: `task-${String(index).padStart(3, '0')}`,
    result: drafts(readableAt(index) ? commercialTerms() : daypart),
  }));
const account = { account_id: 'acc_1' };
const authInfo = { token: 'token', clientId: 'buyer', scopes: [] };

/**
 * A seller whose calls finish in tasks, each with what `work` returns, and a
 * buyer that asks at `release`. `finish` waits until `count` webhooks arrived.
 */
function sellerOf(work, { release = '3.2', ...options } = {}) {
  const later = async (params, ctx) => ctx.handoffToTask(taskCtx => work(taskCtx, params));
  const webhooks = [];
  const server = createAdcpServerFromPlatform(
    {
      capabilities: {
        specialisms: ['sales-non-guaranteed'],
        creative_agents: [],
        channels: ['display'],
        pricingModels: ['cpm'],
        supported_versions: ['3.2', '3.3'],
        config: {},
      },
      statusMappers: {},
      accounts: { resolve: async () => ({ id: 'acc_1', name: 'Acme', status: 'active', metadata: {} }) },
      sales: {
        getProducts: async () => ({ products: [] }),
        createMediaBuy: later,
        updateMediaBuy: later,
        syncCreatives: async () => [],
        getMediaBuyDelivery: async () => ({ media_buy_deliveries: [] }),
      },
      mediaBuyLifecycle: {
        proposalRefinement: { supported_dimensions: [] },
        acceptProposal: later,
        requestProposals: later,
      },
    },
    {
      name: 'later',
      version: '1.0.0',
      validation: { requests: 'off', responses: 'strict' },
      taskWebhookEmitter: { emit: async sent => (webhooks.push(sent), { delivered: true }), unsigned: true },
      allowPrivateWebhookUrls: true,
      ...options,
    }
  );
  const request = async (name, args, version = release) =>
    server.dispatchTestRequest(
      { method: 'tools/call', params: { name, arguments: { adcp_version: version, account, ...args } } },
      { authInfo }
    );
  const call = async (...args) => (await request(...args)).structuredContent;
  let keys = 0;
  const submit = async (tool, version) => {
    const submitted = await call(
      tool,
      {
        idempotency_key: `4f7a5d6e-0f3b-4c1c-9d55-${String(++keys).padStart(12, '0')}`,
        push_notification_config: { url: 'https://buyer.example/webhook', operation_id: `operation-${keys}` },
      },
      version
    );
    assert.equal(submitted.status, 'submitted', JSON.stringify(submitted));
    return submitted.task_id;
  };
  const finish = async count => {
    for (let wait = 0; wait < 100 && webhooks.length < count; wait++) await new Promise(done => setTimeout(done, 10));
    return webhooks.map(sent => sent.payload ?? sent);
  };
  return { request, call, submit, finish };
}

/** The webhook and the full poll of one task. */
async function outcomeOf(tool, work, options) {
  const seller = sellerOf(work, options);
  const task_id = await seller.submit(tool);
  const [webhook] = await seller.finish(1);
  const poll = await seller.call('get_task_status', { task_id, include_result: true });
  return { ...seller, task_id, webhook, poll };
}

const makes = answer => async () => structuredClone(answer);

test('a commitment arrives as it was hashed, in a completed task', async () => {
  const { webhook, poll } = await outcomeOf(
    'accept_proposal',
    makes({
      media_buy_id: 'buy-1',
      revision: 1,
      accepted_proposal: objects.accepted(daypart),
      purchase_bindings: [{ purchase_index: 0, product_id: 'product-1', package_id: 'package-1' }],
      available_actions: [],
    })
  );
  for (const { status, result } of [webhook, poll]) {
    assert.equal(status, 'completed');
    assert.equal(result.media_buy_id, 'buy-1');
    assert.deepEqual(result.accepted_proposal.commercial_terms, daypart);
    assert.ok(DIGESTS.terms(result.accepted_proposal));
  }
});

describe('a completed task without a draft the buyer can read', () => {
  test('reads as failed in the webhook and in the poll', async () => {
    const { webhook, poll } = await outcomeOf('request_proposals', makes(drafts(daypart)));
    for (const { status, result } of [webhook, poll]) {
      assert.equal(status, 'failed');
      assert.equal(result.proposals, undefined);
      assert.equal(result.errors[0].code, 'VERSION_UNSUPPORTED');
      assert.deepEqual(result.errors[0].details.proposal_ids, ['draft-0']);
    }
    // A webhook may be sent by a worker that does not know which releases the seller serves.
    assert.match(webhook.message, /Retry at AdCP 3\.3, if this seller serves it, with a new idempotency_key\.$/);
    assert.match(poll.error.message, /Retry at AdCP 3\.3 with a new idempotency_key\.$/);
    assert.equal(poll.error.code, 'VERSION_UNSUPPORTED');
    assert.equal(poll.error.recovery, 'correctable');
    assert.deepEqual(poll.result.errors, [poll.error]);

    const current = await outcomeOf('request_proposals', makes(drafts(daypart)), { release: '3.3' });
    for (const { status, result } of [current.webhook, current.poll]) {
      assert.equal(status, 'completed');
      assert.ok(DIGESTS.terms(result.proposals[0]));
    }
  });

  test('has one status, whether or not a poll asks for the result', async () => {
    const { request, call, task_id, poll } = await outcomeOf('request_proposals', makes(drafts(daypart)));
    for (const tool of ['get_task_status', 'tasks_get']) {
      const brief = await request(tool, { task_id });
      assert.equal(brief.structuredContent.status, 'failed', tool);
      assert.equal(brief.structuredContent.result, undefined);
      assert.deepEqual(brief.structuredContent.error, poll.error);
      assert.deepEqual(validateResponse('get_task_status', brief.structuredContent, '3.2').issues ?? [], []);
      if (tool === 'tasks_get') assert.equal(brief.content[0].text, `Task ${task_id} status: failed`);
      assert.equal((await call(tool, { task_id, include_result: true })).status, 'failed', tool);
      // The task itself completed, and a buyer on 3.3 sees that.
      const current = await call(tool, { task_id }, '3.3');
      assert.equal(current.status, 'completed', tool);
      assert.equal(current.error, undefined);
    }
  });

  test('has that status in the list, its filters and its counts too', async () => {
    const answers = [drafts(daypart), drafts(commercialTerms()), drafts(daypart, commercialTerms())];
    const { call, submit, finish } = sellerOf(async () => structuredClone(answers.shift()));
    const unreadable = await submit('request_proposals');
    const others = [await submit('request_proposals'), await submit('request_proposals')].sort();
    await finish(3);
    const list = async (statuses, version) => {
      const { tasks, query_summary } = await call('list_tasks', statuses ? { filters: { statuses } } : {}, version);
      return { ids: tasks.map(task => task.task_id).sort(), tasks, counts: query_summary.status_breakdown };
    };
    // Twice, because the second list does not work it out again.
    for (let round = 0; round < 2; round++) {
      const all = await list();
      assert.deepEqual(all.counts, { failed: 1, completed: 2 });
      assert.equal(all.tasks.find(task => task.task_id === unreadable).status, 'failed');
      assert.deepEqual((await list(['failed'])).ids, [unreadable]);
      assert.deepEqual((await list(['completed'])).ids, others);
      assert.deepEqual((await list(undefined, '3.3')).counts, { completed: 3 });
    }
  });

  test('has that status in a list too long to work it out for every task', async t => {
    const inner = createInMemoryTaskRegistry();
    const validations = countValidations(t, 'request_proposals', '3.2');
    projectTaskResultForRelease('request_proposals', drafts(daypart), { fromVersion: ADCP_VERSION, toVersion: '3.2' });
    const perResult = validations.count;
    assert.ok(perResult > 0, 'the count works');
    // The last one is no draft task at all.
    const many = async query => {
      const [task] = (await inner.list(query)).tasks;
      const buy = { ...task, taskId: 'task-700', tool: 'create_media_buy', result: objects.createdBuy() };
      return { tasks: [...draftTasks(task, 700), buy] };
    };
    const taskRegistry = Object.assign(Object.create(inner), { list: many });
    const { submit, finish } = sellerOf(makes(drafts(daypart)), { taskRegistry });
    await submit('request_proposals');
    await finish(1);
    const statusOf = index => (index === 700 || readableAt(index) ? 'completed' : 'failed');
    const everyPage = async (args, version) => {
      // A new server, which has not converted any of them yet.
      const { call } = sellerOf(makes({}), { taskRegistry });
      const tasks = [];
      const pages = [];
      for (let cursor; pages.length === 0 || cursor; ) {
        validations.count = 0;
        const page = await call(
          'list_tasks',
          { ...args, pagination: { max_results: 100, ...(cursor && { cursor }) } },
          version
        );
        assert.deepEqual(validateResponse('list_tasks', page, version ?? '3.2').issues ?? [], []);
        pages.push({ ...page, converted: validations.count / perResult });
        tasks.push(...page.tasks);
        cursor = page.pagination.cursor;
        assert.equal(page.pagination.has_more, cursor !== undefined);
      }
      return { pages, ids: tasks.map(task => [Number(task.task_id.slice(5)), task.status]) };
    };
    const expected = statuses =>
      Array.from({ length: 701 }, (_, index) => 700 - index)
        .map(index => [index, statusOf(index)])
        .filter(([, status]) => statuses.includes(status));

    const all = await everyPage({});
    assert.deepEqual(all.ids, expected(['completed', 'failed']));
    for (const { query_summary, pagination, converted } of all.pages) {
      assert.equal(query_summary.total_matching, 701);
      assert.equal(pagination.total_count, 701);
      assert.equal(query_summary.status_breakdown, undefined, 'it would need every result');
      assert.ok(converted <= 101, `${converted} results`);
    }
    for (const status of ['completed', 'failed']) {
      const { pages, ids } = await everyPage({ filters: { status } });
      assert.deepEqual(ids, expected([status]));
      for (const { query_summary, pagination, converted } of pages) {
        assert.equal(query_summary.total_matching, undefined, 'it would need every result');
        assert.equal(pagination.total_count, undefined);
        assert.ok(converted <= 200, `${converted} results`);
      }
    }
    // A release that carries every draft needs no result, so nothing is left out.
    const current = await everyPage({}, '3.3');
    assert.ok(
      current.pages.every(page => page.query_summary.status_breakdown.completed === 701 && page.converted === 0)
    );
  });

  test('keeps its place in a list that grows or shrinks past that length between two pages', async () => {
    const inner = createInMemoryTaskRegistry();
    let length;
    const taskRegistry = Object.assign(Object.create(inner), {
      list: async query => ({ tasks: draftTasks((await inner.list(query)).tasks[0], length) }),
    });
    const { call, submit, finish } = sellerOf(makes(drafts(daypart)), { taskRegistry });
    await submit('request_proposals');
    await finish(1);
    const page = (args, cursor, release) =>
      call('list_tasks', { ...args, pagination: { max_results: 20, ...(cursor && { cursor }) } }, release);
    const rest = async (args, cursor) => {
      const tasks = [];
      for (let next = cursor; next; ) {
        const answer = await page(args, next);
        tasks.push(...answer.tasks);
        next = answer.pagination.cursor;
      }
      return tasks;
    };
    const ids = tasks => tasks.map(task => Number(task.task_id.slice(5))).sort((a, b) => a - b);
    const expected = (status, from = 0) =>
      Array.from({ length }, (_, index) => index).filter(
        index => index >= from && (status === undefined || (status === 'completed') === readableAt(index))
      );

    for (const [before, after] of [
      [200, 201],
      [201, 200],
      [200, 401],
    ]) {
      for (const status of [undefined, 'completed', 'failed']) {
        for (const field of ['created_at', 'status']) {
          // Sorted by status, a list keeps its place up to twice the limit.
          if (field === 'status' && after === 401) continue;
          const args = { ...(status && { filters: { status } }), sort: { field, direction: 'asc' } };
          const label = `${before} to ${after}, ${status ?? 'any status'}, by ${field}`;
          length = before;
          const first = await page(args);
          length = after;
          assert.deepEqual(
            ids([...first.tasks, ...(await rest(args, first.pagination.cursor))]),
            expected(status),
            label
          );
          if (field === 'status') continue;
          const plain = first.pagination.cursor.replace(/^[ap]/, '');
          assert.deepEqual(ids([...first.tasks, ...(await rest(args, plain))]), expected(status), `${label}, plain`);
        }
      }
    }

    // Counts are of the tasks that match, and no cursor makes a call read all results of a long list.
    const completed = { filters: { status: 'completed' }, sort: { field: 'created_at', direction: 'asc' } };
    for (length of [200, 400, 401]) {
      const { query_summary, pagination } = await page(completed, 'a0');
      const count = length === 401 ? undefined : expected('completed').length;
      assert.deepEqual([query_summary.total_matching, pagination.total_count], [count, count]);
      assert.deepEqual(query_summary.status_breakdown, count && { completed: count });
    }

    // Published versions count the tasks whose stored status matches.
    for (length of [200, 201]) assert.deepEqual(ids(await rest(completed, '20')), expected('completed', 20));
    assert.equal((await page({}, undefined, '3.3')).pagination.cursor, '20', 'no result decides a status at 3.3');
    for (const cursor of ['a', '01', 'a01', 'b20', '20a', '-1', 'a-1', ' 20', '2e1']) {
      const { adcp_error } = await page({}, cursor);
      assert.deepEqual([adcp_error.code, adcp_error.field], ['INVALID_REQUEST', 'pagination.cursor'], cursor);
    }
  });

  test('keeps the status of one that made another kind of result', async () => {
    const { call, task_id } = await outcomeOf('create_media_buy', makes({ ...objects.createdBuy() }));
    assert.equal((await call('get_task_status', { task_id })).status, 'completed');
    assert.equal((await call('list_tasks', {})).tasks[0].status, 'completed');
  });
});

describe('a task that did not complete keeps its own outcome', () => {
  /** The seller's own reason, with drafts the buyer cannot read beside it. */
  const reported = { code: 'POLICY_VIOLATION', message: 'The advertiser is not allowed here.', recovery: 'terminal' };
  const declined = () => ({ ...drafts(daypart), errors: [reported] });
  const assertOutcome = ({ status, result }, expected) => {
    assert.equal(status, expected);
    assert.equal(result.errors[0].message, reported.message);
    assert.equal(result.errors[0].code, 'POLICY_VIOLATION');
    assert.ok(!JSON.stringify(result).includes('daypart_targets'), 'no terms, altered or not');
    assert.equal(result.proposals?.length ?? 0, 0);
    assert.doesNotMatch(JSON.stringify(result), /Retry at/);
  };

  test('rejected', async () => {
    const { webhook, poll, call, task_id } = await outcomeOf('request_proposals', taskCtx =>
      taskCtx.reject(declined(), 'The advertiser was declined.')
    );
    for (const outcome of [webhook, poll]) assertOutcome(outcome, 'rejected');
    assert.equal(webhook.message, 'The advertiser was declined.');
    const brief = await call('get_task_status', { task_id });
    assert.equal(brief.status, 'rejected');
    assert.equal(brief.error, undefined);
    assert.equal((await call('list_tasks', {})).tasks[0].status, 'rejected');
  });

  test('failed', async () => {
    // A handler that throws leaves no result; an application that settles its tasks itself can.
    const registry = createInMemoryTaskRegistry();
    let ref;
    const taskRegistry = Object.assign(Object.create(registry), {
      create: async options => (ref = await registry.create(options)),
    });
    const { call, submit } = sellerOf(() => new Promise(() => {}), { taskRegistry });
    const task_id = await submit('request_proposals');
    assert.equal((await registry.fail(ref.taskId, ref, reported, declined())).outcome, 'applied');

    const poll = await call('get_task_status', { task_id, include_result: true });
    assertOutcome(poll, 'failed');
    assert.equal(poll.error.message, reported.message);
    const brief = await call('get_task_status', { task_id });
    assert.equal(brief.status, 'failed');
    assert.equal(brief.error.message, reported.message);
  });
});
