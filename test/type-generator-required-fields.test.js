const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');

const REPO_ROOT = path.resolve(__dirname, '..');
const CORE_SCHEMA_DIR = path.join(REPO_ROOT, 'schemas/cache/latest/core');
const CORE_TYPES_PATH = path.join(REPO_ROOT, 'src/lib/types/core.generated.ts');
const TOOL_TYPES_PATH = path.join(REPO_ROOT, 'src/lib/types/tools.generated.ts');

test('CommittedMediaBuy keeps rc.6 name metadata in aggregate TS and Zod output', () => {
  const coreTypes = fs.readFileSync(CORE_TYPES_PATH, 'utf8');
  const toolsTypes = fs.readFileSync(TOOL_TYPES_PATH, 'utf8');
  const declaration = coreTypes.match(/export interface CommittedMediaBuy \{[\s\S]*?\n\}/)?.[0];
  assert.ok(declaration, 'CommittedMediaBuy declaration is generated');
  assert.match(declaration, /@minLength 1[\s\S]*media_buy_id: string;/);
  assert.match(declaration, /@minLength 1[\s\S]*@maxLength 255[\s\S]*@pattern \\S[\s\S]*name\?: string;/);
  assert.match(declaration, /@minimum 1[\s\S]*revision: number;/);
  assert.match(declaration, /@format date-time[\s\S]*confirmed_at\?: string \| null;/);
  assert.match(toolsTypes, /import type \{[\s\S]*?\bCommittedMediaBuy,/);
  assert.match(toolsTypes, /export type \{[^\n]*\bCommittedMediaBuy,/);

  const changeTerms = coreTypes.match(/export type BudgetChangeConstraints = \{[\s\S]*?\n\);/)?.[0];
  assert.ok(changeTerms, 'authoritative change-term constraints are generated');
  assert.match(changeTerms, /kind: 'budget';/);
  assert.match(changeTerms, /max_delta_percent\?: number;/);
  assert.match(changeTerms, /\| \{ max_delta_amount: Money \}/);
  assert.match(changeTerms, /\| \{ max_delta_percent: number \}/);

  const {
    CommittedMediaBuySchema,
    MediaBuyChangeTermConstraintsSchema,
  } = require('../dist/lib/types/schemas.generated.js');
  assert.equal(CommittedMediaBuySchema.shape.media_buy_id.safeParse('').success, false);
  assert.equal(CommittedMediaBuySchema.shape.name.safeParse('Campaign display name').success, true);
  assert.equal(CommittedMediaBuySchema.shape.name.safeParse('   ').success, false);
  assert.equal(CommittedMediaBuySchema.shape.name.safeParse('x'.repeat(256)).success, false);
  assert.equal(CommittedMediaBuySchema.shape.revision.safeParse(0).success, false);
  assert.equal(CommittedMediaBuySchema.shape.confirmed_at.safeParse('not-a-date').success, false);

  for (const kind of ['budget', 'flight', 'package_count', 'effective_timing']) {
    assert.equal(MediaBuyChangeTermConstraintsSchema.safeParse({ kind }).success, false, `${kind} requires a bound`);
  }
  for (const value of [
    { kind: 'budget', max_delta_percent: 0 },
    { kind: 'flight', earliest_result: '2026-09-24T00:00:00Z' },
    { kind: 'package_count', max_additions: 0 },
    { kind: 'effective_timing', earliest_effective_at: '2026-09-24T00:00:00Z' },
  ]) {
    assert.equal(MediaBuyChangeTermConstraintsSchema.safeParse(value).success, true);
  }
});

function runGeneratorHarness(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-required-fields-'));
  const script = path.join(dir, 'harness.ts');
  const output = path.join(dir, 'output.json');
  fs.writeFileSync(
    script,
    source
      .replaceAll('__GENERATOR__', JSON.stringify(path.join(REPO_ROOT, 'scripts/generate-types.ts')))
      .replaceAll('__ZOD_GENERATOR__', JSON.stringify(path.join(REPO_ROOT, 'scripts/generate-zod-from-ts.ts')))
      .replaceAll('__REPO_ROOT__', JSON.stringify(REPO_ROOT))
      .replaceAll('__OUTPUT__', JSON.stringify(output))
  );
  try {
    const result = spawnSync('npx', ['tsx', script], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(result.status, 0, `harness failed:\n${result.stderr}\n${result.stdout}`);
    return JSON.parse(fs.readFileSync(output, 'utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('generated date-time schemas consistently use JSON Schema format validation', () => {
  const generated = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/types/schemas.generated.ts'), 'utf8');
  assert.equal(
    (generated.match(/z\.iso\.datetime\s*\(/g) ?? []).length,
    0,
    'all date-times use the RFC 3339 predicate'
  );
});

test('date-time reconciliation covers both Zod projections and preserves wrappers', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { __test__ } from __ZOD_GENERATOR__;

const input = \`export const FixtureSchema = z.object({
    created_at: z.iso.datetime(),
    start_time: z.iso.datetime().optional(),
    end_time: z.iso.datetime({ offset: true }).nullable(),
    confirmed_at: z.iso.datetime().optional().nullable()
});\`;
const once = __test__.postProcessJsonSchemaDateTimeFormats(input);
const twice = __test__.postProcessJsonSchemaDateTimeFormats(once);
writeFileSync(__OUTPUT__, JSON.stringify({ once, twice }));
`);

  const dateTime = 'z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time")';
  assert.equal(result.twice, result.once, 'date-time reconciliation is idempotent');
  assert.doesNotMatch(result.once, /z\.iso\.datetime\s*\(/);
  assert.ok(result.once.includes(`created_at: ${dateTime},`));
  assert.ok(result.once.includes(`start_time: ${dateTime}.optional(),`));
  assert.ok(result.once.includes(`end_time: ${dateTime}.nullable(),`));
  assert.ok(result.once.includes(`confirmed_at: ${dateTime}.optional().nullable()`));
});

test('canonical primitive reconciliation follows titled nested schemas into their generated blocks', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { postProcessCanonicalPrimitiveConstraints } from __ZOD_GENERATOR__;

const input = \`export const CommitmentSubmittedSchema = z.object({
    status: z.literal("submitted"),
    task_id: z.string(),
    message: z.string().optional()
}).passthrough();

export const ProductPurchaseImpressionsSchema = z.number();

export const CommittedMediaBuySchema = z.object({
    status: z.literal("completed"),
    media_buy_id: z.string(),
    name: z.string().optional(),
    revision: z.number(),
    confirmed_at: z.string().optional().nullable()
}).passthrough();

export const MediaBuyCommitmentResponseSchema = z.union([
    CommittedMediaBuySchema,
    CommitmentSubmittedSchema
]);

export const GetProductsRequestSchema = z.object({
    adcp_version: z.string().optional(),
    adcp_major_version: z.number().optional()
}).passthrough();

export const GetProductsResponseSchema = z.object({
    message: z.string().optional(),
    timestamp: z.string().optional(),
    governance_context: z.string().optional(),
    adcp_version: z.string().optional(),
    adcp_major_version: z.number().optional()
}).passthrough();\`;
const once = postProcessCanonicalPrimitiveConstraints(input);
const twice = postProcessCanonicalPrimitiveConstraints(once);
writeFileSync(__OUTPUT__, JSON.stringify({ once, twice }));
`);

  assert.equal(result.twice, result.once, 'canonical constraint reconciliation is idempotent');
  assert.match(result.once, /task_id: z\.string\(\)\.min\(1\)/);
  assert.match(result.once, /message: z\.string\(\)\.max\(2000\)\.optional\(\)/);
  assert.match(result.once, /ProductPurchaseImpressionsSchema = z\.number\(\)\.gte\(0\)/);
  assert.match(result.once, /media_buy_id: z\.string\(\)\.min\(1\)/);
  assert.match(result.once, /name: z\.string\(\)\.min\(1\)\.max\(255\)\.regex\(new RegExp\("\\\\S"\)\)\.optional\(\)/);
  assert.match(result.once, /revision: z\.number\(\)\.int\(\)\.gte\(1\)/);
  assert.match(result.once, /confirmed_at: z\.string\(\)\.refine\(adcpJsonSchemaDateTime/);
  assert.match(result.once, /adcp_version: z\.string\(\)\.regex\(new RegExp/);
  assert.match(result.once, /adcp_major_version: z\.number\(\)\.int\(\)\.gte\(1\)\.lte\(99\)/);
  assert.match(result.once, /timestamp: z\.string\(\)\.refine\(adcpJsonSchemaDateTime/);
  assert.match(result.once, /governance_context: z\.string\(\)\.min\(1\)\.max\(4096\)\.regex\(new RegExp/);
});

test('canonical primitive reconciliation matches a property name used twice in one schema by its path', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { postProcessCanonicalPrimitiveConstraints } from __ZOD_GENERATOR__;

const input = \`export const BrandReferenceSchema = z.object({
    domain: z.string(),
    brand_kit_override: z.object({
        colors: z.object({
            primary: z.string().optional(),
            secondary: z.string().optional(),
            accent: z.string().optional()
        }).passthrough().optional(),
        fonts: z.object({
            primary: z.union([z.string(), z.object({
                    family: z.string()
                }).passthrough()]).optional()
        }).passthrough().optional()
    }).passthrough().optional()
}).passthrough();

export const ReportingRevisionSchema = z.object({
    data_through: z.string().nullable()
}).passthrough();

export const ReportingObligationSchema = z.object({
    revision_count: z.number()
}).passthrough();

export const TargetingModificationSchema = z.union([z.object({
        path: z.string()
    }).passthrough()]);
\`;
const once = postProcessCanonicalPrimitiveConstraints(input);
const twice = postProcessCanonicalPrimitiveConstraints(once);
writeFileSync(__OUTPUT__, JSON.stringify({ once, twice }));
`);

  assert.equal(result.twice, result.once, 'path reconciliation is idempotent');
  const [colors, fonts] = result.once.split('fonts:');
  for (const role of ['primary', 'secondary', 'accent']) {
    assert.ok(colors.includes(`${role}: z.string().regex(new RegExp("^#[0-9a-fA-F]{6}$")).optional()`), role);
  }
  assert.match(fonts, /primary: z\.union\(\[z\.string\(\), z\.object/, 'a font keeps its own contract');
  assert.match(result.once, /data_through: z\.string\(\)\.refine\(adcpJsonSchemaDateTime, "[^"]+"\)\.nullable\(\)/);
  assert.match(
    result.once,
    /revision_count: z\.number\(\)\.int\(\)\.gte\(0\)/,
    'a conditional does not erase the bound'
  );
  assert.match(result.once, /path: z\.string\(\)\n/, 'union arms that disagree leave the property alone');
});

test('issue #2674 array fields match their relaxed public Zod types', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { relaxZodCompatibilityArrayTypes } from __GENERATOR__;

const input = \`export type Product = {
} & (NamedFormatProduct | CanonicalFormatProduct) & {
  publisher_properties: [
    PublisherPropertySelector & {},
    ...(PublisherPropertySelector & {})[]
  ];
  placements?: [Placement, ...Placement[]];
};
export interface NamedFormatProduct {}
export interface CanonicalFormatProduct {}
positions?: [DisclosurePosition, ...DisclosurePosition[]];\`;
writeFileSync(__OUTPUT__, JSON.stringify({ output: relaxZodCompatibilityArrayTypes(input) }));
`);

  assert.match(result.output, /publisher_properties: \(PublisherPropertySelector & \{\}\)\[\];/);
  assert.match(result.output, /positions\?: DisclosurePosition\[\];/);
  assert.match(result.output, /placements\?: \[Placement, \.\.\.Placement\[\]\];/);
  assert.doesNotMatch(result.output, /NamedFormatProduct \| CanonicalFormatProduct/);
});

test('issue #2674 preserves Product marker fields when either marker becomes non-empty', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { relaxZodCompatibilityArrayTypes } from __GENERATOR__;

const input = \`export type Product = {} & (NamedFormatProduct | CanonicalFormatProduct) & {
  product_id: string;
};
export interface NamedFormatProduct {
  named_format_id: string;
}
export interface CanonicalFormatProduct {}\`;
writeFileSync(__OUTPUT__, JSON.stringify({ output: relaxZodCompatibilityArrayTypes(input) }));
`);

  assert.match(result.output, /NamedFormatProduct \| CanonicalFormatProduct/);
  assert.match(result.output, /named_format_id: string;/);
});

test('TransformerParam defaults and enumerable option values retain arbitrary JSON types (#2704)', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { postProcessTransformerParamJsonValues } from __ZOD_GENERATOR__;

const input = \`export const TransformerParamSchema = z.object({
    options: z.array(z.object({ value: JsonValueSchema })).optional(),
    default: JsonValueSchema.optional(),
});
export const NextSchema = z.object({ value: z.object({}).passthrough() });\`;
writeFileSync(__OUTPUT__, JSON.stringify({ output: postProcessTransformerParamJsonValues(input) }));
`);

  assert.match(result.output, /value: z\.json\(\)/);
  assert.match(result.output, /default: z\.json\(\)\.optional\(\)/);
  assert.match(result.output, /NextSchema = z\.object\(\{ value: z\.object/);
});

test('TransformerParam public types use recursive JSON values in aggregate tool output (#2704)', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { normalizeTransformerParamJsonValueTypes } from __GENERATOR__;

const input = \`export type TransformerParam = {} & {
  options?: { value: {}; label?: string }[];
  default?: {};
}
export interface NextType { value: {}; }\`;
writeFileSync(__OUTPUT__, JSON.stringify({ output: normalizeTransformerParamJsonValueTypes(input) }));
`);

  assert.match(result.output, /export type JsonValue = string \| number \| boolean \| null/);
  assert.match(result.output, /value: JsonValue/);
  assert.match(result.output, /default\?: JsonValue/);
  assert.match(result.output, /NextType \{ value: \{\}/);
});

test('generated TransformerParamSchema accepts scalar, array, object, and null JSON values (#2704)', () => {
  const { TransformerParamSchema } = require('../dist/lib/types/schemas.generated.js');
  const values = ['voice-1', 1.25, true, null, ['a', 2], { provider: 'example' }];

  for (const value of values) {
    assert.strictEqual(
      TransformerParamSchema.safeParse({
        field: 'voice',
        type: 'string',
        value_source: 'enumerable',
        default: value,
        options: [{ value }],
      }).success,
      true,
      `expected ${JSON.stringify(value)} to remain valid JSON`
    );
  }

  for (const value of [undefined, () => true, 1n, Symbol('not-json'), Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.strictEqual(
      TransformerParamSchema.safeParse({
        field: 'voice',
        type: 'string',
        value_source: 'enumerable',
        options: [{ value }],
      }).success,
      false
    );
  }
});

test('PostalCountrySystem propagates unconditional requirements into every anyOf branch', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { preservePostalCountrySystemRequiredness } from __GENERATOR__;

const schema = {
  title: 'Postal Country System',
  type: 'object',
  properties: { country: { type: 'string' }, system: { type: 'string' } },
  required: ['country', 'system'],
  anyOf: [
    { properties: { country: { const: 'US' }, system: { const: 'zip' } } },
    { properties: { country: { const: 'GB' }, system: { const: 'outward' } } },
  ],
};
const transformed = preservePostalCountrySystemRequiredness(schema);
writeFileSync(__OUTPUT__, JSON.stringify({
  branches: transformed.anyOf.map((branch: any) => branch.required),
  originalBranchesRemainUntouched: schema.anyOf.every((branch: any) => branch.required === undefined),
}));
`);

  assert.deepEqual(result.branches, [
    ['country', 'system'],
    ['country', 'system'],
  ]);
  assert.equal(result.originalBranchesRemainUntouched, true);
});

test('codegen ignores annotation-only x-* allOf members without collapsing the structural type', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { enforceStrictSchema } from __GENERATOR__;

const transformed = enforceStrictSchema({
  type: 'object',
  properties: {
    creative_id: { type: 'string' },
    action: { type: 'string' },
  },
  required: ['creative_id', 'action'],
  allOf: [{
    'x-adcp-validation': {
      verifier_constraints: { revision_echo: { must_equal_request: true } },
    },
  }],
});
writeFileSync(__OUTPUT__, JSON.stringify(transformed));
`);

  assert.deepEqual(Object.keys(result.properties), ['creative_id', 'action']);
  assert.deepEqual(result.required, ['creative_id', 'action']);
  assert.equal(result.allOf, undefined);
});

test('codegen keeps lexical anyOf constraints from creating impossible string intersections', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { enforceStrictSchema } from __GENERATOR__;

const transformed = enforceStrictSchema({
  type: 'string',
  anyOf: [
    { format: 'uri-template' },
    { format: 'uri', pattern: '^https?://' },
    { pattern: '^https?://[^\\\\s]+$' },
  ],
});
writeFileSync(__OUTPUT__, JSON.stringify(transformed));
`);

  assert.equal(result.type, 'string');
  assert.equal(result.anyOf, undefined);
});

test('PostalArea preserves the native branch fields and non-empty values type', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds, enforceStrictSchema } from __GENERATOR__;

const source = JSON.parse(
  readFileSync(path.join(__REPO_ROOT__, 'schemas/cache/latest/core/postal-area.json'), 'utf8')
);
const transformed = applyCodegenSchemaWorkarounds(source, 'PostalArea');
const native = transformed.anyOf.find((branch: any) => branch.title === 'Postal Country Area');
const nested = enforceStrictSchema({ type: 'object', properties: { postal: source } })
  .properties.postal.anyOf.find((branch: any) => branch.title === 'Postal Country Area');
writeFileSync(__OUTPUT__, JSON.stringify({
  hasAllOf: Array.isArray(native.allOf),
  required: native.required,
  properties: Object.keys(native.properties),
  valuesMinItems: native.properties.values.minItems,
  valuesTsType: native.properties.values.tsType,
  nestedHasAllOf: Array.isArray(nested.allOf),
  nestedProperties: Object.keys(nested.properties),
}));
`);

  assert.equal(result.hasAllOf, false);
  assert.deepEqual(result.required, ['country', 'system', 'values']);
  assert.deepEqual(result.properties, ['country', 'system', 'values']);
  assert.equal(result.valuesMinItems, 1);
  assert.equal(result.valuesTsType, '[string, ...string[]]');
  assert.equal(result.nestedHasAllOf, false);
  assert.deepEqual(result.nestedProperties, ['country', 'system', 'values']);
});

