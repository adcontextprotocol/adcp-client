const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { collectObservations } = require('../../dist/lib/testing/compliance/comply');
const { RateLimitTripObserver } = require('../../dist/lib/testing/storyboard/rate-limit-trip');
const { createRequestTimer } = require('../../dist/lib/testing/storyboard/request-timing');

function slowObservations(step) {
  const results = [{ scenario: 'sb/phase', overall_passed: true, steps: [{ step: 'Probe', passed: true, ...step }] }];
  return collectObservations('core', results, { tools: [] }).filter(o => o.source?.code === 'slow-response');
}

describe('slow-response observation on multi-request steps (adcp#9844)', () => {
  test('many fast requests over 10 s in total do not warn', () => {
    const found = slowObservations({ duration_ms: 13_000, request_count: 101, max_request_duration_ms: 180 });
    assert.deepEqual(found, []);
  });

  test('a slow request warns per request, with count and figure in evidence', () => {
    const [found, ...rest] = slowObservations({
      duration_ms: 240_000,
      request_count: 20,
      max_request_duration_ms: 12_400,
    });
    assert.equal(rest.length, 0);
    assert.equal(
      found.message,
      'Step "Probe" took 12.4s per request on its slowest of 20 requests. Buyers expect sub-5s responses.'
    );
    assert.deepEqual(found.evidence, {
      step: 'Probe',
      duration_ms: 240_000,
      request_count: 20,
      max_request_duration_ms: 12_400,
    });
  });

  for (const [label, extra] of [
    ['no request count', {}],
    ['a count of one', { request_count: 1, max_request_duration_ms: 200 }],
    ['a count without a per-request figure', { request_count: 20 }],
  ]) {
    test(`${label}: the total is judged and the message is unchanged`, () => {
      const [found] = slowObservations({ duration_ms: 11_000, ...extra });
      assert.equal(found.message, 'Step "Probe" took 11.0s. Buyers expect sub-5s responses.');
      assert.deepEqual(found.evidence, { step: 'Probe', duration_ms: 11_000 });
    });
  }

  test('skipped steps, including re-graded peers, are still ignored', () => {
    const found = slowObservations({
      skipped: true,
      duration_ms: 60_000,
      request_count: 5,
      max_request_duration_ms: 30_000,
    });
    assert.deepEqual(found, []);
  });

  test('the timer keeps the count and the slowest request', () => {
    const requests = createRequestTimer();
    assert.equal(requests.timing(), undefined);
    for (const ms of [5, 90, 20]) requests.record(ms);
    assert.deepEqual(requests.timing(), { request_count: 3, max_request_duration_ms: 90 });
  });

  test('the rate-limit observer times each request and leaves the retry_after wait out', async () => {
    const durations = [];
    let calls = 0;
    const client = {
      async executeTask() {
        calls++;
        return calls === 3
          ? { success: false, adcp_error: { code: 'RATE_LIMITED', message: 'slow down', retry_after: 1 } }
          : { success: true, data: {} };
      },
    };
    const observer = new RateLimitTripObserver(client, {
      sleep: () => new Promise(resolve => setTimeout(resolve, 300)),
      onRequest: ms => durations.push(ms),
    });
    const observation = await observer.run({
      trip_target_task: 'create_media_buy',
      trip_target_sample_request: {},
      max_attempts: 50,
    });
    assert.equal(observation.status, 'completed');
    assert.equal(durations.length, 4);
    assert.ok(Math.max(...durations) < 300, `retry_after wait leaked into a request: ${durations}`);
  });
});
