/**
 * The compliance summary headline counts the tracks that did not run, with
 * their reason when one dominates. Before, a run with six of eight tracks
 * skipped (escalation 741: an agent declaring `account.sandbox: false`, so
 * every storyboard needing a sandbox account was not applicable) read
 * "1 passing, 1 partial".
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSummary,
  computeOverallStatus,
  formatComplianceResults,
} = require('../../dist/lib/testing/compliance/comply.js');
const {
  skippedTrackReason,
  summarizeSkippedTracks,
  describeSkippedTrackGroup,
} = require('../../dist/lib/testing/compliance/skipped-tracks.js');

function skippedStep(skipReason) {
  return { step: 's', passed: true, duration_ms: 0, skipped: true, skip_reason: skipReason };
}

function scenario(name, steps, passed = true) {
  return { agent_url: 'https://example.invalid', scenario: name, overall_passed: passed, steps, total_duration_ms: 0 };
}

function track(name, status, scenarios = []) {
  return { track: name, status, label: name, scenarios, skipped_scenarios: [], observations: [], duration_ms: 0 };
}

function skipTrack(name, ...reasons) {
  return track(
    name,
    'skip',
    reasons.map((reason, index) => scenario(`${name}_${index}/capability_unsupported`, [skippedStep(reason)]))
  );
}

const passTrack = track('products', 'pass', [
  scenario('products/discover', [{ step: 's', passed: true, duration_ms: 0 }]),
]);
const partialTrack = track('core', 'partial', [
  scenario('core/a', [{ step: 's', passed: true, duration_ms: 0 }]),
  scenario('core/b', [{ step: 's', passed: false, duration_ms: 0 }], false),
]);

describe('compliance summary headline: skipped tracks', () => {
  test('a 741-like run counts the sandbox-gated tracks as not applicable', () => {
    const tracks = [
      passTrack,
      partialTrack,
      skipTrack('media_buy', 'sandbox_unsupported', 'sandbox_unsupported'),
      skipTrack('reporting', 'sandbox_unsupported'),
      skipTrack('error_handling', 'sandbox_unsupported'),
      skipTrack('creative', 'sandbox_unsupported'),
      skipTrack('signals', 'sandbox_unsupported'),
      skipTrack('governance', 'sandbox_unsupported'),
    ];
    const summary = buildSummary(tracks);
    assert.equal(summary.headline, '1 passing, 1 partial, 6 not applicable (the agent declares no sandbox accounts)');
    // Existing fields are unchanged.
    assert.equal(summary.tracks_passed, 1);
    assert.equal(summary.tracks_partial, 1);
    assert.equal(summary.tracks_skipped, 6);
    assert.equal(summary.tracks_not_applicable, 6);
    assert.deepEqual(summary.tracks_skipped_by_reason, { sandbox_unsupported: 6 });
    // Skipped tracks still do not count toward the overall status.
    assert.equal(computeOverallStatus(summary), 'partial');
  });

  test('a run with no skipped tracks keeps the previous headline and adds no fields', () => {
    const summary = buildSummary([passTrack, { ...passTrack, track: 'core' }]);
    assert.equal(summary.headline, 'All 2 track(s) pass');
    assert.equal('tracks_not_applicable' in summary, false);
    assert.equal('tracks_skipped_by_reason' in summary, false);
    assert.equal(
      buildSummary([passTrack, track('creative', 'fail', [scenario('c', [], false)])]).headline,
      '1 passing, 1 failing'
    );
  });

  test('all-pass and all-fail headlines append the skipped tracks', () => {
    assert.equal(
      buildSummary([passTrack, skipTrack('media_buy', 'capability_unsupported')]).headline,
      'All 1 track(s) pass, 1 not applicable (the agent declares the capability unsupported)'
    );
    assert.equal(
      buildSummary([track('creative', 'fail', [scenario('c', [], false)]), skipTrack('media_buy', 'missing_tool')])
        .headline,
      'All 1 attempted track(s) failing, 1 skipped (the agent does not advertise the required tools)'
    );
  });

  test('no attempted tracks names what was not applicable', () => {
    const summary = buildSummary([skipTrack('media_buy', 'sandbox_unsupported'), track('signals', 'skip')]);
    assert.equal(summary.headline, 'No applicable tracks found for this agent: 2 not applicable');
    assert.deepEqual(summary.tracks_skipped_by_reason, { sandbox_unsupported: 1, no_results: 1 });
    assert.equal(buildSummary([]).headline, 'No applicable tracks found for this agent');
  });

  test('a strict majority names the dominant reason with its count; a split names none', () => {
    assert.equal(
      describeSkippedTrackGroup('not applicable', ['sandbox_unsupported', 'sandbox_unsupported', 'no_results']),
      '3 not applicable (2 because the agent declares no sandbox accounts)'
    );
    assert.equal(
      describeSkippedTrackGroup('not applicable', ['sandbox_unsupported', 'no_results']),
      '2 not applicable'
    );
    assert.equal(describeSkippedTrackGroup('not applicable', ['not_applicable']), '1 not applicable');
  });

  test('not-applicable and actionable skips are reported separately', () => {
    const { parts, notApplicable, byReason } = summarizeSkippedTracks([
      skipTrack('media_buy', 'sandbox_unsupported'),
      skipTrack('creative', 'missing_test_controller'),
      passTrack,
    ]);
    assert.deepEqual(parts, [
      '1 not applicable (the agent declares no sandbox accounts)',
      '1 skipped (the agent does not expose comply_test_controller)',
    ]);
    assert.equal(notApplicable, 1);
    assert.deepEqual(byReason, { sandbox_unsupported: 1, missing_test_controller: 1 });
  });

  test('each scenario votes once, whatever its step count', () => {
    const phaseGated = scenario('media_buy/buy', [
      skippedStep('sandbox_unsupported'),
      skippedStep('sandbox_unsupported'),
      skippedStep('sandbox_unsupported'),
    ]);
    const reason = skippedTrackReason(
      track('media_buy', 'skip', [
        phaseGated,
        scenario('a/x', [skippedStep('capability_unsupported')]),
        scenario('b/x', [skippedStep('capability_unsupported')]),
      ])
    );
    assert.deepEqual(reason, { reason: 'capability_unsupported', not_applicable: true });
    assert.deepEqual(skippedTrackReason(track('signals', 'skip')), { reason: 'no_results', not_applicable: true });
  });

  test('the terminal report prints the new headline', () => {
    const tracks = [passTrack, skipTrack('media_buy', 'sandbox_unsupported')];
    const summary = buildSummary(tracks);
    const output = formatComplianceResults({
      agent_url: 'https://example.invalid/mcp',
      adcp_version: '3.1',
      agent_profile: { name: 'Test Agent', tools: [] },
      overall_status: computeOverallStatus(summary),
      tracks,
      tested_tracks: [],
      skipped_tracks: [],
      summary,
      observations: [],
      storyboards_executed: [],
      tested_at: new Date().toISOString(),
      total_duration_ms: 0,
    });
    assert.ok(output.includes('All 1 track(s) pass, 1 not applicable (the agent declares no sandbox accounts)'));
  });
});