test('GetMediaBuysResponse folds creative approval refinements without dropping base fields', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds } from __GENERATOR__;

const source = JSON.parse(
  readFileSync(path.join(__REPO_ROOT__, 'schemas/cache/latest/media-buy/get-media-buys-response.json'), 'utf8')
);
const transformed = applyCodegenSchemaWorkarounds(source, 'GetMediaBuysResponse');
const approval = transformed.properties.media_buys.items.properties.packages.items
  .properties.creative_approvals.items;
const indicatorTypeOverlay = (approval.properties.indicators.items.allOf ?? [])
  .find((member: any) => member.properties?.type);
const evaluatedTypeOverlay = (approval.properties.indicator_types_evaluated.items.allOf ?? [])
  .find((member: any) => member.enum);
writeFileSync(__OUTPUT__, JSON.stringify({
  hasAllOf: Array.isArray(approval.allOf),
  required: approval.required,
  properties: Object.keys(approval.properties),
  indicatorTypes: evaluatedTypeOverlay.enum,
  indicatorKinds: indicatorTypeOverlay.properties.type.enum,
}));
`);

  assert.equal(result.hasAllOf, false);
  assert.ok(result.required.includes('creative_id'));
  assert.ok(result.required.includes('approval_status'));
  for (const field of [
    'creative_id',
    'approval_status',
    'rejection_reason',
    'approval_scopes',
    'indicators',
    'indicator_types_evaluated',
    'indicators_as_of',
    'indicators_evaluated_scope',
  ]) {
    assert.ok(result.properties.includes(field), `${field} should remain in the approval shape`);
  }
  assert.deepEqual(result.indicatorTypes, ['creative_fatigue', 'creative_quality_opportunity']);
  assert.deepEqual(result.indicatorKinds, ['creative_fatigue', 'creative_quality_opportunity']);
});

test('ListCreativesResponse keeps assigned-package identity alongside indicator refinements', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds } from __GENERATOR__;

const source = JSON.parse(
  readFileSync(path.join(__REPO_ROOT__, 'schemas/cache/latest/creative/list-creatives-response.json'), 'utf8')
);
const transformed = applyCodegenSchemaWorkarounds(source, 'ListCreativesResponse');
const assignment = transformed.properties.creatives.items.properties.assignments
  .properties.assigned_packages.items;
writeFileSync(__OUTPUT__, JSON.stringify({
  hasAllOf: Array.isArray(assignment.allOf),
  required: assignment.required,
  properties: Object.keys(assignment.properties),
}));
`);

  assert.equal(result.hasAllOf, false);
  assert.ok(result.required.includes('package_id'));
  assert.ok(result.required.includes('assigned_at'));
  for (const field of [
    'package_id',
    'media_buy_id',
    'assigned_at',
    'approval_status',
    'rejection_reason',
    'approval_scopes',
    'indicators',
    'indicator_types_evaluated',
    'indicators_as_of',
    'indicators_evaluated_scope',
  ]) {
    assert.ok(result.properties.includes(field), `${field} should remain in the assignment shape`);
  }
});

