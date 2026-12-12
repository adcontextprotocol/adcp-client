const { test } = require('node:test');
const assert = require('node:assert/strict');

require('tsx/cjs');
const { nextLibraryVersion, buildCompatibleVersions } = require('../../scripts/sync-version.ts');

for (const prerelease of ['3.3.0-beta.0', '3.3.0-beta.2', '3.3.0-rc.1']) {
  test(`compatibility for ${prerelease} retains stable releases and only its exact preview`, () => {
    const versions = buildCompatibleVersions(prerelease);
    assert.ok(versions.includes(prerelease));
    assert.ok(versions.includes(prerelease.replace('3.3.0-', '3.3-')));
    for (const stable of ['3.0.25', '3.1.29', '3.1.30', '3.1.31', '3.2.1', '3.2.6', '3.2.7', '3.2']) {
      assert.ok(versions.includes(stable), stable);
    }
    assert.equal(versions.includes('3.2.0'), false);
    assert.equal(versions.includes('3.3'), false);
    assert.equal(versions.includes('3.3-beta'), false);
    assert.equal(versions.includes('3.3-rc'), false);
    assert.ok(
      versions
        .filter(version => /-(?:beta|rc)/.test(version))
        .every(version => version.includes(prerelease.split('-')[1]))
    );
  });
}

test('the stable 3.2.7 pin does not advertise 3.3 preview support', () => {
  assert.ok(buildCompatibleVersions('3.2.7').every(version => !version.startsWith('3.3')));
});

test('a 3.3 preview retains the active stable 3.2 pin', () => {
  const pin = require('node:fs')
    .readFileSync(require('node:path').join(__dirname, '../../ADCP_VERSION'), 'utf8')
    .trim();
  if (pin.startsWith('3.2.')) assert.ok(buildCompatibleVersions('3.3.0-beta.0').includes(pin));
});

// AdCP 3.3 GA. The 3.3.0 stable pin previously fell through every branch and
// died on "outside the 3.0.x range this script enumerates", which blocked both
// the adcp-side SDK generation check and the SDK 17 GA pin.
test('the stable 3.3.0 pin enumerates the 3.3 GA line and its release-precision alias', () => {
  const versions = buildCompatibleVersions('3.3.0');
  assert.ok(versions.includes('3.3.0'));
  assert.ok(versions.includes('3.3'));
  // Nothing beyond the pinned patch is advertised.
  assert.ok(!versions.some(version => /^3\.3\.[1-9]/.test(version)));
  // A stable pin never advertises a preview of its own line.
  assert.ok(versions.every(version => !/-(?:beta|rc)/.test(version)));
});

test('the stable 3.3.0 pin keeps every maintained older GA line for pinned peers', () => {
  const versions = buildCompatibleVersions('3.3.0');
  for (const stable of ['v3', '3.0.0', '3.0.25', '3.0', '3.1.0', '3.1.31', '3.1', '3.2.1', '3.2.8', '3.2']) {
    assert.ok(versions.includes(stable), stable);
  }
  // 3.2.0 was withdrawn before GA and is never advertised, on any pin.
  assert.equal(versions.includes('3.2.0'), false);
});

test('a later 3.3 patch enumerates its own line up to the pin', () => {
  const versions = buildCompatibleVersions('3.3.4');
  for (const patch of [0, 1, 2, 3, 4]) assert.ok(versions.includes(`3.3.${patch}`), `3.3.${patch}`);
  assert.equal(versions.includes('3.3.5'), false);
  assert.ok(versions.includes('3.2.8'));
});

// The 3.3 GA line is derived from GA_LINES rather than its own branch,
// so pin the older lines' output explicitly: a refactor there must not quietly
// change what an existing stable pin advertises.
test('older stable pins are unchanged by the derived GA enumeration', () => {
  const v3_2_8 = buildCompatibleVersions('3.2.8');
  assert.ok(v3_2_8.includes('3.2.8') && v3_2_8.includes('3.2'));
  assert.equal(v3_2_8.includes('3.2.0'), false);
  assert.ok(v3_2_8.every(version => !version.startsWith('3.3')));

  const v3_1_31 = buildCompatibleVersions('3.1.31');
  assert.ok(v3_1_31.includes('3.1.31') && v3_1_31.includes('3.0.25'));
  assert.ok(v3_1_31.every(version => !version.startsWith('3.2') && !version.startsWith('3.3')));

  const v3_0_25 = buildCompatibleVersions('3.0.25');
  assert.ok(v3_0_25.includes('v3') && v3_0_25.includes('3.0.25'));
  assert.ok(v3_0_25.every(version => !version.startsWith('3.1')));
});

