#!/usr/bin/env node
// CI security gate: fail on any high or critical `npm audit` advisory, except
// advisories listed in ACCEPTED_ADVISORIES.
//
// An advisory belongs in ACCEPTED_ADVISORIES only when no release we can
// actually install fixes it, so neither `npm audit fix` nor an `overrides` pin
// can clear it. Each entry records why the exposure is acceptable and is
// removed as soon as a fixed version becomes reachable. Everything else at high
// or critical still fails the job.
//
// Each entry names the package it is accepted for, and an entry only applies
// while that advisory is absent from the PRODUCTION dependency tree
// (`npm audit --omit=dev`). An accepted advisory that shows up against a
// different package, or that reaches production, fails the job as usual.

import { spawnSync } from 'node:child_process';

// node-tar, accepted 2026-12-02, extended through 2026-12-08. Sixteen high advisories
// landed against node-tar on 2026-12-01/02; every one of them is fixed only in
// tar 8.x.
//
// 2026-12-03: GHSA-xm6h-2993-3ch9 and GHSA-9hmx-4f52-v64x were published on
// 2026-12-02 at 18:28 and 18:33 UTC and added here, bringing the list to
// eighteen. Both are `tar <8.0.0`, so the whole 7.x line is affected and the
// 7.5.24 pin below cannot clear either — unlike GHSA-ph3c-p786-j4rp, there is
// no reachable patch short of tar 8. Same justification and same revisit
// condition as the rest.
//
// 2026-12-05: GHSA-9239-v992-p74f (denial of service via unbounded memory
// allocation bypassing maxDecompressionRatio) was published, also `tar
// <8.0.0`, bringing the list to nineteen. Same justification and same revisit
// condition as the rest.
//
// 2026-12-08: GHSA-5qxq-cgm8-6j7r and GHSA-343g-5v7x-x325 also affect
// `tar <8.0.0`, bringing the list to twenty-one. They retain the same dev-only
// exposure and Node 20 revisit condition as the rest.
//
// 2026-12-31: backported unchanged to the 16.x maintenance line, which has the
// same Node floor, the same dev-only `tar` dependency and the same single call
// site.
//
// Why the exposure is acceptable:
//   `tar` is a devDependency only. It is absent from the production and
//   published tree — `npm ls tar --omit=dev` prints "(empty)" — and the
//   published package neither ships nor depends on it. The repository reaches
//   it from exactly one call site, `scripts/sync-schemas.ts` (~line 793):
//   `await tar.x({ file: tgzPath, cwd: workDir, strict: true })`, unpacking a
//   schema bundle that the same script has just downloaded itself, into a
//   throwaway work directory, on a maintainer's machine or a CI runner. The
//   advisories are extraction-time symlink-containment and resource-exhaustion
//   bugs; reaching them needs a hostile archive from that one trusted source.
//
// Why it is not pinned:
//   The fixes exist only in the tar 8.x line, and `tar@8` declares
//   `engines: { node: ">=22" }`. This package supports
//   `^20.19.0 || >=22.12.0` and CI runs Node 20 lanes, so tar 8 cannot be
//   installed without dropping Node 20 support first. The 7.x line is pinned
//   as far as it goes: `devDependencies.tar` is `^7.5.24`, which already
//   cleared GHSA-ph3c-p786-j4rp (fixed in 7.5.24) — that one is NOT accepted
//   here, because a reachable patch exists.
//
// This is a deliberate exception to the rule above. Unlike the picomatch entry
// this list used to hold, a patched release does exist; it is simply not
// installable while Node 20 is supported. The exception is scoped to that
// constraint and to the dev-only reachability, not to node-tar in general.
//
// REVISIT: when Node 20 support is dropped, remove every entry below and bump
// `devDependencies.tar` to `^8.0.2` or later. The stale-entry check prints a
// warning for each id that no longer appears, so they flag themselves.
const TAR_DEV_ONLY =
  'tar is a devDependency only (absent from `npm audit --omit=dev` and from the published package), ' +
  'reached solely by scripts/sync-schemas.ts to unpack a bundle it downloads itself. Fixed only in ' +
  'tar 8.x, which requires Node >=22 while this package still supports ^20.19.0. Accepted 2026-12-02, ' +
  'extended 2026-12-08; remove and bump tar to ^8.0.2 when Node 20 support is dropped.';