test('refine_proposals result overlays preserve the canonical proposal base', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds, enforceStrictSchema } from __GENERATOR__;

const root = __REPO_ROOT__;
const source = JSON.parse(
  readFileSync(path.join(root, 'schemas/cache/latest/media-buy/refine-proposals-response.json'), 'utf8')
);
const transformed = enforceStrictSchema(applyCodegenSchemaWorkarounds(source, 'RefineProposalsResponse'));
// AdCP 3.3.0-beta.3 composes the protocol envelope at the root, so each materialized
// branch is { allOf: [envelope, branch] }; read the branch itself.
const unwrap = (branch: any) => (Array.isArray(branch?.allOf) ? branch.allOf.find((member: any) => member?.properties) ?? branch : branch);
const arms = transformed.oneOf.map(unwrap);
const completed = arms.filter((branch: any) => branch.properties?.status?.const === 'completed');
const submitted = arms.filter((branch: any) => branch.properties?.status?.const === 'submitted');
const branches = completed.flatMap((branch: any) => branch.properties.results.items.oneOf);

function inspectIntersection(schema: any) {
  const members = schema.allOf ?? [];
  const canonical = members.find((member: any) =>
    typeof member?.$ref === 'string' && member.$ref.endsWith('/core/canonical-proposal.json')
  );
  const overlay = members.find((member: any) => member?.properties || member?.required);
  return {
    hasCanonicalRef: Boolean(canonical),
    required: overlay?.required ?? [],
    status: overlay?.properties?.proposal_status?.const,
    hasExpiry: Boolean(overlay?.properties?.expires_at),
    hasParentProposalIdProperty: overlay?.properties?.parent_proposal_id?.type === 'string',
  };
}