// AdCP 4.0 betas (adcontextprotocol/adcp#9344). The spec repo's "Generate
// TypeScript SDK" job pins the candidate bundle and runs sync-version; a 4.x
// prerelease used to die with "unrecognized prerelease".
for (const prerelease of ['4.0.0-beta.0', '4.0.0-beta.3', '4.0.0-rc.1']) {
  test(`compatibility for ${prerelease} keeps the whole 3.x GA range and only its exact preview`, () => {
    const versions = buildCompatibleVersions(prerelease);
    const releasePrecision = prerelease.replace('4.0.0-', '4.0-');
    assert.ok(versions.includes(prerelease));
    assert.ok(versions.includes(releasePrecision));
    for (const stable of ['v3', '3.0.25', '3.0', '3.1.31', '3.1', '3.2.1', '3.2.8', '3.2', '3.3.0', '3.3']) {
      assert.ok(versions.includes(stable), stable);
    }
    assert.equal(versions.includes('3.2.0'), false);
    // Neither the GA line nor the moving prerelease family is advertised.
    assert.equal(versions.includes('4.0'), false);
    assert.equal(versions.includes('4.0.0'), false);
    assert.equal(versions.includes(`4.0-${prerelease.split('-')[1].split('.')[0]}`), false);
    assert.deepEqual(
      versions.filter(version => version.startsWith('4.')),
      [prerelease, releasePrecision]
    );
  });
}

test('the stable 4.0.0 pin keeps every 3.x GA line and advertises 4.0', () => {
  const versions = buildCompatibleVersions('4.0.0');
  for (const stable of ['v3', '3.0.25', '3.1.31', '3.2.8', '3.3.0', '3.3', '4.0.0', '4.0']) {
    assert.ok(versions.includes(stable), stable);
  }
  assert.ok(versions.every(version => !/-(?:beta|rc)/.test(version)));
});

// A line absent from GA_LINES must still fail closed rather than inherit
// another line's compat semantics, and nothing past the final 3.x minor is
// accepted. These exit the process, so run them out of band.
for (const [version, expected] of [
  ['3.4.0', /outside the GA lines this script enumerates/],
  ['4.1.0', /outside the GA lines this script enumerates/],
  ['3.4.0-beta.0', /past AdCP 3\.3, the final 3\.x minor/],
  ['3.2.0', /withdrawn AdCP 3\.2\.0 release/],
]) {
  test(`${version} fails closed instead of inheriting stale compat semantics`, () => {
    const { execFileSync } = require('node:child_process');
    const script = `require('tsx/cjs');require('./scripts/sync-version.ts').buildCompatibleVersions(${JSON.stringify(version)});`;
    let stderr = '';
    let code = 0;
    try {
      execFileSync(process.execPath, ['-e', script], {
        cwd: require('node:path').join(__dirname, '../..'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      code = error.status;
      stderr = String(error.stderr ?? '');
    }
    assert.equal(code, 1, `${version} should exit 1`);
    assert.match(stderr, expected);
  });
}

test('schema sync advances an active SDK beta without producing NaN', () => {
  assert.equal(nextLibraryVersion('14.0.0-beta.6', '3.2.0-beta.4', '3.2.0-beta.5'), '14.0.0-beta.7');
});

test('schema sync preserves the active prerelease tag', () => {
  assert.equal(nextLibraryVersion('14.0.0-rc.2', '3.2.0-beta.4', '3.2.0-beta.5'), '14.0.0-rc.3');
});

test('schema sync starts a new prerelease train for protocol major and minor advances', () => {
  assert.equal(nextLibraryVersion('14.0.0-beta.6', '3.2.0-beta.4', '3.3.0-beta.1'), '14.1.0-beta.0');
  assert.equal(nextLibraryVersion('14.0.0-beta.6', '3.2.0-beta.4', '4.0.0-beta.1'), '15.0.0-beta.0');
});

test('schema sync retains stable version bump behavior outside prerelease mode', () => {
  assert.equal(nextLibraryVersion('13.2.4', '3.1.18', '3.1.19'), '13.2.5');
  assert.equal(nextLibraryVersion('13.2.4', '3.1.18', '3.2.0'), '13.3.0');
  assert.equal(nextLibraryVersion('13.2.4', '3.1.18', '4.0.0'), '14.0.0');
});

test('schema sync rejects malformed versions before writing package metadata', () => {
  assert.throws(
    () => nextLibraryVersion('14.0.0-beta.6', '3.2.0-beta.4', 'not-a-version'),
    /next adcp_version must be a valid semantic version/
  );
});
