#!/usr/bin/env node
/**
 * Record what AdCP 3.x peers receive from a published release of the SDK, for
 * `test/lib/peer-wire.test.js` to hold this checkout to.
 *
 *   node scripts/generate-peer-wire-fixtures.mjs                      # the baseline release
 *   node scripts/generate-peer-wire-fixtures.mjs --version 18.0.0     # another published release
 *   node scripts/generate-peer-wire-fixtures.mjs --print get_media_buys 3.2
 *
 * Regenerate only to move the baseline to a newer published release, never to
 * make a failing test pass: a difference means that 3.x peers now receive
 * something else. See test/fixtures/peer-wire/README.md.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { parse as parseYaml } from 'yaml';

process.env.NODE_ENV = 'test';

const ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURES = path.join(ROOT, 'test/fixtures/peer-wire');
const peerWire = createRequire(import.meta.url)('../test/helpers/peer-wire.js');

const args = process.argv.slice(2);
const option = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (args[0] === '--print') {
  const [, tool, release] = args;
  const { cases } = JSON.parse(gunzipSync(readFileSync(path.join(FIXTURES, 'cases.json.gz'))));
  for (const entry of cases.filter(entry => entry.tool === tool)) {
    console.log(`${entry.kind} ${entry.tool} ${entry.name} at ${release}`);
    console.log(JSON.stringify({ written: entry.input, changes: entry.received[release] }, null, 2));
  }
  process.exit(0);
}

/** Realistic requests: a few of the storyboards' own `sample_request`s for each tool. */
function storyboardSamples() {
  const root = path.join(ROOT, 'compliance/cache');
  const samples = new Map();
  const collect = node => {
    if (node === null || typeof node !== 'object') return;
    if (typeof node.task === 'string' && node.sample_request && typeof node.sample_request === 'object') {
      const { adcp_version: _version, adcp_major_version: _major, ...request } = node.sample_request;
      const known = samples.get(node.task) ?? [];
      if (known.length < 6 && !known.some(other => JSON.stringify(other) === JSON.stringify(request))) {
        samples.set(node.task, [...known, request]);
      }
    }
    Object.values(node).forEach(collect);
  };
  for (const release of readdirSync(root)
    .filter(name => /^3\.\d+\.\d+$/.test(name))
    .sort()
    .reverse()) {
    const files = readdirSync(path.join(root, release), { recursive: true })
      .filter(file => /\.ya?ml$/.test(file))
      .sort();
    for (const file of files) {
      try {
        collect(parseYaml(readFileSync(path.join(root, release, file), 'utf8')));
      } catch {
        // Some fixtures are malformed on purpose.
      }
    }
  }
  return samples;
}

const baseline = JSON.parse(readFileSync(path.join(FIXTURES, 'baseline.json'), 'utf8'));
const version = option('--version') ?? baseline.version;
const work = mkdtempSync(path.join(tmpdir(), 'adcp-peer-wire-'));
try {
  const spec = `${baseline.package}@${version}`;
  const [packed] = JSON.parse(
    execFileSync('npm', ['pack', spec, '--json'], { cwd: work, encoding: 'utf8', maxBuffer: 2 ** 26 })
  );
  execFileSync('tar', ['-xzf', packed.filename], { cwd: work });
  const sdkRoot = path.join(work, 'package');
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(sdkRoot, 'node_modules'), 'dir');

  const cases = await peerWire.record(peerWire.loadSdk(sdkRoot), {
    applicationRelease: peerWire.WRITTEN_IN,
    samples: storyboardSamples(),
  });
  const text = JSON.stringify({ cases });
  writeFileSync(path.join(FIXTURES, 'cases.json.gz'), gzipSync(text, { level: 9 }));
  const recorded = { package: baseline.package, version, integrity: packed.integrity, cases: cases.length };
  writeFileSync(path.join(FIXTURES, 'baseline.json'), `${JSON.stringify(recorded, null, 2)}\n`);
  console.log(`Recorded ${cases.length} cases from ${spec}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(0);