writeFileSync(__OUTPUT__, JSON.stringify({
  completedCount: completed.length,
  completedRequired: completed.map((branch: any) => branch.required),
  completedMinResults: completed.map((branch: any) => branch.properties.results.minItems),
  completedHasTaskId: completed.map((branch: any) => 'task_id' in branch.properties),
  outcomes: completed.map((branch: any) => branch.properties.results.items.oneOf.map((arm: any) => arm.properties.outcome.const)),
  submittedCount: submitted.length,
  submittedOutcomes: submitted.map((branch: any) => branch.properties.results.items.oneOf.map((arm: any) => arm.properties.outcome.const)),
  revised: inspectIntersection(branches.find((arm: any) => arm.properties.outcome.const === 'revised').properties.proposals.items),
  partial: inspectIntersection(branches.find((arm: any) => arm.properties.outcome.const === 'partial').properties.proposals.items),
  finalized: inspectIntersection(branches.find((arm: any) => arm.properties.outcome.const === 'finalized').properties.proposal),
}));
`);

  assert.equal(result.completedCount, 2);
  for (const required of result.completedRequired) {
    assert.ok(required.includes('results'));
    assert.ok(required.includes('products'));
  }
  assert.deepEqual(result.completedMinResults, [1, 1]);
  assert.deepEqual(result.completedHasTaskId, [false, false]);
  assert.deepEqual(result.outcomes, [['revised', 'partial', 'unable'], ['finalized']]);
  assert.equal(result.submittedCount, 2);
  assert.deepEqual(result.submittedOutcomes, [['revised', 'partial', 'unable'], ['finalized']]);

  for (const arm of [result.revised, result.partial, result.finalized]) {
    assert.equal(arm.hasCanonicalRef, true);
    assert.ok(arm.required.includes('proposal_status'));
    assert.ok(arm.required.includes('parent_proposal_id'));
    assert.equal(arm.hasParentProposalIdProperty, true);
  }
  assert.equal(result.revised.status, 'draft');
  assert.equal(result.partial.status, 'draft');
  assert.equal(result.finalized.status, 'committed');
  assert.ok(result.finalized.required.includes('expires_at'));
  assert.equal(result.finalized.hasExpiry, true);
});

test('CanonicalProposal exposes beta.5 budget guidance and forecast fields', () => {
  const source = ts.createSourceFile(
    CORE_TYPES_PATH,
    fs.readFileSync(CORE_TYPES_PATH, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const proposal = source.statements.find(
    statement => ts.isInterfaceDeclaration(statement) && statement.name.text === 'CanonicalProposal'
  );
  assert.ok(proposal, 'CanonicalProposal should be emitted from its authoritative schema');

  const property = name =>
    proposal.members.find(
      member =>
        ts.isPropertySignature(member) &&
        (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
        member.name.text === name
    );
  const guidance = property('total_budget_guidance');
  assert.ok(guidance?.questionToken, 'total_budget_guidance should be optional');
  assert.ok(ts.isTypeLiteralNode(guidance.type), 'total_budget_guidance should retain its object shape');
  assert.deepEqual(
    guidance.type.members.map(member => member.name.text),
    ['min', 'recommended', 'max', 'currency']
  );
  const currency = guidance.type.members.find(member => member.name.text === 'currency');
  assert.equal(currency.questionToken, undefined, 'guidance currency should remain required');
  assert.equal(currency.type.kind, ts.SyntaxKind.StringKeyword);

  const forecast = property('forecast');
  assert.ok(forecast?.questionToken, 'forecast should be optional');
  assert.ok(ts.isTypeReferenceNode(forecast.type));
  assert.equal(forecast.type.typeName.text, 'CanonicalDeliveryForecast');
});

// AdCP 4.0 removed the products-only outcome; the generator still handles the 3.3 document.
test('request_proposals outcome branches retain products and legacy continuation fields', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds, enforceStrictSchema } from __GENERATOR__;

const source = JSON.parse(
  readFileSync(path.join(__REPO_ROOT__, 'schemas/cache/3.3.7/media-buy/request-proposals-response.json'), 'utf8')
);
const transformed = enforceStrictSchema(applyCodegenSchemaWorkarounds(source, 'RequestProposalsResponse'));
// AdCP 3.3.0-beta.3 composes the protocol envelope at the root, so each materialized
// branch is { allOf: [envelope, branch] }; read the branch itself.
const unwrap = (branch: any) => (Array.isArray(branch?.allOf) ? branch.allOf.find((member: any) => member?.properties) ?? branch : branch);
const arms = transformed.oneOf.map(unwrap);
const proposed = arms.find(
  (branch: any) => branch.properties?.outcome?.const === 'proposed'
);
const productsAvailable = arms.find(
  (branch: any) => branch.properties?.outcome?.const === 'products_available'
);
const legacyCreate = productsAvailable.properties.purchase_continuation.oneOf.find(
  (branch: any) => branch.properties?.kind?.const === 'legacy_create'
);
writeFileSync(__OUTPUT__, JSON.stringify({
  branchCount: transformed.oneOf.length,
  productsAvailableRequired: productsAvailable.required,
  productsAvailableProperties: Object.keys(productsAvailable.properties),
  productsMinItems: productsAvailable.properties.products.minItems,
  proposedForbidsContinuation: proposed.properties.purchase_continuation === false,
  productsAvailableForbidsProposals: productsAvailable.properties.proposals === false,
  continuationRequired: legacyCreate.required,
  continuationProperties: Object.keys(legacyCreate.properties),
}));
`);

  assert.equal(result.branchCount, 4);
  assert.ok(result.productsAvailableRequired.includes('products'));
  assert.ok(result.productsAvailableRequired.includes('purchase_continuation'));
  assert.ok(result.productsAvailableProperties.includes('purchase_continuation'));
  assert.equal(result.productsMinItems, 1);
  assert.equal(result.proposedForbidsContinuation, true);
  assert.equal(result.productsAvailableForbidsProposals, true);
  assert.ok(result.continuationRequired.includes('continuation_token'));
  assert.ok(result.continuationRequired.includes('losses'));
  assert.ok(result.continuationProperties.includes('product_ids'));
});

