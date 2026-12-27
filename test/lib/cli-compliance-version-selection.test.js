/**
 * `--compliance-version` takes a release line where it takes the exact version
 * of the bundle the package ships for it. How a version is resolved is tested
 * in `compliance-version-selection.test.js`. Each case starts the CLI, which
 * takes seconds in CI, so there is one case for each path through it.
 */

process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveComplianceVersion } = require('../../dist/lib/testing/storyboard/compliance.js');

const ROOT = path.join(__dirname, '../..');
const CACHE = path.join(ROOT, 'compliance/cache');
const PACKAGED = readdirSync(CACHE).filter(name => /^\d/.test(name) && !name.endsWith('.previous'));
const NEWEST = PACKAGED.filter(version => !version.includes('-')).at(-1);
const LINE = NEWEST.split('.').slice(0, 2).join('.');

const cli = args =>
  spawnSync('node', [path.join(ROOT, 'bin/adcp.js'), 'storyboard', ...args], {
    encoding: 'utf8',
    maxBuffer: 2 ** 26,
  });

test('a release line lists what the exact version lists', () => {
  const [exact, line] = [NEWEST, LINE].map(version => cli(['list', '--json', '--compliance-version', version]));
  assert.equal(exact.status, 0, exact.stderr);
  assert.equal(line.status, 0, line.stderr);
  assert.equal(line.stdout, exact.stdout);
});

test('an unknown version is answered with the ones there are', () => {
  const result = cli(['list', '--compliance-version', '3.9']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not found for AdCP "3\.9"/);
  for (const version of PACKAGED) assert.ok(result.stderr.includes(version), result.stderr);
});

test('a release line accepts a test kit or directory of that release, an exact version only its own', t => {
  const other = `${LINE}.1`;
  const work = mkdtempSync(path.join(os.tmpdir(), 'adcp-compliance-line-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const dir = path.join(work, 'compliance', 'cache', other);
  cpSync(path.join(CACHE, NEWEST, 'test-kits'), path.join(dir, 'test-kits'), { recursive: true });
  const index = JSON.parse(readFileSync(path.join(CACHE, NEWEST, 'index.json'), 'utf8'));
  writeFileSync(
    path.join(dir, 'index.json'),
    JSON.stringify({ ...index, adcp_version: other, published_version: other })
  );
  const kit = readdirSync(path.join(dir, 'test-kits')).find(name => /^acme.*\.yaml$/.test(name));
  const storyboard = path.join(work, 'storyboard.yaml');
  writeFileSync(
    storyboard,
    'id: line\ntitle: Line\nprotocol: media-buy\nphases:\n  - id: p\n    title: P\n    steps:\n' +
      '      - id: s\n        title: S\n        task: get_adcp_capabilities\n        request: {}\n'
  );
  const dryRun = args => cli(['run', 'test-mcp', '--file', storyboard, '--dry-run', ...args]);
  const otherKit = ['--test-kit', path.join(dir, 'test-kits', kit)];
  const packagedKit = ['--test-kit', path.join(CACHE, NEWEST, 'test-kits', kit)];

  assert.equal(resolveComplianceVersion(LINE, { complianceDir: dir }), other);
  assert.equal(resolveComplianceVersion(NEWEST, { complianceDir: dir }), NEWEST);
  for (const args of [
    [...otherKit, '--compliance-version', LINE],
    ['--compliance-dir', dir, '--compliance-version', LINE],
    [...packagedKit, '--compliance-version', `${LINE}.0`],
  ]) {
    const result = dryRun(args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  }
  const mismatch = dryRun([...otherKit, '--compliance-version', NEWEST]);
  assert.equal(mismatch.status, 2, mismatch.stderr);
  assert.ok(mismatch.stderr.includes(`--compliance-version ${NEWEST} was specified`), mismatch.stderr);
  assert.ok(mismatch.stderr.includes(`targets AdCP ${other}`), mismatch.stderr);
});
