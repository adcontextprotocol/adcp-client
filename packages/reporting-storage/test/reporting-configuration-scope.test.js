'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { PostgresReportingLedgerStore, ReportingConfigurationCommitUnknownError } = require('../dist/postgres.js');
const { redactedReportingSourceRequestV1 } = require('@adcp/sdk/reporting/source');

function configuration(id = 'configuration', family = 'family') {
  const request = redactedReportingSourceRequestV1();
  return {
    configurationId: id,
    account: { account_id: 'account' },
    sourceScope: request.sourceScope,
    delivery_config_id: family,
    delivery_config_version: 1,
    offeringId: 'offering',
    report_definition_id: request.report_definition_id,
    feedPurpose: 'analytics',
    requiredFinality: 'snapshot',
    requestedMetrics: request.requestedMetrics,
    requestedDimensions: request.requestedDimensions,
    constituents: request.coverage.constituents,
    mediaBuyIds: request.coverage.mediaBuyIds,
    sourceTimezone: 'UTC',
    schedule: {
      anchor: '2026-12-20T00:00:00.000Z',
      periodMilliseconds: 86_400_000,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 86_400_000,
    },
    sourceSettings: request.sourceSettings,
    contract: request.contract,
    installedAt: '2026-12-20T00:00:00.000Z',
    semanticFingerprint: id,
  };
}