test('decline_proposals result branches retain shared fields beside an open unable arm', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds, enforceStrictSchema } from __GENERATOR__;

const source = JSON.parse(
  readFileSync(path.join(__REPO_ROOT__, 'schemas/cache/latest/media-buy/decline-proposals-response.json'), 'utf8')
);
const transformed = enforceStrictSchema(applyCodegenSchemaWorkarounds(source, 'DeclineProposalsResponse'));
// AdCP 3.3.0-beta.3 composes the protocol envelope at the root, so each materialized
// branch is { allOf: [envelope, branch] }; read the branch itself.
const unwrap = (branch: any) => (Array.isArray(branch?.allOf) ? branch.allOf.find((member: any) => member?.properties) ?? branch : branch);
const branches = transformed.oneOf.map(unwrap).map((response: any) => response.properties.results.items.oneOf);
writeFileSync(__OUTPUT__, JSON.stringify({
  branches: branches.map((arms: any[]) => arms.map((arm: any) => ({
    outcome: arm.properties.outcome.const,
    required: arm.required,
    properties: Object.keys(arm.properties),
  }))),
}));
`);

  assert.equal(result.branches.length, 2, 'completed and submitted envelopes should both retain result arms');
  for (const arms of result.branches) {
    const declined = arms.find(arm => arm.outcome === 'declined');
    const unable = arms.find(arm => arm.outcome === 'unable');
    assert.ok(declined.required.includes('proposal_id'));
    assert.ok(declined.required.includes('outcome'));
    assert.ok(declined.properties.includes('proposal_id'));
    assert.ok(!declined.properties.includes('reason'));
    assert.ok(unable.required.includes('proposal_id'));
    assert.ok(unable.required.includes('outcome'));
    assert.ok(unable.required.includes('reason'));
    assert.ok(unable.properties.includes('proposal_id'));
    assert.ok(unable.properties.includes('reason'));
  }
});

test('mutual-exclusion rewrite leaves branches with unsupported validators intact', () => {
  const result = runGeneratorHarness(`
