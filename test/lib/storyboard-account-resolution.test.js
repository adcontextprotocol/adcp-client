/**
 * Resolving `fixtures.accounts` without a test controller: which account the
 * runner picks or opens, what each step then sends, and which steps skip.
 *
 * The guard that keeps requests on sandbox accounts has its own file,
 * storyboard-sandbox-account-guard.test.js.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { prepareStoryboardFixtures, runStoryboard, runStoryboardStep } = require('../../dist/lib/testing/index.js');
const { parseStoryboard } = require('../../dist/lib/testing/storyboard/index.js');
const {
  account,
  ACCOUNT_TOOLS,
  BASE_TOOLS,
  BRAND,
  CONTEXT_ACCOUNT,
  createSeller,
  ENDPOINT,
  findStep,
  HANDLE,
  OPERATOR,
  readStep,
  storyboard,
} = require('../helpers/account-resolution-seller.js');

const WITH_CONTROLLER = [...BASE_TOOLS, ...ACCOUNT_TOOLS, 'comply_test_controller'];

async function run(seller, doc = storyboard(), options = {}) {
  return runStoryboard(ENDPOINT, doc, { ...seller.options, ...options });
}

function resolution(result) {
  return result.fixture_resolutions.find(record => record.fixture_type === 'account');
}

function unsatisfied(result, seller) {
  assert.equal(resolution(result).status, 'unsatisfied');
  assert.equal(result.failed_count, 0);
  assert.deepEqual(result.coverage_gaps[0].fixtures[0].handle, HANDLE);
  assert.equal(seller.sent('get_media_buys').length, 0);
}

describe('discover', () => {
  test('selects a match on the second page and asks only for active sandbox accounts', async () => {
    const others = Array.from({ length: 3 }, (_, i) => account(`other_${i}`, { brand: { domain: 'other.example' } }));
    const seller = createSeller({ accounts: [...others, account('sb_1')], pageSize: 2 });
    const result = await run(seller);

    assert.equal(result.overall_passed, true);
    assert.deepEqual(resolution(result).seller_ids, { account_id: 'sb_1' });
    assert.deepEqual(resolution(result).excluded_accounts, { brand: 3 });
    assert.equal(seller.sent('list_accounts').length, 2);
    for (const { request } of seller.sent('list_accounts')) {
      assert.equal(request.sandbox, true);
      assert.equal(request.status, 'active');
    }
    assert.deepEqual(seller.sent('get_media_buys')[0].request.account, { account_id: 'sb_1' });
  });

  test('a seller that ignores the filters: only an active sandbox account counts', async () => {
    const { sandbox: _sandbox, ...unmarked } = account('unmarked');
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [
        account('a_production', { sandbox: false }),
        unmarked,
        account('b_suspended', { status: 'suspended' }),
        account('z_sandbox'),
      ],
    });
    const result = await run(seller, storyboard({ strategies: ['discover'] }));
    assert.deepEqual(resolution(result).seller_ids, { account_id: 'z_sandbox' });
  });

  test('several matches: takes the first by UTF-8 bytes', async () => {
    const seller = createSeller({ accounts: [account('b'), account('é'), account('B'), account('a')] });
    assert.deepEqual(resolution(await run(seller)).seller_ids, { account_id: 'B' });
  });

  test('no match is a coverage gap that names the counts, not a failure', async () => {
    const seller = createSeller({ ignoreFilters: true, accounts: [account('live', { sandbox: false })] });
    const result = await run(seller, storyboard({ strategies: ['discover'] }));
    unsatisfied(result, seller);
    assert.deepEqual(resolution(result).excluded_accounts, { not_sandbox: 1 });
    assert.doesNotMatch(JSON.stringify(result), /live/);
  });

  test('ACCOUNT_NOT_FOUND is an empty list', async () => {
    const seller = createSeller({
      handlers: { list_accounts: () => ({ adcp_error: { code: 'ACCOUNT_NOT_FOUND', message: 'none' } }) },
    });
    unsatisfied(await run(seller, storyboard({ strategies: ['discover'] })), seller);
  });

  test('ACCOUNT_NOT_FOUND on a later page is an error, not the end of the list', async () => {
    let pages = 0;
    const seller = createSeller({
      handlers: {
        list_accounts: () =>
          ++pages === 1
            ? {
                status: 'completed',
                accounts: [account('sb_1')],
                pagination: { has_more: true, cursor: '1' },
              }
            : { adcp_error: { code: 'ACCOUNT_NOT_FOUND', message: 'none' } },
      },
    });
    const result = await run(seller, storyboard({ strategies: ['discover'] }));
    assert.equal(resolution(result).status, 'failed');
    assert.equal(seller.sent('get_media_buys').length, 0);
  });

  test('a fixture never attempted still gets a record', async () => {
    const seller = createSeller();
    const doc = storyboard({ strategies: ['discover'] });
    doc.fixtures.accounts.push({
      account_id: 'second',
      fixture: { ...doc.fixtures.accounts[0].fixture, brand: { domain: 'second.example' } },
    });
    doc.account_resolution.push({ ...doc.account_resolution[0], handle: 'second' });
    doc.fixtures.products = [{ product_id: 'p1', fixture: { name: 'x' } }];
    doc.fixture_resolution = {
      products: [{ handle: 'p1', strategies: ['discover'], match: [{ path: '/name', operator: 'present' }] }],
    };
    const result = await run(seller, doc);
    assert.deepEqual(
      result.fixture_resolutions.map(record => [record.handle, record.status]),
      [
        [HANDLE, 'unsatisfied'],
        ['second', 'unsatisfied'],
        ['p1', 'unsatisfied'],
      ]
    );
    assert.equal(result.failed_count, 0);
  });

  test('brand: accepts no brand or a shared scope, rejects an account dedicated to another brand', async () => {
    const other = { domain: 'other.example' };
    const { brand: _brand, ...unbranded } = account('unbranded');
    const cases = [
      [unbranded, true],
      [account('operator_wide', { brand: other, account_scope: 'operator' }), true],
      [account('agent_wide', { brand: other, account_scope: 'agent' }), true],
      [account('dedicated', { brand: other, account_scope: 'brand' }), false],
      [account('no_scope', { brand: other }), false],
    ];
    for (const [candidate, accepted] of cases) {
      const seller = createSeller({ accounts: [candidate] });
      const record = resolution(await run(seller, storyboard({ strategies: ['discover'] })));
      assert.equal(record.status, accepted ? 'resolved' : 'unsatisfied', candidate.account_id);
      if (!accepted) assert.deepEqual(record.excluded_accounts, { brand: 1 });
    }
  });

  test('rejects a different operator, currency or timezone, and applies match', async () => {
    const cases = [
      [{ operator: 'someone-else.example' }, {}, 'operator'],
      [{ currency: 'EUR' }, { currency: 'USD' }, 'currency'],
      [{ timezone: 'Europe/Paris' }, { timezone: 'UTC' }, 'timezone'],
    ];
    for (const [fields, fixture, reason] of cases) {
      const seller = createSeller({ accounts: [account('sb', fields)] });
      const record = resolution(await run(seller, storyboard({ strategies: ['discover'], fixture })));
      assert.deepEqual(record.excluded_accounts, { [reason]: 1 });
    }
    const match = [
      { path: '/sandbox', operator: 'equals', value: true },
      { path: '/billing', operator: 'equals', value: 'agent' },
    ];
    const seller = createSeller({ accounts: [account('sb')] });
    const record = resolution(await run(seller, storyboard({ strategies: ['discover'], match })));
    assert.deepEqual(record.excluded_accounts, { match: 1 });
  });

  test('is unavailable without list_accounts or without account.sandbox: true', async () => {
    for (const config of [{ tools: BASE_TOOLS }, { accountCapabilities: { sandbox: false } }]) {
      const seller = createSeller({ accounts: [account('sb')], ...config });
      const result = await run(seller, storyboard({ strategies: ['discover'] }));
      assert.equal(seller.sent('list_accounts').length, 0);
      assert.equal(seller.sent('get_media_buys').length, 0);
      assert.equal(result.failed_count, 0);
    }
  });

  test('a broken page fails resolution instead of looking like no match', async () => {
    const seller = createSeller({
      handlers: {
        list_accounts: () => ({ status: 'completed', accounts: [account('sb')], pagination: { has_more: true } }),
      },
    });
    const result = await run(seller);
    assert.equal(resolution(result).status, 'failed');
    assert.equal(result.overall_passed, false);
    assert.equal(seller.sent('sync_accounts').length, 0);
    assert.equal(seller.sent('get_media_buys').length, 0);
  });
});

describe('construct', () => {
  test('opens one sandbox account, confirms it, and a rerun gets the same one', async () => {
    const seller = createSeller();
    const doc = storyboard({ strategies: ['construct'] });
    const first = await run(seller, doc);
    const second = await run(seller, doc);

    assert.equal(first.overall_passed, true);
    assert.deepEqual(resolution(first).seller_ids, resolution(second).seller_ids);
    assert.equal(seller.state.accounts.length, 1);
    const [{ request }] = seller.sent('sync_accounts');
    assert.equal(request.accounts.length, 1);
    assert.equal(request.accounts[0].sandbox, true);
    assert.equal(request.delete_missing, undefined);
    assert.deepEqual(seller.sent('list_accounts')[0].request.account, {
      account_id: resolution(first).seller_ids.account_id,
    });
  });

  test('pending and unsupported provisioning are coverage gaps', async () => {
    const row = extra => ({
      status: 'completed',
      accounts: [{ brand: BRAND, operator: OPERATOR, billing: 'operator', sandbox: true, ...extra }],
    });
    const cases = [
      () => row({ account_id: 'waiting', action: 'created', status: 'pending_approval' }),
      () =>
        row({
          action: 'failed',
          status: 'rejected',
          errors: [{ code: 'UNSUPPORTED_PROVISIONING', message: 'ask us' }],
        }),
      () => ({ adcp_error: { code: 'PERMISSION_DENIED', message: 'no' } }),
    ];
    for (const sync_accounts of cases) {
      const seller = createSeller({ handlers: { sync_accounts } });
      const result = await run(seller, storyboard({ strategies: ['construct'] }));
      unsatisfied(result, seller);
      assert.deepEqual(result.notices, []);
    }
  });

  test('is not attempted when the seller says it cannot open the account', async () => {
    for (const accountCapabilities of [
      { require_operator_auth: true },
      { supported_billing: ['agent'] },
      { sandbox: false },
    ]) {
      const seller = createSeller({ accountCapabilities });
      await run(seller, storyboard({ strategies: ['construct'] }));
      assert.equal(seller.sent('sync_accounts').length, 0, JSON.stringify(accountCapabilities));
    }
  });

  test('every way a production account may have been opened is reported in the run summary', async () => {
    const response = extra => ({
      status: 'completed',
      accounts: [
        {
          account_id: 'maybe_live',
          brand: BRAND,
          operator: OPERATOR,
          billing: 'operator',
          action: 'created',
          status: 'active',
          ...extra,
        },
      ],
    });
    const cases = {
      'no sandbox flag': { sync_accounts: () => response({}) },
      'sandbox: false': { sync_accounts: () => response({ sandbox: false }) },
      'list_accounts does not confirm it': { sync_accounts: () => response({ sandbox: true }) },
      'no response': {
        sync_accounts: () => {
          throw new Error('connection reset');
        },
      },
    };
    for (const [name, handlers] of Object.entries(cases)) {
      const seller = createSeller({ handlers });
      const result = await run(seller, storyboard({ strategies: ['construct'] }));
      assert.equal(result.overall_passed, false, name);
      assert.equal(resolution(result).status, 'failed', name);
      assert.equal(seller.sent('get_media_buys').length, 0, name);
      const notices = result.notices.filter(notice => notice.code === 'production_account_may_have_been_opened');
      assert.equal(notices.length, 1, name);
      if (name === 'no response') {
        assert.match(notices[0].message, new RegExp(HANDLE), name);
      } else {
        assert.match(notices[0].message, /maybe_live/, name);
      }
    }
  });

  test('an account opened as sandbox that list_accounts calls production is reported', async () => {
    const seller = createSeller({
      handlers: {
        list_accounts: () => ({
          status: 'completed',
          accounts: [account('maybe_live', { sandbox: false })],
          pagination: { has_more: false },
        }),
        sync_accounts: () => ({
          status: 'completed',
          accounts: [
            {
              account_id: 'maybe_live',
              brand: BRAND,
              operator: OPERATOR,
              billing: 'operator',
              action: 'created',
              status: 'active',
              sandbox: true,
            },
          ],
        }),
      },
    });
    const result = await run(seller, storyboard({ strategies: ['construct'] }));
    assert.equal(resolution(result).status, 'failed');
    assert.equal(seller.sent('get_media_buys').length, 0);
    assert.deepEqual(
      result.notices.map(notice => [notice.code, notice.subject]),
      [['production_account_may_have_been_opened', 'maybe_live']]
    );
  });

  test('every account in a response with more rows than were asked for is reported', async () => {
    const opened = account_id => ({
      account_id,
      brand: BRAND,
      operator: OPERATOR,
      billing: 'operator',
      action: 'created',
      status: 'active',
      sandbox: true,
    });
    const seller = createSeller({
      handlers: {
        sync_accounts: () => ({ status: 'completed', accounts: [opened('maybe_live'), opened('other_live')] }),
      },
    });
    const result = await run(seller, storyboard({ strategies: ['construct'] }));
    assert.equal(seller.sent('get_media_buys').length, 0);
    const reported = JSON.stringify(result.notices);
    assert.match(reported, /maybe_live/);
    assert.match(reported, /other_live/);
  });

  test('retries reuse the idempotency key', async () => {
    let attempts = 0;
    const seller = createSeller({
      handlers: {
        sync_accounts: (request, { defaults }) => {
          if (++attempts === 1) throw new Error('connection reset');
          return defaults.sync_accounts(request);
        },
      },
    });
    await run(seller, storyboard({ strategies: ['construct'] }));
    const keys = new Set(seller.sent('sync_accounts').map(call => call.request.idempotency_key));
    assert.equal(keys.size, 1);
  });
});

describe('requests', () => {
  test('replaces natural-key and handle references whole, and keeps the authored brand', async () => {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const authoredBrand = { domain: 'acmeoutdoor.example', brand_id: 'trail' };
    const steps = [
      readStep({ id: 'natural', sample_request: { account: CONTEXT_ACCOUNT } }),
      readStep({ id: 'handle', sample_request: { account: { account_id: HANDLE } } }),
      readStep({ id: 'inherited', sample_request: {} }),
      {
        id: 'buy',
        title: 'Buy',
        task: 'create_media_buy',
        stateful: false,
        sample_request: {
          account: CONTEXT_ACCOUNT,
          brand: authoredBrand,
          start_time: 'asap',
          end_time: '2027-12-31T00:00:00Z',
          packages: [{ product_id: 'p', pricing_option_id: 'o', budget: 100 }],
        },
      },
    ];
    await run(seller, storyboard({ steps }), { brand: { domain: 'the-runs-own-brand.example' } });

    for (const { request } of seller.sent('get_media_buys')) assert.deepEqual(request.account, { account_id: 'sb_1' });
    assert.equal(seller.sent('get_media_buys').length, 3);
    const [{ request }] = seller.sent('create_media_buy');
    assert.deepEqual(request.account, { account_id: 'sb_1' });
    assert.deepEqual(request.brand, authoredBrand);
    assert.doesNotMatch(JSON.stringify(seller.calls), /the-runs-own-brand/);
  });

  test('moves the brand of a replaced reference to the root where the tool needs one', async () => {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const steps = [
      {
        id: 'products',
        title: 'Products',
        task: 'get_products',
        stateful: false,
        sample_request: {
          buying_mode: 'brief',
          brief: 'x',
          account: { ...CONTEXT_ACCOUNT, brand: { ...BRAND, countries: ['US'] } },
        },
      },
    ];
    await run(seller, storyboard({ steps, fixture: { brand: { ...BRAND, countries: ['US'] } } }));
    const { request } = seller.sent('get_products').at(-1);
    assert.deepEqual(request.account, { account_id: 'sb_1' });
    assert.deepEqual(request.brand, BRAND);
  });

  test('controller calls carry the resolved account with sandbox: true', async () => {
    const seller = createSeller({ accounts: [account('sb_1')], tools: WITH_CONTROLLER });
    const force = (id, extra) => ({
      id,
      title: id,
      task: 'comply_test_controller',
      requires_tool: 'comply_test_controller',
      stateful: false,
      sample_request: {
        scenario: 'force_account_status',
        params: { account_id: HANDLE, status: 'suspended' },
        ...extra,
      },
    });
    await run(seller, storyboard({ steps: [force('scoped', { account: CONTEXT_ACCOUNT }), force('bare', {})] }));
    const [scoped, bare] = seller
      .sent('comply_test_controller')
      .map(call => call.request)
      .filter(request => request.scenario === 'force_account_status');
    assert.deepEqual(scoped.account, { account_id: 'sb_1', sandbox: true });
    assert.equal(scoped.params.account_id, 'sb_1');
    assert.deepEqual(bare.account, { sandbox: true });
  });

  test('after seed, references go out as authored', async () => {
    const seller = createSeller({ tools: WITH_CONTROLLER });
    const result = await run(seller, storyboard({ strategies: ['seed', 'discover'] }));
    assert.equal(resolution(result).strategy, 'seed');
    assert.equal(seller.sent('list_accounts').length, 0);
    assert.deepEqual(seller.sent('get_media_buys')[0].request.account, CONTEXT_ACCOUNT);
  });
});

describe('without a test controller', () => {
  const forced = {
    id: 'force',
    title: 'Force',
    task: 'comply_test_controller',
    requires_tool: 'comply_test_controller',
    stateful: true,
    sample_request: { scenario: 'force_account_status', params: { account_id: HANDLE, status: 'suspended' } },
  };
  const phase = (id, steps, extra = {}) => ({ id, title: id, narrative: id, steps, ...extra });
  const read = id => readStep({ id, stateful: true });

  test('only the controller steps and the phases that depend on them skip', async () => {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const result = await run(
      seller,
      storyboard({
        phases: [
          phase('forced', [read('before'), forced, read('after')]),
          phase('next', [read('next_read')]),
          phase('dependent', [read('dependent_read')], { depends_on: ['forced'] }),
          phase('indirect', [read('indirect_read')], { depends_on: ['dependent'] }),
        ],
      })
    );
    assert.equal(result.overall_passed, true);
    assert.equal(result.failed_count, 0);
    for (const id of ['before', 'after', 'next_read']) {
      assert.equal(findStep(result, id).skipped, undefined, id);
      assert.equal(findStep(result, id).passed, true, id);
    }
    for (const id of ['force', 'dependent_read', 'indirect_read']) {
      assert.equal(findStep(result, id).skip_reason, 'missing_test_controller', id);
    }
    assert.equal(seller.sent('get_media_buys').length, 3);
  });

  test('a real failure still cascades', async () => {
    const seller = createSeller({
      accounts: [account('sb_1')],
      handlers: { get_media_buys: () => ({ adcp_error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }) },
    });
    const result = await run(
      seller,
      storyboard({ phases: [phase('first', [forced, read('fails')]), phase('second', [read('blocked')])] })
    );
    assert.equal(findStep(result, 'fails').passed, false);
    assert.equal(findStep(result, 'blocked').skip_reason, 'prerequisite_failed');
  });

  test('a storyboard that also requires the controller is skipped whole', async () => {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const result = await run(seller, storyboard({ requires: ['fixture_account_resolution_runner', 'controller'] }));
    assert.equal(result.skipped_count, 1);
    assert.equal(seller.sent().length, 0);
  });
});

describe('prepared fixtures', () => {
  test('a prepared account is reused by a run and by a single step', async () => {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const doc = storyboard();
    const prepared = await prepareStoryboardFixtures(ENDPOINT, doc, seller.options);
    assert.equal(prepared.disposition.status, 'resolved');
    seller.calls.length = 0;

    const options = {
      ...seller.options,
      prepared_fixtures: prepared,
      prepared_fixtures_authorizer: async () => ({ authorized: true }),
    };
    const result = await runStoryboard(ENDPOINT, doc, options);
    assert.equal(result.overall_passed, true);
    const step = await runStoryboardStep(ENDPOINT, doc, 'read_buys', options);
    assert.equal(step.passed, true);
    assert.equal(seller.sent('list_accounts').length, 0);
    for (const { request } of seller.sent('get_media_buys')) assert.deepEqual(request.account, { account_id: 'sb_1' });
  });

  test('a single step without prepared accounts does not contact the seller', async () => {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const step = await runStoryboardStep(ENDPOINT, storyboard(), 'read_buys', seller.options);
    assert.equal(step.skip_reason, 'requirement_unmet');
    assert.equal(step.skip.requirement, 'fixture_account_resolution_runner');
    assert.equal(seller.calls.length, 0);
  });
});

describe('declarations', () => {
  const invalid = [
    ['unknown handle', { account_resolution: [{ handle: 'nope', strategies: ['seed'] }] }, /no matching fixtures/],
    ['no requirement', { requires: ['real_wire'] }, /need requires/],
    ['controller first', { requires: ['controller', 'fixture_account_resolution_runner'] }, /must come before/],
    ['production fixture', { fixture: { sandbox: false } }, /sandbox: true/],
    ['construct first', { strategies: ['construct', 'discover'] }, /discover must come before/],
    ['match without sandbox', { match: [{ path: '/billing', operator: 'equals', value: 'x' }] }, /\/sandbox/],
    [
      'match on brand',
      {
        match: [
          { path: '/sandbox', operator: 'equals', value: true },
          { path: '/brand/domain', operator: 'equals', value: 'x' },
        ],
      },
      /must not name \/brand/,
    ],
  ];
  for (const [name, change, message] of invalid) {
    test(`rejects: ${name}`, () => {
      assert.throws(() => parseStoryboard(JSON.stringify(storyboard(change))), message);
    });
  }

  test('accepts match on a construct-only fixture, as the spec lint does', () => {
    const doc = storyboard({ strategies: ['construct'] });
    doc.account_resolution[0].match = [{ path: '/sandbox', operator: 'equals', value: true }];
    assert.equal(parseStoryboard(JSON.stringify(doc)).account_resolution[0].handle, HANDLE);
  });

  test('accepts a valid declaration', () => {
    assert.equal(parseStoryboard(JSON.stringify(storyboard())).account_resolution[0].handle, HANDLE);
  });
});
