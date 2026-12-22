/**
 * adcp-client#3846: the Zod generator derives which arms of the untagged
 * `core/async-response-data.json` union each webhook `task_type` may carry,
 * from the manifest's per-task result files, and rebuilds
 * MCPWebhookPayloadSchema as a discriminated union on `task_type`. Sources
 * here are inline fixtures injected through the reader parameter.
 */
const assert = require('node:assert/strict');
const test = require('node:test');
const { runHarness } = require('./helpers/codegen-source-closure');

const SOURCE_BASE = 'https://schemas.example/3.3.0/';
const SHARED_SUBMITTED_REF = `${SOURCE_BASE}core/shared-submitted.json`;

function unionArm(title, file) {
  return { title, $ref: `${SOURCE_BASE}${file}` };
}

const UNION_ARMS = [
  unionArm('TaskAResponse', 'x/task-a-response.json'),
  unionArm('TaskAAsyncWorking', 'x/task-a-async-response-working.json'),
  unionArm('SharedSubmitted', 'core/shared-submitted.json'),
  unionArm('TaskBResponse', 'x/task-b-response.json'),
  unionArm('TaskBRejected', 'x/task-b-rejected.json'),
  unionArm('TaskDResult', 'x/task-d-result.json'),
];

const SOURCES = {
  'core/async-response-data.json#': { $id: `${SOURCE_BASE}core/async-response-data.json`, anyOf: UNION_ARMS },
  'core/mcp-webhook-payload.json#/properties/task_type': { $ref: `${SOURCE_BASE}enums/task-type.json` },
  'core/mcp-webhook-payload.json#/properties/result': { $ref: `${SOURCE_BASE}core/async-response-data.json` },
  'enums/task-type.json#': { enum: ['task_a', 'task_b', 'task_c', 'task_d'] },
  'manifest.json#': {
    tools: {
      task_a: {
        response_schema: 'x/task-a-response.json',
        async_response_schemas: ['x/task-a-async-response-working.json', 'x/task-a-async-response-submitted.json'],
      },
      task_b: {
        response_schema: 'x/task-b-response.json',
        async_response_schemas: ['x/task-b-async-response-submitted.json'],
      },
      task_c: { response_schema: 'x/task-c-response.json', async_response_schemas: [] },
    },
    task_result_resolution: { terminal_schema_overrides: { task_d: 'x/task-d-result.json' } },
  },
  'x/task-a-response.json#': { type: 'object' },
  'x/task-a-async-response-working.json#': { type: 'object' },
  // Aliases of a shared arm, as compact lifecycle tasks are in AdCP 3.3.
  'x/task-a-async-response-submitted.json#': { allOf: [{ $ref: SHARED_SUBMITTED_REF }] },
  'x/task-b-async-response-submitted.json#': { allOf: [{ $ref: SHARED_SUBMITTED_REF }] },
  // A terminal response that references its rejected outcome, as get_products does.
  'x/task-b-response.json#': { if: { required: ['status'] }, then: { $ref: `${SOURCE_BASE}x/task-b-rejected.json` } },
  'x/task-c-response.json#': { type: 'object' },
  'x/task-d-result.json#': { type: 'object' },
};

const GENERATED_CONTENT = `export const TaskAResponseSchema = z.object({ kind: z.literal("a") }).passthrough();

export const TaskBResponseSchema = z.object({ kind: z.literal("b") }).passthrough();

export const AdCPAsyncResponseDataSchema = z.union([TaskAResponseSchema, TaskBResponseSchema]);

export const MCPWebhookPayloadSchema = z.object({
    task_type: z.union([z.literal("task_a"), z.literal("task_b"), z.literal("task_c")]),
    result: AdCPAsyncResponseDataSchema.optional()
}).passthrough();
`;

function deriveDispatch(sources) {
  return runHarness(
    `
    const outcome = attempt(() => __test__.webhookResultDispatchFromSource(reader(data.sources)));
    if (outcome.error) return outcome;
    return {
      armsByTaskType: Object.fromEntries(outcome.value.armsByTaskType),
      uncoveredTaskTypes: outcome.value.uncoveredTaskTypes,
    };
    `,
    { sources }
  );
}

test('derives each task type arms from its manifest result files, in union order', () => {
  assert.deepEqual(deriveDispatch(SOURCES), {
    armsByTaskType: {
      task_a: ['TaskAResponseSchema', 'TaskAAsyncWorkingSchema', 'SharedSubmittedSchema'],
      task_b: ['SharedSubmittedSchema', 'TaskBResponseSchema', 'TaskBRejectedSchema'],
      task_d: ['TaskDResultSchema'],
    },
    uncoveredTaskTypes: ['task_c'],
  });
});

test('fails generation when no task type claims a union arm', () => {
  const sources = {
    ...SOURCES,
    'core/async-response-data.json#': {
      ...SOURCES['core/async-response-data.json#'],
      anyOf: [...UNION_ARMS, unionArm('OrphanResponse', 'x/orphan-response.json')],
    },
  };
  const outcome = deriveDispatch(sources);
  assert.match(outcome.error, /no task type claims x\/orphan-response\.json/);
});

test('fails generation when the envelope no longer tags the untagged union with the task-type enum', () => {
  const sources = {
    ...SOURCES,
    'core/mcp-webhook-payload.json#/properties/result': { $ref: `${SOURCE_BASE}core/task-result.json` },
  };
  assert.match(deriveDispatch(sources).error, /webhook result dispatch needs review/);
});

test('emits an envelope that validates result against the arms of its task_type only', () => {
  const checks = runHarness(
    `
    const dispatch = {
      armsByTaskType: new Map([['task_a', ['TaskAResponseSchema']], ['task_b', ['TaskBResponseSchema']]]),
      uncoveredTaskTypes: ['task_c'],
    };
    const emitted = __test__.postProcessWebhookResultDispatch(data.content, dispatch);
    const { MCPWebhookPayloadSchema: schema } = await load('webhook', emitted);
    const accepts = (task_type: string, result?: unknown) => schema.safeParse({ task_type, result }).success;
    return {
      ownArm: accepts('task_a', { kind: 'a' }),
      otherTaskArm: accepts('task_a', { kind: 'b' }),
      uncoveredTask: accepts('task_c', { kind: 'b' }),
      noResult: accepts('task_b'),
      documented: emitted.includes('{@link MCPWebhookPayloadSchema}'),
    };
    `,
    { content: GENERATED_CONTENT }
  );
  assert.deepEqual(checks, {
    ownArm: true,
    otherTaskArm: false,
    uncoveredTask: true,
    noResult: true,
    documented: true,
  });
});

test('fails generation when MCPWebhookPayloadSchema no longer carries the untagged result', () => {
  const content = GENERATED_CONTENT.replace('result: AdCPAsyncResponseDataSchema.optional()', 'result: z.unknown()');
  const outcome = runHarness(
    `return attempt(() => __test__.postProcessWebhookResultDispatch(data.content, { armsByTaskType: new Map(), uncoveredTaskTypes: [] }));`,
    { content }
  );
  assert.match(outcome.error, /no longer has an untagged result/);
});