import { writeFileSync } from 'node:fs';
import { enforceStrictSchema } from __GENERATOR__;

const source = {
  type: 'object',
  properties: {
    outcome: { type: 'string' },
    proposal_id: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['proposal_id', 'outcome'],
  oneOf: [
    {
      properties: { outcome: { const: 'declined' } },
      required: ['outcome'],
      not: { required: ['reason'] },
    },
    {
      properties: { outcome: { const: 'unable' } },
      required: ['outcome', 'reason'],
      dependentRequired: { reason: ['proposal_id'] },
    },
  ],
};
const transformed = enforceStrictSchema(source);
writeFileSync(__OUTPUT__, JSON.stringify({
  retainsDependentRequired: transformed.oneOf[1].dependentRequired,
  openArmHasOwnType: Object.hasOwn(transformed.oneOf[1], 'type'),
}));
`);

  assert.deepEqual(result.retainsDependentRequired, { reason: ['proposal_id'] });
  assert.equal(result.openArmHasOwnType, false, 'unsupported branch validators must prevent the rewrite');
});

test('GetMediaBuyDeliveryResponse isolates optional breakdown identifiers under unique compat titles', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds } from __GENERATOR__;

const root = __REPO_ROOT__;
const specs = [
  ['by_catalog_item', 'Get Media Buy Delivery Catalog Item Metrics', ['content_id']],
  ['by_keyword', 'Get Media Buy Delivery Keyword Metrics', ['keyword', 'match_type']],
  ['by_geo', 'Get Media Buy Delivery Geo Metrics', ['geo_level', 'geo_code']],
  ['by_device_type', 'Get Media Buy Delivery Device Type Metrics', ['device_type']],
  ['by_device_platform', 'Get Media Buy Delivery Device Platform Metrics', ['device_platform']],
  ['by_audience', 'Get Media Buy Delivery Audience Metrics', ['audience_id', 'audience_source']],
  ['by_placement', 'Get Media Buy Delivery Placement Metrics', ['placement_id']],
];

function read(relative: string) {
  return JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
}

function inspect(schema: any) {
  const packageItems = schema.properties.media_buy_deliveries.items.properties.by_package.items;
  const members = [packageItems, ...(packageItems.allOf ?? [])];
  const packageDetails = members.find((member: any) => specs.some(([name]) => member?.properties?.[name]));
  const properties = packageDetails.properties;
  const breakdowns = Object.fromEntries(specs.map(([name, expectedTitle, optionalFields]) => {
    const item = properties[name].items;
    const required = [...(item.required ?? []), ...(item.allOf ?? []).flatMap((member: any) => member.required ?? [])];
    return [name, {
      title: item.title,
      expectedTitle,
      optionalFieldsAbsent: optionalFields.every((field: string) => !required.includes(field)),
      metricRequirementsMatchCanonical: required.includes('spend') && !required.includes('impressions'),
      hasCanonicalId: Object.hasOwn(item, '$id'),
    }];
  }));
  return {
    breakdowns,
    responseCurrencyAbsent: !(schema.required ?? []).includes('currency'),
    responseBaseFieldsRemainRequired: ['reporting_period', 'media_buy_deliveries'].every(field =>
      (schema.required ?? []).includes(field)
    ),
    packageCompatFieldsAbsent: ['pricing_model', 'rate', 'currency'].every(
      field => !(packageDetails.required ?? []).includes(field)
    ),
    packageBaseFieldsRemainRequired: ['package_id'].every(field =>
      (packageDetails.required ?? []).includes(field)
    ),
  };
}

function countUnrelatedKeywordRequirements(value: any, path: string[] = []): number {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    return value.reduce((count, entry, index) => count + countUnrelatedKeywordRequirements(entry, [...path, String(index)]), 0);
  }
  const ownCount =
    Array.isArray(value.required) && value.required.includes('keyword') && !path.includes('by_keyword') ? 1 : 0;
  return ownCount + Object.entries(value).reduce(
    (count, [key, entry]) => count + countUnrelatedKeywordRequirements(entry, [...path, key]),
    0
  );
}

const unbundledInput = read('schemas/cache/latest/media-buy/get-media-buy-delivery-response.json');
const bundledInput = read('schemas/cache/latest/bundled/media-buy/get-media-buy-delivery-response.json');
const unbundledBefore = JSON.stringify(unbundledInput);
const bundledBefore = JSON.stringify(bundledInput);
const bundledUnrelatedKeywordRequirements = countUnrelatedKeywordRequirements(bundledInput);
const unbundled = applyCodegenSchemaWorkarounds(unbundledInput, 'GetMediaBuyDeliveryResponse');
const bundled = applyCodegenSchemaWorkarounds(bundledInput, 'GetMediaBuyDeliveryResponse');
const noOpInput = { title: 'Unrelated response', type: 'object', properties: {} };
const noOpResult = applyCodegenSchemaWorkarounds(noOpInput, 'GetMediaBuyDeliveryResponse');
const canonicalRequired = Object.fromEntries([
  ['catalog', read('schemas/cache/latest/core/catalog-item-delivery-metrics.json')],
  ['keyword', read('schemas/cache/latest/core/keyword-delivery-metrics.json')],
  ['geo', read('schemas/cache/latest/core/geo-delivery-metrics.json')],
].map(([name, schema]: any) => [name, (schema.allOf ?? []).flatMap((member: any) => member.required ?? [])]));

writeFileSync(__OUTPUT__, JSON.stringify({
  unbundled: inspect(unbundled),
  bundled: inspect(bundled),
  canonicalRequired,
  inputsUnchanged: JSON.stringify(unbundledInput) === unbundledBefore && JSON.stringify(bundledInput) === bundledBefore,
  noOpPreservesIdentity: noOpResult === noOpInput,
  unrelatedKeywordRequirementsPreserved:
    bundledUnrelatedKeywordRequirements > 0 &&
    countUnrelatedKeywordRequirements(bundled) === bundledUnrelatedKeywordRequirements,
}));
`);

  for (const source of [result.unbundled, result.bundled]) {
    for (const entry of Object.values(source.breakdowns)) {
      assert.equal(entry.title, entry.expectedTitle);
      assert.equal(entry.optionalFieldsAbsent, true);
      assert.equal(entry.metricRequirementsMatchCanonical, true);
      assert.equal(entry.hasCanonicalId, false);
    }
    assert.equal(source.responseCurrencyAbsent, true);
    assert.equal(source.responseBaseFieldsRemainRequired, true);
    assert.equal(source.packageCompatFieldsAbsent, true);
    assert.equal(source.packageBaseFieldsRemainRequired, true);
  }
  assert.equal(result.inputsUnchanged, true);
  assert.equal(result.noOpPreservesIdentity, true);
  assert.equal(result.unrelatedKeywordRequirementsPreserved, true);
  assert.ok(result.canonicalRequired.catalog.includes('content_id'));
  assert.ok(result.canonicalRequired.keyword.includes('keyword'));
  assert.ok(result.canonicalRequired.keyword.includes('match_type'));
  assert.ok(result.canonicalRequired.geo.includes('geo_level'));
  assert.ok(result.canonicalRequired.geo.includes('geo_code'));
});

