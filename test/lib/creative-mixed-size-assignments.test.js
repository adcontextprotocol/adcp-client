const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  projectSyncCreativesForDelivery,
  fitCreativeToPackages,
  CreativeFormatProjectionError,
} = require('../../dist/lib/v2/projection');

// Explicit assignments to packages of different fixed sizes (#3625).
const OWNER = 'https://creative.adcontextprotocol.org';
const ADCP_VERSION = '3.1.31';
const CREATIVE_ID = 'c300x600';
const sizedRef = (width, height) => ({ agent_url: OWNER, id: `display_${width}x${height}_html`, width, height });
const genericRef = (width, height) => ({ agent_url: OWNER, id: 'display_html', width, height });
const PACKAGE_A = {
  package_id: 'A',
  product_id: 'mobile-banner',
  format_ids: [genericRef(320, 50), sizedRef(320, 50)],
};
const PACKAGE_B = {
  package_id: 'B',
  product_id: 'medium-rectangle',
  format_ids: [genericRef(300, 250), sizedRef(300, 250)],
};
const PACKAGE_C = { package_id: 'C', product_id: 'half-page', format_ids: [sizedRef(300, 600)] };
const LEGACY_PACKAGES = [PACKAGE_A, PACKAGE_B, PACKAGE_C];
const optionPackage = (packageId, width, height) => ({
  package_id: packageId,
  product_id: `product-${packageId}`,
  format_options: [{ format_option_id: `option-${packageId}`, format_kind: 'display_tag', params: { width, height } }],
});
const CANONICAL_PACKAGES = [optionPackage('A', 320, 50), optionPackage('B', 300, 250), optionPackage('C', 300, 600)];
const HALF_PAGE_CREATIVE = {
  creative_id: CREATIVE_ID,
  name: 'Half page 300x600',
  format_kind: 'display_tag',
  format_parameters: { width: 300, height: 600 },
  assets: {
    html_creative: {
      asset_type: 'display_tag',
      delivery_type: 'inline_markup',
      markup_type: 'standard',
      markup: '<div/>',
    },
  },
};
const assignTo = packageIds => packageIds.map(package_id => ({ creative_id: CREATIVE_ID, package_id }));

function projectionError(run) {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof CreativeFormatProjectionError, String(error));
    return error;
  }
  assert.fail('expected a CreativeFormatProjectionError');
}

for (const mode of ['legacy', 'unknown']) {
  test(`explicit assignments: a creative fitting one of three sized packages names the fitting and non-fitting packages on ${mode} wire`, () => {
    const input = { creatives: [HALF_PAGE_CREATIVE], assignments: assignTo(['A', 'B', 'C']) };
    const before = structuredClone(input);
    const error = projectionError(() => projectSyncCreativesForDelivery(input, LEGACY_PACKAGES, mode));
    assert.deepEqual(error.details.fitting_package_ids, ['C']);
    assert.deepEqual(error.details.non_fitting_package_ids, ['A', 'B']);
    assert.match(error.message, /fits assigned packages "C" but not "A", "B"/);
    assert.equal(error.message.match(/inspect details/g).length, 1);
    assert.deepEqual(
      error.details.package_refs.map(entry => entry.package_id),
      ['A', 'B', 'C']
    );
    assert.deepEqual(error.details.package_refs[2].ref, sizedRef(300, 600));
    assert.match(error.reason, /^assigned packages do not share a compatible legacy format reference/);
    assert.deepEqual(input, before);
  });

  test(`explicit assignments: re-syncing only the fitting packages sends the creative on ${mode} wire`, () => {
    const error = projectionError(() =>
      projectSyncCreativesForDelivery(
        { creatives: [HALF_PAGE_CREATIVE], assignments: assignTo(['A', 'B', 'C']) },
        LEGACY_PACKAGES,
        mode
      )
    );
    const assignments = assignTo(error.details.fitting_package_ids);
    const result = projectSyncCreativesForDelivery(
      { creatives: [HALF_PAGE_CREATIVE], assignments },
      LEGACY_PACKAGES,
      mode
    );
    assert.deepEqual(result.creatives[0].format_id, sizedRef(300, 600));
    assert.deepEqual(result.assignments, assignments);
  });

  test(`explicit assignments: the fit API reports the same package split on ${mode} wire`, () => {
    const fit = fitCreativeToPackages(HALF_PAGE_CREATIVE, LEGACY_PACKAGES, {
      adcpVersion: ADCP_VERSION,
      wireMode: mode,
    });
    assert.equal(fit.refusal.code, 'package_does_not_fit');
    assert.deepEqual(fit.refusal.conflicts.fitting_package_ids, ['C']);
    assert.deepEqual(fit.refusal.conflicts.non_fitting_package_ids, ['A', 'B']);
  });

  test(`explicit assignments: a creative fitting no assigned package lists none as fitting on ${mode} wire`, () => {
    const error = projectionError(() =>
      projectSyncCreativesForDelivery(
        { creatives: [HALF_PAGE_CREATIVE], assignments: assignTo(['A', 'B']) },
        LEGACY_PACKAGES,
        mode
      )
    );
    assert.deepEqual(error.details.fitting_package_ids, []);
    assert.deepEqual(error.details.non_fitting_package_ids, ['A', 'B']);
    assert.match(error.message, /fits none of the assigned packages "A", "B"/);
  });

  test(`explicit assignments: a single non-fitting package reports its fit reasons as package refs on ${mode} wire`, () => {
    const error = projectionError(() =>
      projectSyncCreativesForDelivery(
        { creatives: [HALF_PAGE_CREATIVE], assignments: assignTo(['A']) },
        LEGACY_PACKAGES,
        mode
      )
    );
    assert.deepEqual(error.details.fitting_package_ids, []);
    assert.deepEqual(error.details.non_fitting_package_ids, ['A']);
    assert.deepEqual(
      error.details.package_refs.map(entry => entry.package_id),
      ['A']
    );
    assert.match(error.details.package_refs[0].reason, /size_mismatch/);
  });

  test(`library sync: a mixed-size buy still sends the creative without a package split on ${mode} wire`, () => {
    const result = projectSyncCreativesForDelivery({ creatives: [HALF_PAGE_CREATIVE] }, LEGACY_PACKAGES, mode);
    assert.deepEqual(result.creatives[0].format_id, sizedRef(300, 600));
  });
}