const ACCEPTED_ADVISORIES = new Map([
  ['GHSA-25mm-r35j-6hgm', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-9239-v992-p74f', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-343g-5v7x-x325', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-3wwj-8j6r-q339', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-4pf9-5fpx-xmr6', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-5qxq-cgm8-6j7r', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-6wwr-g865-f46r', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-72fp-85cc-g945', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-7c32-79xj-j3jp', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-98v3-7xjr-fg83', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-9hmx-4f52-v64x', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-ffhw-4r4q-5cwv', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-gvrf-jx37-rjv5', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-hqgx-p3r3-2cfg', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-jmj2-9c5q-vw73', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-mhqm-9wj8-w7r4', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-mpg7-vg3p-wc3m', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-qv2w-fc3h-pm27', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-rgjp-p5j7-w36x', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-wpwg-r92p-fjjh', { package: 'tar', reason: TAR_DEV_ONLY }],
  ['GHSA-xm6h-2993-3ch9', { package: 'tar', reason: TAR_DEV_ONLY }],
]);

const BLOCKING_SEVERITIES = new Set(['high', 'critical']);

/**
 * Run one `npm audit` invocation and return its report, or exit non-zero.
 *
 * Both audits go through this, so neither can quietly end up with weaker
 * checks than the other. Every outcome that means "the audit did not actually
 * run" fails closed, because an unparsed, errored or empty report is
 * indistinguishable from a clean tree once it reaches the loops below:
 *
 *   - stdout that is not JSON;
 *   - a parsed `{ "error": {...} }` envelope, which npm emits for registry,
 *     offline and auth failures — it parses fine and then yields no
 *     vulnerabilities at all;
 *   - a report with no `vulnerabilities` map. npm always emits one (`{}` for a
 *     clean tree), so its absence means this is not an audit report.
 *
 * A non-zero exit code is NOT one of those signals: `npm audit` exits non-zero
 * whenever it finds vulnerabilities at or above the configured level, which is
 * the normal case here.
 */
function runAudit(args, label) {
  const invocation = spawnSync('npm', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  let report;
  try {
    report = JSON.parse(invocation.stdout);
  } catch {
    console.error(`${label} did not return JSON.`);
    console.error(invocation.stderr || invocation.stdout);
    process.exit(1);
  }

  if (report.error) {
    console.error(`${label} failed: ${report.error.summary ?? JSON.stringify(report.error)}`);
    console.error(invocation.stderr || '');
    process.exit(1);
  }

  if (
    report.vulnerabilities === null ||
    typeof report.vulnerabilities !== 'object' ||
    Array.isArray(report.vulnerabilities)
  ) {
    console.error(`${label} returned no vulnerabilities map; treating it as a failed audit rather than a clean tree.`);
    console.error(invocation.stderr || invocation.stdout);
    process.exit(1);
  }

  return report;
}

const report = runAudit(['audit', '--json'], 'npm audit');

// An acceptance only holds while the advisory stays out of the production
// tree. Re-run the audit with dev dependencies omitted and collect the
// high/critical ids it still reports; anything in here is never accepted, so a
// dev-only exception cannot silently survive the package moving to production.
//
// This audit is held to exactly the same standard as the one above: an
// exception justified solely by being dev-only must never be honored on the
// strength of a production audit that did not run.
const productionReport = runAudit(['audit', '--json', '--omit=dev'], 'npm audit --omit=dev');

const productionAdvisoryIds = new Set();
for (const vulnerability of Object.values(productionReport.vulnerabilities)) {
  for (const via of vulnerability.via ?? []) {
    if (typeof via !== 'object' || !BLOCKING_SEVERITIES.has(via.severity)) continue;
    productionAdvisoryIds.add(typeof via.url === 'string' ? via.url.split('/').pop() : String(via.source));
  }
}

// Every package npm marks high or critical traces back to at least one
// advisory object in some package's `via` list, so checking the advisory
// objects themselves covers the whole tree.
const blocking = new Map();
const accepted = new Map();
for (const [name, vulnerability] of Object.entries(report.vulnerabilities)) {
  for (const via of vulnerability.via ?? []) {
    if (typeof via !== 'object' || !BLOCKING_SEVERITIES.has(via.severity)) continue;
    const id = typeof via.url === 'string' ? via.url.split('/').pop() : String(via.source);
    // Accept only the exact (advisory, package) pair that was justified, and
    // only while it stays out of the production tree.
    const acceptance = ACCEPTED_ADVISORIES.get(id);
    const isAccepted = acceptance !== undefined && acceptance.package === name && !productionAdvisoryIds.has(id);
    const target = isAccepted ? accepted : blocking;
    const entry = target.get(id) ?? { title: via.title, severity: via.severity, url: via.url, packages: new Set() };
    entry.packages.add(`${name} ${via.range}`);
    target.set(id, entry);
  }
}

for (const [id, entry] of accepted) {
  console.log(`::warning title=Accepted advisory ${id}::${entry.title} (${[...entry.packages].join(', ')})`);
  console.log(`  ${ACCEPTED_ADVISORIES.get(id).reason}`);
}

for (const id of ACCEPTED_ADVISORIES.keys()) {
  if (!accepted.has(id) && !blocking.has(id)) {
    console.log(
      `::warning title=Stale accepted advisory ${id}::${id} no longer appears in npm audit; remove it from scripts/security-audit.mjs.`
    );
  }
}

const counts = report.metadata?.vulnerabilities ?? {};
console.log(
  `npm audit: ${counts.total ?? 0} total (${counts.critical ?? 0} critical, ${counts.high ?? 0} high, ` +
    `${counts.moderate ?? 0} moderate, ${counts.low ?? 0} low); ${accepted.size} accepted high/critical advisory(ies).`
);

if (blocking.size > 0) {
  console.error('❌ High or critical vulnerabilities found:');
  for (const [id, entry] of blocking) {
    console.error(`  ${entry.severity} ${id} ${entry.title}`);
    console.error(`    ${entry.url}`);
    console.error(`    affects: ${[...entry.packages].join(', ')}`);
  }
  process.exit(1);
}

console.log('✅ No unaccepted high or critical vulnerabilities found');