test('reporting file transfer keeps the established audience activation type name distinct', () => {
  const result = runGeneratorHarness(`
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyCodegenSchemaWorkarounds } from __GENERATOR__;

const schema = JSON.parse(
  readFileSync(path.join(__REPO_ROOT__, 'schemas/cache/latest/core/reporting-delivery-method.json'), 'utf8')
);
const transformed = applyCodegenSchemaWorkarounds(schema, 'ReportingDeliveryMethod');
const nested = applyCodegenSchemaWorkarounds(
  { properties: { reporting_delivery: schema } },
  'MediaBuy'
);
writeFileSync(__OUTPUT__, JSON.stringify({
  originalTitle: schema.oneOf[0].title,
  transformedTitle: transformed.oneOf[0].title,
  nestedTransformedTitle: nested.properties.reporting_delivery.oneOf[0].title,
}));
`);

  assert.equal(result.originalTitle, 'File transfer');
  assert.equal(result.transformedTitle, 'Reporting file transfer');
  assert.equal(result.nestedTransformedTitle, 'Reporting file transfer');
});

test('every unconditional canonical core required property is required in generated TypeScript', () => {
  const requiredByType = new Map();
  let requiredCellCount = 0;

  const schemaPaths = [];
  const directories = [CORE_SCHEMA_DIR];
  while (directories.length > 0) {
    const directory = directories.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) directories.push(entryPath);
      else if (entry.isFile() && entry.name.endsWith('.json')) schemaPaths.push(entryPath);
    }
  }

  for (const schemaPath of schemaPaths) {
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    if (typeof schema.title !== 'string') continue;
    const typeName = schema.title.replace(/[^A-Za-z0-9]/g, '');
    const fields = requiredByType.get(typeName) ?? new Set();
    const collect = member => {
      if (!member?.properties || !Array.isArray(member.required)) return;
      for (const field of member.required) {
        if (typeof field === 'string' && Object.hasOwn(member.properties, field)) fields.add(field);
      }
    };
    collect(schema);
    for (const member of schema.allOf ?? []) collect(member);
    if (fields.size > 0) requiredByType.set(typeName, fields);
  }

  const declarations = new Map();
  const declarationsByCaseFoldedName = new Map();
  // Async response variants live under core/ in the canonical bundle, but
  // tool generation owns declarations that are already part of a tool's
  // response union. Inspect both generated surfaces so required-field drift
  // is checked at the declaration's actual ownership boundary.
  for (const generatedTypesPath of [CORE_TYPES_PATH, TOOL_TYPES_PATH]) {
    const source = ts.createSourceFile(
      generatedTypesPath,
      fs.readFileSync(generatedTypesPath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    for (const statement of source.statements) {
      if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
        if (!declarations.has(statement.name.text)) declarations.set(statement.name.text, statement);
        const caseFoldedName = statement.name.text.toLowerCase();
        if (!declarationsByCaseFoldedName.has(caseFoldedName)) {
          declarationsByCaseFoldedName.set(caseFoldedName, statement);
        }
      }
    }
  }

  const memberState = (members, field) => {
    const member = members.find(
      candidate =>
        ts.isPropertySignature(candidate) &&
        (ts.isIdentifier(candidate.name) || ts.isStringLiteral(candidate.name)) &&
        candidate.name.text === field
    );
    if (!member) return 'absent';
    return member.questionToken ? 'optional' : 'required';
  };

  const typeNodeState = (node, field, seen) => {
    if (ts.isTypeLiteralNode(node)) return memberState(node.members, field);
    if (ts.isParenthesizedTypeNode(node)) return typeNodeState(node.type, field, seen);
    if (ts.isIntersectionTypeNode(node)) {
      const states = node.types.map(type => typeNodeState(type, field, seen));
      if (states.includes('required')) return 'required';
      if (states.includes('optional')) return 'optional';
      return 'absent';
    }
    if (ts.isUnionTypeNode(node)) {
      const states = node.types.map(type => typeNodeState(type, field, seen));
      if (states.length > 0 && states.every(state => state === 'required')) return 'required';
      if (states.some(state => state !== 'absent')) return 'optional';
      return 'absent';
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      return declarationState(node.typeName.text, field, seen);
    }
    return 'absent';
  };

  const declarationState = (typeName, field, seen = new Set()) => {
    const key = `${typeName}.${field}`;
    if (seen.has(key)) return 'absent';
    seen.add(key);
    // json-schema-to-typescript PascalCases words in titles (for example,
    // "Scoped creative approval" -> ScopedCreativeApproval), while the raw
    // schema-title normalization above only removes punctuation. Resolve the
    // declaration case-insensitively so this guard checks requiredness rather
    // than generator-specific capitalization.
    const declaration = declarations.get(typeName) ?? declarationsByCaseFoldedName.get(typeName.toLowerCase());
    if (!declaration) return 'absent';
    let state;
    if (ts.isInterfaceDeclaration(declaration)) {
      state = memberState(declaration.members, field);
      if (state === 'absent') {
        const inherited = (declaration.heritageClauses ?? [])
          .flatMap(clause => clause.types)
          .map(type =>
            ts.isIdentifier(type.expression) ? declarationState(type.expression.text, field, seen) : 'absent'
          );
        state = inherited.includes('required') ? 'required' : inherited.includes('optional') ? 'optional' : 'absent';
      }
    } else {
      state = typeNodeState(declaration.type, field, seen);
    }
    seen.delete(key);
    return state;
  };

  const drift = [];
  for (const [typeName, fields] of requiredByType) {
    for (const field of fields) {
      requiredCellCount++;
      const state = declarationState(typeName, field);
      if (state !== 'required') drift.push(`${typeName}.${field} (${state})`);
    }
  }

  assert.ok(requiredCellCount >= 380, `expected at least 380 required-field cells, found ${requiredCellCount}`);
  // AdCP 4.0 requires `format_options`, and the types leave it optional on purpose: the same type
  // describes a converted answer from a 3.x seller, which may not send it. Validation at 4.0 still
  // requires it (test/lib/default-release.test.js).
  assert.deepEqual(
    drift,
    ['Product.format_options (optional)'],
    `schema-required fields drifted in generated TypeScript:\n${drift.join('\n')}`
  );
});