test('explicit assignments: canonical wire names the fitting and non-fitting packages', () => {
  const error = projectionError(() =>
    projectSyncCreativesForDelivery(
      { creatives: [HALF_PAGE_CREATIVE], assignments: assignTo(['A', 'B', 'C']) },
      CANONICAL_PACKAGES,
      'canonical'
    )
  );
  assert.match(
    error.reason,
    /^creative does not fit every package; the creative fits assigned packages "C" but not "A", "B"/
  );
  assert.deepEqual(error.details.fitting_package_ids, ['C']);
  assert.deepEqual(error.details.non_fitting_package_ids, ['A', 'B']);
  assert.deepEqual(
    error.details.package_refs.map(entry => entry.package_id),
    ['A', 'B']
  );
});

test('explicit assignments: a creative assigned only to packages it fits is sent on canonical wire', () => {
  const assignments = assignTo(['C']);
  const result = projectSyncCreativesForDelivery(
    { creatives: [HALF_PAGE_CREATIVE], assignments },
    CANONICAL_PACKAGES,
    'canonical'
  );
  assert.equal(result.creatives[0].format_kind, 'display_tag');
  assert.deepEqual(result.assignments, assignments);
});

test('explicit assignments: the fit API reports the package split on canonical wire', () => {
  const fit = fitCreativeToPackages(HALF_PAGE_CREATIVE, CANONICAL_PACKAGES, {
    adcpVersion: ADCP_VERSION,
    wireMode: 'canonical',
  });
  assert.equal(fit.refusal.code, 'package_does_not_fit');
  assert.deepEqual(fit.refusal.conflicts.fitting_package_ids, ['C']);
  assert.deepEqual(fit.refusal.conflicts.non_fitting_package_ids, ['A', 'B']);
});

// AdCP 4.0 types every asset slot as a list, where 3.x also takes the asset alone.
test('explicit assignments: assets written as 4.0 lists give the same package split and the same wire creative', () => {
  const [slot, asset] = Object.entries(HALF_PAGE_CREATIVE.assets)[0];
  const withLists = { ...HALF_PAGE_CREATIVE, assets: { [slot]: [asset] } };
  for (const [packages, mode] of [
    [LEGACY_PACKAGES, 'legacy'],
    [LEGACY_PACKAGES, 'unknown'],
    [CANONICAL_PACKAGES, 'canonical'],
  ]) {
    const project = (creative, packageIds) =>
      projectSyncCreativesForDelivery({ creatives: [creative], assignments: assignTo(packageIds) }, packages, mode);
    const written = projectionError(() => project(withLists, ['A', 'B', 'C']));
    const alone = projectionError(() => project(HALF_PAGE_CREATIVE, ['A', 'B', 'C']));
    assert.deepEqual(written.details, alone.details, mode);
    assert.deepEqual(written.details.fitting_package_ids, ['C'], mode);

    const [sent] = project(withLists, ['C']).creatives;
    const [sentAlone] = project(HALF_PAGE_CREATIVE, ['C']).creatives;
    assert.deepEqual({ ...sent, assets: undefined }, { ...sentAlone, assets: undefined }, mode);
    assert.deepEqual([sent.assets[slot]].flat(), [sentAlone.assets[slot]].flat(), mode);
  }
});