function request(overrides = {}) {
  return { accountId: 'account', deliveryConfigIds: ['family'], deadline: new Date(Date.now() + 60_000), ...overrides };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function transport(options = {}) {
  const state = { calls: [], releases: [], connects: 0, durable: [], transaction: undefined };
  const response = (command, rows = [], rowCount = rows.length) => ({ command, rows: structuredClone(rows), rowCount });
  const evaluate = (sql, values = []) => {
    if (sql.includes('current_setting')) return response('SELECT', [{ lock_timeout: '5s', statement_timeout: '10s' }]);
    if (sql.includes('set_config')) return response('SELECT', [{}]);
    if (sql.includes('pg_advisory_unlock')) return response('SELECT', [{ unlocked: true }]);
    if (sql.includes('pg_advisory')) return response('SELECT', [{}]);
    if (sql.startsWith('BEGIN')) {
      state.transaction = structuredClone(state.durable);
      return response('BEGIN', [], null);
    }
    if (sql === 'COMMIT') {
      if (options.commitRollback) {
        state.transaction = undefined;
        return response('ROLLBACK', [], null);
      }
      state.durable = state.transaction;
      state.transaction = undefined;
      return response('COMMIT', [], null);
    }
    if (sql === 'ROLLBACK') {
      state.transaction = undefined;
      return response('ROLLBACK', [], null);
    }
    const rows = state.transaction ?? state.durable;
    if (sql.includes('MAX(delivery_config_version)')) {
      const matching = rows.filter(row => row.account_id === values[0] && row.delivery_config_id === values[1]);
      return response('SELECT', [
        { highest: matching.length ? Math.max(...matching.map(row => row.delivery_config_version)) : null },
      ]);
    }
    if (sql.startsWith('INSERT INTO adcp_reporting_configurations')) {
      const [id, account, family, version, fingerprint, data, history, planningEnd, subscription] = values;
      const conflict = rows.some(
        row =>
          row.configuration_id === id ||
          (row.account_id === account &&
            row.delivery_config_id === family &&
            row.delivery_config_version === version &&
            row.subscription_key === subscription)
      );
      if (conflict) return response('INSERT', [], 0);
      const record = {
        configuration_id: id,
        account_id: account,
        delivery_config_id: family,
        delivery_config_version: version,
        semantic_fingerprint: fingerprint,
        subscription_key: subscription,
        history_start: history,
        planning_end: planningEnd,
        created_at: '2026-12-24T00:00:00.123456Z',
        data: JSON.parse(data),
      };
      rows.push(record);
      return response('INSERT', [sql.endsWith('RETURNING data') ? { data: record.data } : record], 1);
    }
    if (sql.includes('delivery_config_id = ANY')) {
      return response(
        'SELECT',
        rows.filter(row => row.account_id === values[0] && values[1].includes(row.delivery_config_id))
      );
    }
    if (sql.includes('delivery_config_version = $3')) {
      const matching = rows.filter(
        row =>
          row.account_id === values[0] &&
          row.delivery_config_id === values[1] &&
          row.delivery_config_version === values[2] &&
          row.subscription_key === values[3]
      );
      return response('SELECT', sql.startsWith('SELECT data ') ? matching.map(row => ({ data: row.data })) : matching);
    }
    if (sql.includes('ORDER BY created_at, configuration_id')) {
      return response(
        'SELECT',
        rows.filter(row => values[0] === null || row.account_id === values[0]).map(row => ({ data: row.data }))
      );
    }
    throw new Error(`Unexpected configuration transport query: ${sql}`);
  };
  const client = {
    async query(sql, values) {
      state.calls.push({ sql, values: structuredClone(values) });
      await options.beforeQuery?.(sql, values, state);
      const result = evaluate(sql, values);
      return options.afterQuery ? options.afterQuery(sql, values, result, state) : result;
    },
    release(error) {
      state.releases.push(error);
      if (options.releaseError) throw options.releaseError;
    },
  };
  const pool = {
    async connect() {
      state.connects++;
      await options.connectGate?.promise;
      return client;
    },
    query(...args) {
      if (options.allowPoolQuery) return client.query(...args);
      throw new Error('Scope escaped to pool.query');
    },
  };
  state.store = new PostgresReportingLedgerStore(pool, { acknowledgeIsolatedDatabase: true });
  return state;
}

const validate = async () => undefined;
const committed = state => state.calls.some(call => call.sql === 'COMMIT');

describe('inactive configuration transaction scope', () => {
  test('uses one client, locks sorted families before rows and retains exact detached replay effects', async () => {
    const state = transport();
    const input = configuration();
    let workHandle;
    let validatorHandle;
    const result = await state.store.withConfigurationScope(
      request({ deliveryConfigIds: ['z', 'family'] }),
      async scope => {
        workHandle = scope;
        const pending = scope.putConfiguration(input);
        input.sourceScope.changed = true;
        const first = await pending;
        assert.equal(first.record.data.sourceScope.changed, undefined);
        const replay = await scope.putConfiguration(configuration());
        assert.equal(replay.inserted, false);
        assert.equal(replay.record.created_at, '2026-12-24T00:00:00.123456Z');
        assert.throws(() => {
          replay.record.data.offeringId = 'changed';
        }, TypeError);
        return 'committed value';
      },
      async (reader, effects) => {
        validatorHandle = reader;
        assert.deepEqual(Object.keys(reader), ['listConfigurations']);
        assert.equal(effects.records.length, 1);
        assert.deepEqual(await reader.listConfigurations(), effects.records);
        assert.throws(() => effects.records.push(effects.records[0]), TypeError);
      }
    );
    assert.equal(result.outcome, 'committed');
    assert.equal(result.value, 'committed value');
    assert.equal(result.cleanup.outcome, 'released');
    assert.equal(result.effects.records.length, 1);
    assert.equal(state.connects, 1);
    const account = state.calls.findIndex(call => call.sql.includes('pg_advisory_lock('));
    const begin = state.calls.findIndex(call => call.sql === 'BEGIN');
    const familyCalls = state.calls.filter(call => call.sql.includes('pg_advisory_xact_lock'));
    assert.ok(account < begin);
    assert.deepEqual(
      familyCalls.map(call => call.values[0]),
      ['adcp-reporting-config:account:family', 'adcp-reporting-config:account:z']
    );
    assert.ok(
      state.calls.findIndex(call => call.sql.includes('FOR UPDATE')) >
        state.calls.findLastIndex(call => call.sql.includes('pg_advisory_xact_lock'))
    );
    const before = state.calls.length;
    await assert.rejects(workHandle.putConfiguration(configuration()), /expired/);
    await assert.rejects(validatorHandle.listConfigurations(), /expired/);
    assert.equal(state.calls.length, before);
    assert.deepEqual(state.releases, [undefined]);
    assert.deepEqual(state.calls.at(-1).values, ['5s', '10s']);
  });

  test('drains ignored successful operations before validation and commit', async () => {
    const state = transport();
    const result = await state.store.withConfigurationScope(
      request(),
      async scope => {
        scope.putConfiguration(configuration());
        return 7;
      },
      async (_reader, effects) => assert.equal(effects.records.length, 1)
    );
    assert.equal(result.value, 7);
    assert.equal(state.durable.length, 1);
  });

  test('replays immutable configuration content after trusted planning metadata is recorded', async () => {
    const state = transport();
    await state.store.withConfigurationScope(request(), scope => scope.putConfiguration(configuration()), validate);
    state.durable[0].planning_end = '2026-12-25T00:00:00.000000Z';
    state.durable[0].data.planningEnd = '2026-12-25T00:00:00.000Z';

    const replay = await state.store.withConfigurationScope(
      request(),
      scope => scope.putConfiguration(configuration()),
      validate
    );
    assert.equal(replay.value.inserted, false);
    assert.equal(replay.value.record.data.planningEnd, '2026-12-25T00:00:00.000Z');
    assert.equal(replay.value.record.semantic_fingerprint, configuration().semanticFingerprint);
  });

  for (const field of ['historyStart', 'historyStartOrdinal', 'planningEnd', 'subscription', 'owedSet']) {
    test(`refuses explicitly present undefined ${field} and poisons caught failures`, async () => {
      const state = transport();
      await assert.rejects(
        state.store.withConfigurationScope(
          request(),
          async scope => {
            await assert.rejects(scope.putConfiguration({ ...configuration(), [field]: undefined }), /excludes/);
          },
          validate
        ),
        /excludes/
      );
      assert.equal(committed(state), false);
      assert.equal(
        state.calls.some(call => call.sql.startsWith('INSERT')),
        false
      );
    });
  }

  test('refuses other accounts, families, nested scopes and ignored SQL failures', async () => {
    for (const input of [configuration('other', 'other'), { ...configuration(), account: { account_id: 'other' } }]) {
      const state = transport();
      await assert.rejects(
        state.store.withConfigurationScope(
          request(),
          async scope => {
            scope.putConfiguration(input);
          },
          validate
        ),
        /outside/
      );
      assert.equal(committed(state), false);
    }
    const nested = transport();
    await assert.rejects(
      nested.store.withConfigurationScope(
        request(),
        async () => {
          await assert.rejects(
            nested.store.withConfigurationScope(request(), async () => undefined, validate),
            /Nested/
          );
        },
        validate
      ),
      /Nested/
    );
    assert.equal(nested.connects, 1);
    const failed = transport({
      beforeQuery: sql => {
        if (sql.startsWith('INSERT')) throw new Error('insert failed');
      },
    });
    await assert.rejects(
      failed.store.withConfigurationScope(
        request(),
        async scope => {
          scope.putConfiguration(configuration());
        },
        validate
      ),
      /insert failed/
    );
    assert.equal(committed(failed), false);
  });

  test('seals work before validation and poisons ignored validation reads', async () => {
    const state = transport();
    let escaped;
    await assert.rejects(
      state.store.withConfigurationScope(
        request(),
        async scope => {
          escaped = scope;
        },
        async () => {
          await assert.rejects(escaped.putConfiguration(configuration()), /expired/);
        }
      ),
      /expired/
    );
    assert.equal(committed(state), false);
    let validating = false;
    const failed = transport({
      beforeQuery: sql => {
        if (validating && sql.includes('FOR UPDATE')) throw new Error('validator read failed');
      },
    });
    await assert.rejects(
      failed.store.withConfigurationScope(
        request(),
        async () => undefined,
        async reader => {
          validating = true;
          reader.listConfigurations();
        }
      ),
      /validator read failed/
    );
    assert.equal(committed(failed), false);
  });

  test('compares every complete effect again after final validation', async () => {
    const state = transport();
    await assert.rejects(
      state.store.withConfigurationScope(
        request(),
        scope => scope.putConfiguration(configuration()),
        async () => {
          state.transaction[0].data.offeringId = 'changed despite equal fingerprint';
        }
      ),
      /complete effect evidence changed/
    );
    assert.equal(state.durable.length, 0);
  });

  test('drains admitted SQL on callback rejection before rollback', async () => {
    const started = deferred();
    const finish = deferred();
    const state = transport({
      beforeQuery: async sql => {
        if (sql.startsWith('INSERT')) {
          started.resolve();
          await finish.promise;
        }
      },
    });
    const run = state.store.withConfigurationScope(
      request(),
      async scope => {
        scope.putConfiguration(configuration());
        await started.promise;
        throw new Error('callback failed');
      },
      validate
    );
    const refusal = assert.rejects(run, /callback failed/);
    await started.promise;
    assert.equal(
      state.calls.some(call => call.sql === 'ROLLBACK'),
      false
    );
    assert.equal(state.releases.length, 0);
    finish.resolve();
    await refusal;
    assert.equal(committed(state), false);
    assert.equal(state.durable.length, 0);
  });

  test('refuses missing driver evidence before callback writes', async () => {
    const state = transport({
      afterQuery: (_sql, _values, result) => ({ rows: result.rows, rowCount: result.rowCount }),
    });
    let invoked = false;
    await assert.rejects(
      state.store.withConfigurationScope(
        request(),
        async () => {
          invoked = true;
        },
        validate
      ),
      /command-completion/
    );
    assert.equal(invoked, false);
    assert.equal(
      state.calls.some(call => call.sql.startsWith('INSERT')),
      false
    );
  });

  test('keeps standalone adapters without command tags and their return shape supported', async () => {
    const state = transport({
      allowPoolQuery: true,
      afterQuery: (_sql, _values, result) => ({ rows: result.rows, rowCount: result.rowCount }),
    });
    const inserted = await state.store.putConfiguration(configuration());
    assert.deepEqual(Object.keys(inserted).sort(), ['inserted', 'value']);
    const replay = await state.store.putConfiguration({
      ...configuration(),
      offeringId: 'different standalone content',
    });
    assert.equal(replay.inserted, false);
    assert.equal(replay.value.offeringId, 'offering');
    assert.deepEqual(await state.store.listConfigurations('account'), [configuration()]);
  });

  test('preserves callback class identity and prototype only after acknowledged commit', async () => {
    class CallbackValue {
      #label;

      constructor(label) {
        this.#label = label;
      }

      label() {
        return this.#label;
      }
    }

    const value = new CallbackValue('committed value');
    const commitSent = deferred();
    const acknowledgement = deferred();
    const state = transport({
      afterQuery: async (sql, _values, result) => {
        if (sql === 'COMMIT') {
          commitSent.resolve();
          await acknowledgement.promise;
        }
        return result;
      },
    });
    let exposed = false;
    const run = state.store
      .withConfigurationScope(
        request(),
        async scope => {
          await scope.putConfiguration(configuration());
          return value;
        },
        validate
      )
      .then(result => {
        exposed = true;
        return result;
      });
    await commitSent.promise;
    assert.equal(exposed, false);
    acknowledgement.resolve();
    const result = await run;
    assert.equal(result.outcome, 'committed');
    assert.equal(result.value, value);
    assert.ok(result.value instanceof CallbackValue);
    assert.equal(result.value.label(), 'committed value');
    assert.equal(Object.isFrozen(result.value), false);
  });

  test('preserves callback function identity and callable behavior after acknowledged commit', async () => {
    const state = transport();
    const value = label => `committed ${label}`;
    const result = await state.store.withConfigurationScope(
      request(),
      async scope => {
        await scope.putConfiguration(configuration());
        return value;
      },
      validate
    );
    assert.equal(result.outcome, 'committed');
    assert.equal(result.value, value);
    assert.equal(result.value('value'), 'committed value');
    assert.equal(state.durable.length, 1);
  });

  test('does not expose a callback function when final validation refuses commit', async () => {
    const state = transport();
    const value = () => 'provisional';
    const refusal = new Error('final validation refused');
    await assert.rejects(
      state.store.withConfigurationScope(
        request(),
        async scope => {
          await scope.putConfiguration(configuration());
          return value;
        },
        async () => {
          throw refusal;
        }
      ),
      error => {
        assert.equal(error, refusal);
        assert.equal('value' in error, false);
        return true;
      }
    );
    assert.equal(committed(state), false);
    assert.equal(state.durable.length, 0);
  });

  test('retains the original failure and discards when rollback cannot be confirmed', async () => {
    const original = new Error('work refused');
    const state = transport({
      afterQuery: (sql, _values, result) => {
        if (sql === 'ROLLBACK') throw new Error('rollback acknowledgement lost');
        return result;
      },
    });
    await assert.rejects(
      state.store.withConfigurationScope(
        request(),
        async () => {
          throw original;
        },
        validate
      ),
      error => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.cause, original);
        assert.ok(error.errors.includes(original));
        return true;
      }
    );
    assert.ok(state.releases[0] instanceof Error);
    assert.equal(committed(state), false);
  });

  test('rejects invalid fixed sets before checkout and aborts before acquisition', async () => {
    for (const change of [{ deliveryConfigIds: [] }, { deliveryConfigIds: ['family', 'family'] }, { accountId: '' }]) {
      const state = transport();
      await assert.rejects(state.store.withConfigurationScope(request(change), async () => undefined, validate));
      assert.equal(state.connects, 0);
    }
    const controller = new AbortController();
    controller.abort();
    const state = transport();
    await assert.rejects(
      state.store.withConfigurationScope(request({ signal: controller.signal }), async () => undefined, validate),
      /aborted/
    );
    assert.equal(state.connects, 0);
  });

  test('bounds account-lock acquisition without beginning or returning an uncertain connection healthy', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const started = deferred();
    const finish = deferred();
    const state = transport({
      beforeQuery: async sql => {
        if (sql.includes('pg_advisory_lock(')) {
          started.resolve();
          await finish.promise;
        }
      },
    });
    const run = state.store.withConfigurationScope(
      request({ deadline: new Date(Date.now() + 100) }),
      async () => {
        assert.fail('work ran before the account lock was acknowledged');
      },
      validate
    );
    const refusal = assert.rejects(run);
    await started.promise;
    const timeout = state.calls.find(call => call.sql.includes("set_config('lock_timeout'"));
    assert.ok(Number.parseInt(timeout.values[0]) > 0 && Number.parseInt(timeout.values[0]) <= 100);
    t.mock.timers.tick(101);
    await refusal;
    assert.equal(
      state.calls.some(call => call.sql === 'BEGIN'),
      false
    );
    assert.equal(state.releases.length, 0);
    finish.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(state.releases[0] instanceof Error);
  });

  for (const outcome of ['missing', 'lost', 'rollback']) {
    test(`classifies ${outcome} COMMIT evidence without returning the provisional value`, async () => {
      const state = transport({
        commitRollback: outcome === 'rollback',
        afterQuery: (sql, _values, result) => {
          if (sql !== 'COMMIT') return result;
          if (outcome === 'lost') throw new Error('connection lost after COMMIT');
          if (outcome === 'rollback') return result;
          return { rows: [], rowCount: null };
        },
      });
      await assert.rejects(
        state.store.withConfigurationScope(
          request(),
          async scope => {
            await scope.putConfiguration(configuration());
            return () => 'provisional';
          },
          validate
        ),
        error => {
          assert.equal('value' in error, false);
          if (outcome === 'rollback') {
            assert.equal(error instanceof ReportingConfigurationCommitUnknownError, false);
            assert.match(error.message, /rolled back/);
          } else {
            assert.ok(error instanceof ReportingConfigurationCommitUnknownError);
            assert.equal(error.outcome, 'unknown');
            assert.equal(error.effects.records.length, 1);
            assert.ok(Object.isFrozen(error.effects.records[0].data));
            assert.equal(
              state.calls.some(call => call.sql === 'ROLLBACK'),
              false
            );
            assert.ok(state.releases[0] instanceof Error);
          }
          return true;
        }
      );
      assert.equal(committed(state), true);
    });
  }

  for (const fault of ['unlock-false', 'unlock-throw', 'reset', 'release']) {
    test(`keeps acknowledged commit committed when ${fault} cleanup fails`, async () => {
      const state = transport({
        releaseError: fault === 'release' ? new Error('release failed') : undefined,
        afterQuery: (sql, values, result) => {
          if (sql.includes('pg_advisory_unlock') && fault === 'unlock-false')
            return { ...result, rows: [{ unlocked: false }] };
          if (sql.includes('pg_advisory_unlock') && fault === 'unlock-throw') throw new Error('unlock failed');
          if (sql.includes('set_config') && values.length === 2 && fault === 'reset') throw new Error('reset failed');
          return result;
        },
      });
      const value = () => 'durable';
      const result = await state.store.withConfigurationScope(
        request(),
        async scope => {
          await scope.putConfiguration(configuration());
          return value;
        },
        validate
      );
      assert.equal(result.outcome, 'committed');
      assert.equal(result.value, value);
      assert.equal(result.value(), 'durable');
      assert.equal(result.cleanup.outcome, 'failed');
      assert.equal(result.cleanup.connectionDiscardRequested, true);
      assert.equal(
        state.calls.some(call => call.sql === 'ROLLBACK'),
        false
      );
    });
  }

  test('seals on abort during SQL and quarantines until the issued query settles', async () => {
    const started = deferred();
    const finish = deferred();
    const controller = new AbortController();
    const state = transport({
      beforeQuery: async sql => {
        if (sql.startsWith('INSERT')) {
          started.resolve();
          await finish.promise;
        }
      },
    });
    let escaped;
    const run = state.store.withConfigurationScope(
      request({ signal: controller.signal }),
      async scope => {
        escaped = scope;
        await scope.putConfiguration(configuration());
      },
      validate
    );
    const refused = assert.rejects(run);
    await started.promise;
    controller.abort();
    await refused;
    assert.equal(state.releases.length, 0);
    await assert.rejects(escaped.listConfigurations(), /expired/);
    finish.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(state.releases[0] instanceof Error);
    assert.equal(committed(state), false);
  });

  test('bounds an unresponsive COMMIT and preserves all inserted and replayed effects', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const started = deferred();
    const finish = deferred();
    let delayCommit = false;
    const state = transport({
      afterQuery: async (sql, _values, result) => {
        if (sql === 'COMMIT' && delayCommit) {
          started.resolve();
          await finish.promise;
        }
        return result;
      },
    });
    await state.store.withConfigurationScope(request(), scope => scope.putConfiguration(configuration()), validate);
    state.releases.length = 0;
    delayCommit = true;
    const run = state.store.withConfigurationScope(
      request({ deliveryConfigIds: ['family', 'second'], deadline: new Date(Date.now() + 100) }),
      async scope => {
        await scope.putConfiguration(configuration());
        await scope.putConfiguration(configuration('second', 'second'));
        return 'must remain private';
      },
      validate
    );
    const refusal = assert.rejects(run, error => {
      assert.ok(error instanceof ReportingConfigurationCommitUnknownError);
      assert.equal(error.effects.records.length, 2);
      assert.equal('value' in error, false);
      return true;
    });
    await started.promise;
    t.mock.timers.tick(101);
    await refusal;
    assert.equal(state.releases.length, 0);
    finish.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(state.releases[0] instanceof Error);
  });

  test('preserves unknown COMMIT on abort and keeps an acknowledged commit during later abort', async () => {
    const started = deferred();
    const finish = deferred();
    const controller = new AbortController();
    const state = transport({
      afterQuery: async (sql, _values, result) => {
        if (sql === 'COMMIT') {
          started.resolve();
          await finish.promise;
        }
        return result;
      },
    });
    const run = state.store.withConfigurationScope(
      request({ signal: controller.signal }),
      scope => scope.putConfiguration(configuration()),
      validate
    );
    const refusal = assert.rejects(run, ReportingConfigurationCommitUnknownError);
    await started.promise;
    controller.abort();
    await refusal;
    assert.equal(state.releases.length, 0);
    finish.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(state.releases[0] instanceof Error);
    const laterAbort = new AbortController();
    const acknowledged = transport({
      beforeQuery: sql => {
        if (sql.includes('pg_advisory_unlock')) laterAbort.abort();
      },
    });
    const result = await acknowledged.store.withConfigurationScope(
      request({ signal: laterAbort.signal }),
      async () => 'committed',
      validate
    );
    assert.equal(result.outcome, 'committed');
    assert.equal(result.value, 'committed');
    assert.equal(
      acknowledged.calls.some(call => call.sql === 'ROLLBACK'),
      false
    );
  });

  test('discards a connection arriving after an aborted checkout without issuing SQL', async () => {
    const gate = deferred();
    const controller = new AbortController();
    const state = transport({ connectGate: gate });
    const run = state.store.withConfigurationScope(
      request({ signal: controller.signal }),
      async () => undefined,
      validate
    );
    const refused = assert.rejects(run, /aborted/);
    controller.abort();
    await refused;
    gate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.calls.length, 0);
    assert.ok(state.releases[0] instanceof Error);
  });

  test('caller transaction locks every account before sorted families without owning transaction boundaries', async () => {
    const state = transport();
    const calls = [];
    const transaction = {
      async query(sql, values) {
        calls.push({ sql, values });
        if (sql.includes("current_setting('transaction_isolation')")) {
          return { command: 'SELECT', rows: [{ transaction_isolation: 'read committed' }], rowCount: 1 };
        }
        return { command: sql.split(' ')[0], rows: [], rowCount: 0 };
      },
    };
    await state.store.withCallerConfigurationTransaction(
      transaction,
      {
        accounts: [
          { accountId: 'account-z', deliveryConfigIds: ['family-z', 'family-a'] },
          { accountId: 'account-a', deliveryConfigIds: ['family-b'] },
        ],
      },
      async () => undefined
    );
    assert.deepEqual(
      calls.filter(call => call.sql.includes('pg_advisory_xact_lock')).map(call => call.values[0]),
      [
        'adcp-reporting-account:account-a',
        'adcp-reporting-account:account-z',
        'adcp-reporting-config:account-a:family-b',
        'adcp-reporting-config:account-z:family-a',
        'adcp-reporting-config:account-z:family-z',
      ]
    );
    assert.equal(
      calls.some(call => /^(BEGIN|COMMIT|ROLLBACK)$/.test(call.sql)),
      false
    );
    assert.deepEqual(
      calls.slice(0, 2).map(call => call.sql),
      ['SAVEPOINT adcp_reporting_configuration_scope', 'RELEASE SAVEPOINT adcp_reporting_configuration_scope']
    );
  });

  test('dispatches one-shot and amendment planning operations by their declared method', async () => {
    const state = transport();
    const transaction = () => ({
      async query(sql) {
        if (sql.includes("current_setting('transaction_isolation')")) {
          return { command: 'SELECT', rows: [{ transaction_isolation: 'read committed' }], rowCount: 1 };
        }
        return { command: sql.split(' ')[0], rows: [], rowCount: 0 };
      },
    });
    const authorization = {
      accountId: 'account',
      projectionId: 'projection',
      fenceRevision: `sha256:${'1'.repeat(64)}`,
      configurationId: 'configuration',
      planningEnd: '2026-12-21T00:00:00.000Z',
    };
    await assert.rejects(
      state.store.withCallerConfigurationTransaction(
        transaction(),
        { accounts: [{ accountId: 'account', deliveryConfigIds: ['family'] }] },
        scope => scope.endConfigurationPlanning({ ...authorization, expectedPlanningEnd: null })
      ),
      /does not accept amendment expectations/
    );
    await assert.rejects(
      state.store.withCallerConfigurationTransaction(
        transaction(),
        { accounts: [{ accountId: 'account', deliveryConfigIds: ['family'] }] },
        scope =>
          scope.tightenConfigurationPlanning({
            ...authorization,
            expectedFamilyConfigurationId: 'configuration',
          })
      ),
      /requires expected generation and planning cap/
    );
  });
});
