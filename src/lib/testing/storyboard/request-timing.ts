/**
 * Per-request timing for steps that send more than one request.
 *
 * A step's \`duration_ms\` is the wall-clock time of the whole step. When the
 * runner sends many requests in one step (replay pairs, a rate-limit flood,
 * product pages), that total says nothing about how fast the agent answers, so
 * the runner also records how many requests it sent and how long the slowest
 * one took.
 */
export interface RequestTiming {
  request_count: number;
  max_request_duration_ms: number;
}

export function createRequestTimer(): {
  record: (durationMs: number) => void;
  /** \`undefined\` until a request has been recorded. */
  timing: () => RequestTiming | undefined;
} {
  let count = 0;
  let slowest = 0;
  return {
    record(durationMs) {
      count++;
      slowest = Math.max(slowest, durationMs);
    },
    timing: () => (count > 0 ? { request_count: count, max_request_duration_ms: slowest } : undefined),
  };
}
