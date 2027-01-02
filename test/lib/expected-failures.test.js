/**
 * The expected-failure gate: the list parser, the comparison, and the exit
 * codes of `adcp storyboard run --expected-failures FILE --min-passed N`.
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  complianceFailureKey,
  evaluateExpectedFailures,
  formatExpectedFailuresText,
  parseExpectedFailures,
} = require('../../dist/lib/testing/compliance/index.js');

const ROOT = path.resolve(__dirname, '../..');
const CLI = path.join(ROOT, 'bin/adcp.js');

const failure = (storyboard_id, step_id) => ({
  track: 'core',
  storyboard_id,
  step_id,
  reason: 'x',
  reason_kind: 'error',
});

function summary(overrides = {}) {
  const failures = overrides.failures ?? [failure('buy', 'cancel'), failure('page', 'second')];
  return {
    overall_status: failures.length > 0 ? 'failing' : 'passing',
    passed: 10,
    failed: failures.length,
    skipped: 0,
    ...overrides,
    failures,
  };
}

describe('parseExpectedFailures', () => {
  test('reads one key per line and ignores comments, blank lines and CRLF', () => {
    const text = '\uFEFF# header\r\n\r\nbuy/cancel   # issue #12\r\n  page/second\r\nsigned_requests/neg#1\n';
    assert.deepEqual(parseExpectedFailures(text), ['buy/cancel', 'page/second', 'signed_requests/neg#1']);
    assert.deepEqual(parseExpectedFailures('# none yet\n'), []);
  });

  test('accepts storyboard IDs that contain a slash', () => {
    assert.deepEqual(parseExpectedFailures('media_buy/cancel/step_1'), ['media_buy/cancel/step_1']);
  });

  test('names the line that is malformed or repeated', () => {
    assert.throws(
      () => parseExpectedFailures('buy/cancel\nbuy'),
      /line 2: expected "storyboard_id\/step_id", got "buy"/
    );
    assert.throws(() => parseExpectedFailures('buy/cancel because reasons'), /line 1/);
    assert.throws(() => parseExpectedFailures('/cancel'), /line 1/);
    assert.throws(() => parseExpectedFailures('buy/'), /line 1/);
    assert.throws(() => parseExpectedFailures('buy/cancel\n\nbuy/cancel'), /line 3: "buy\/cancel" is listed twice/);
  });
});

describe('evaluateExpectedFailures', () => {
  const listed = ['buy/cancel', 'page/second'];

  test('is met when exactly the listed steps fail', () => {
    const result = evaluateExpectedFailures(summary(), { expectedFailures: listed, minPassed: 10 });
    assert.equal(result.met, true);
    assert.deepEqual(result.expected, listed);
    assert.match(
      formatExpectedFailuresText(result),
      /^STORYBOARD-EXPECTATIONS met: 10 passed \(minimum 10\), 2 expected/
    );
  });

  test('is not met by a failure that is not listed', () => {
    const result = evaluateExpectedFailures(summary(), { expectedFailures: ['buy/cancel'] });
    assert.equal(result.met, false);
    assert.deepEqual(result.unexpected, ['page/second']);
    assert.match(formatExpectedFailuresText(result), /not met[\s\S]*not on the list:\n {4}\+ page\/second/);
  });

  test('is not met by a listed step that did not fail, even in a green run', () => {
    const result = evaluateExpectedFailures(summary({ failures: [] }), { expectedFailures: ['buy/cancel'] });
    assert.equal(result.met, false);
    assert.deepEqual(result.stale, ['buy/cancel']);
    assert.match(formatExpectedFailuresText(result), /did not happen[\s\S]*- buy\/cancel/);
  });

  test('is not met when too few steps pass, and never by a run that passed nothing', () => {
    assert.equal(evaluateExpectedFailures(summary(), { expectedFailures: listed, minPassed: 11 }).met, false);
    const skipped = summary({ failures: [], overall_status: 'silent', passed: 0, skipped: 40 });
    assert.equal(evaluateExpectedFailures(skipped, { expectedFailures: [] }).met, false);
  });

  test('counts a step once when it failed for several reasons', () => {
    const twice = summary({ failures: [failure('buy', 'cancel'), failure('buy', 'cancel')] });
    assert.deepEqual(evaluateExpectedFailures(twice, { expectedFailures: ['buy/cancel'] }).expected, ['buy/cancel']);
  });

  test('is not met by a run that cannot be compared', () => {
    for (const overrides of [
      { failures: [], overall_status: 'unreachable' },
      { failures: [], overall_status: 'auth_required' },
      { failures: [], overall_status: 'failing' },
      { failures: [], overall_status: 'partial', failed: 1 },
      { failures: [], overall_status: 'partial', completeness: 'timed_out' },
    ]) {
      const result = evaluateExpectedFailures(summary(overrides), { expectedFailures: [] });
      assert.equal(result.met, false, JSON.stringify(overrides));
      assert.equal(result.blockers.length, 1, JSON.stringify(overrides));
      assert.match(formatExpectedFailuresText(result), /Cannot compare: /);
    }
  });

  test('rejects a minimum that could not fail', () => {
    for (const minPassed of [0, -1, 1.5, NaN]) {
      assert.throws(() => evaluateExpectedFailures(summary(), { expectedFailures: [], minPassed }), RangeError);
    }
  });
});

describe('adcp storyboard run --expected-failures', () => {
  const STORYBOARD = 'gate_probe';
  let root;
  let server;
  let url;

  const step = (id, scope) => ({
    id,
    title: id,
    task: 'get_products',
    schema_ref: 'media-buy/get-products-request.json',
    response_schema_ref: 'media-buy/get-products-response.json',
    stateful: false,
    expected: id,
    sample_request: { buying_mode: 'brief', brief: 'probe' },
    validations: [{ check: 'field_value', path: 'cache_scope', value: scope, description: `scope is ${scope}` }],
  });

  before(async () => {
    const { createAdcpServer } = require('../../dist/lib/server/legacy/v5/index.js');
    const { serve } = require('../../dist/lib/server/index.js');
    root = mkdtempSync(path.join(os.tmpdir(), 'adcp-expected-failures-'));
    mkdirSync(path.join(root, 'compliance', 'universal'), { recursive: true });
    const doc = {
      id: STORYBOARD,
      version: '1.0.0',
      title: 'Gate probe',
      track: 'core',
      category: 'core',
      summary: 'probe',
      narrative: 'probe',
      agent: { interaction_model: 'media_buy_seller', capabilities: [] },
      caller: { role: 'buyer_agent' },
      phases: [
        { id: 'main', title: 'Main', narrative: 'Main', steps: [step('right', 'public'), step('wrong', 'account')] },
      ],
    };
    writeFileSync(path.join(root, 'compliance', 'universal', `${STORYBOARD}.yaml`), JSON.stringify(doc));
    writeFileSync(
      path.join(root, 'compliance', 'index.json'),
      JSON.stringify({
        adcp_version: '3.3.0',
        generated_at: new Date(0).toISOString(),
        universal: [STORYBOARD],
        protocols: [],
        specialisms: [],
      })
    );
    server = serve(
      () =>
        createAdcpServer({
          name: 'Gate probe seller',
          version: '0.0.1',
          validation: { requests: 'off', responses: 'off' },
          mediaBuy: { getProducts: async () => ({ products: [] }) },
        }),
      { port: 0, onListening: () => {} }
    );
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${server.address().port}/mcp`;
  });

  after(() => {
    server?.close();
    server?.closeAllConnections();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function run(list, ...extra) {
    const file = path.join(root, `list-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(file, list);
    const args = [CLI, 'storyboard', 'run', url, STORYBOARD, '--protocol', 'mcp', '--allow-http'];
    args.push('--compliance-dir', path.join(root, 'compliance'), '--no-strict-response-schema-validation');
    args.push('--expected-failures', file, ...extra);
    return new Promise(resolve => {
      execFile('node', args, { timeout: 45_000, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } }, (error, out, err) =>
        resolve({ status: error ? error.code : 0, output: out + err })
      );
    });
  }

  test('exits 0 only when the run fails exactly the listed steps', async () => {
    const artifact = path.join(root, 'summary.json');
    const [exact, unlisted, stale, tooFew, soft] = await Promise.all([
      run(`${STORYBOARD}/wrong # known`, '--min-passed', '1', '--summary-output', artifact),
      run('# nothing known\n'),
      run(`${STORYBOARD}/wrong\n${STORYBOARD}/right\n`),
      run(`${STORYBOARD}/wrong\n`, '--min-passed=2'),
      run('', '--soft-fail'),
    ]);

    assert.equal(exact.status, 0, exact.output);
    assert.match(exact.output, /STORYBOARD-EXPECTATIONS met: 1 passed \(minimum 1\), 1 expected failure/);
    const written = JSON.parse(readFileSync(artifact, 'utf8'));
    assert.equal(written.expectations.met, true);
    // The list is built from this artifact, so its keys must match the file's.
    assert.deepEqual(written.failures.map(complianceFailureKey), [`${STORYBOARD}/wrong`]);

    assert.equal(unlisted.status, 3, unlisted.output);
    assert.match(unlisted.output, /\+ gate_probe\/wrong/);
    assert.equal(stale.status, 3, stale.output);
    assert.match(stale.output, /- gate_probe\/right/);
    assert.equal(tooFew.status, 3, tooFew.output);
    assert.match(tooFew.output, /1 fewer step\(s\) passed than the minimum/);
    assert.equal(soft.status, 0, soft.output);
    assert.match(soft.output, /STORYBOARD-EXPECTATIONS not met/);
  });

  test('exits 2 on a bad value, and where the gate would be ignored', () => {
    const list = path.join(root, 'ok.txt');
    writeFileSync(list, '');
    const bad = path.join(root, 'bad.txt');
    writeFileSync(bad, 'not a key');
    for (const [args, message] of [
      [[url, '--expected-failures'], /requires a file path/],
      [[url, '--expected-failures', path.join(root, 'absent.txt')], /ENOENT/],
      [[url, '--expected-failures', bad], /line 1: expected "storyboard_id\/step_id"/],
      [[url, '--min-passed', '0'], /must be a positive integer, got: 0/],
      [[url, '--min-passed'], /must be a positive integer/],
      [['--local-agent', 'agent.js', '--expected-failures', list], /cannot be combined with --local-agent/],
      [[url, '--file', 'x.yaml', '--expected-failures', list], /cannot be combined with --file/],
      [
        ['--url', 'https://a.example/mcp', '--url', 'https://b.example/mcp', '--min-passed', '3'],
        /combined with --url/,
      ],
    ]) {
      const res = spawnSync('node', [CLI, 'storyboard', 'run', ...args], { encoding: 'utf8', timeout: 45_000 });
      assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
      assert.match(res.stderr, message);
    }
  });
});
