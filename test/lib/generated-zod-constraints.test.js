/**
 * The generated Zod schemas against the published JSON Schemas they come from.
 *
 * JSON Schema -> TypeScript -> Zod drops patterns, formats and bounds, and the
 * generator puts them back. It once did so by property name alone and gave up on
 * a name that one schema uses for two things: when AdCP 4.0 added
 * `fonts.primary`, `colors.primary` stopped requiring a hex color. This test
 * walks the published schemas and offers every generated schema a value each
 * constraint forbids, so it does not depend on how the generator works.
 *
 * It covers the properties a titled schema declares inline. It does not look at
 * constraints on list items themselves or on properties declared by `$ref`;
 * the generated schemas miss several hundred of those.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const schemas = require('../../dist/lib/types/schemas.generated.js');

const SOURCE = path.join(__dirname, '../../schemas/cache/latest');

/** Every schema in the bundle that has a title and a generated export of that name. */
function titledSchemas() {
  const found = new Map();
  const visit = node => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (typeof node.title === 'string') {
      const title = node.title.replace(/[^A-Za-z0-9]/g, '');
      const name = [title, title.slice(0, 1).toUpperCase() + title.slice(1)].find(it => schemas[`${it}Schema`]);
      if (name) found.set(name, [...(found.get(name) ?? []), node]);
    }
    Object.values(node).forEach(visit);
  };
  for (const file of fs.readdirSync(SOURCE, { recursive: true })) {
    if (file.endsWith('.json') && !/^(bundled|mcp|tmp)[\\/]/.test(file)) {
      visit(JSON.parse(fs.readFileSync(path.join(SOURCE, file), 'utf8')));
    }
  }
  return found;
}

/** A value each constraint of a string or number property forbids, by constraint. */
function forbidden(property) {
  const types = [property.type].flat();
  const values = {};
  if (types.includes('string')) {
    const { minLength, maxLength, pattern, format } = property;
    if (minLength > 0) values.minLength = 'a'.repeat(minLength - 1);
    if (maxLength !== undefined) values.maxLength = 'a'.repeat(maxLength + 1);
    if (pattern) values.pattern = ['', ' ', '\u0000', '!'].find(value => !new RegExp(pattern).test(value));
    if (format === 'uri' || format === 'date-time') values.format = 'neither a URI nor a date';
  }
  if (types.includes('integer') || types.includes('number')) {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = property;
    if (types.includes('integer')) values.integer = (minimum ?? 0) + 0.5;
    if (minimum !== undefined) values.minimum = minimum - 1;
    if (maximum !== undefined) values.maximum = maximum + 1;
    if (exclusiveMinimum !== undefined) values.exclusiveMinimum = exclusiveMinimum;
    if (exclusiveMaximum !== undefined) values.exclusiveMaximum = exclusiveMaximum;
  }
  return Object.entries(values).filter(([, value]) => value !== undefined);
}

/** The properties a schema always declares inline, by path. Conditionals and union arms don't always apply. */
function declaredProperties(schema, at = [], found = []) {
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    if (!property || typeof property !== 'object') continue;
    found.push([[...at, name], property]);
    declaredProperties(property, [...at, name], found);
  }
  if (schema.items && !Array.isArray(schema.items)) declaredProperties(schema.items, [...at, '[]'], found);
  if (schema.additionalProperties) declaredProperties(schema.additionalProperties, [...at, '*'], found);
  for (const member of schema.allOf ?? []) declaredProperties(member, at, found);
  return found;
}

/** Whether a generated schema refuses `value` at `path`; undefined when it declares nothing there. */
function refuses(schema, at, value) {
  const { def } = schema._zod;
  const known = results => results.filter(result => result !== undefined);
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'readonly':
      return refuses(def.innerType, at, value);
    case 'lazy':
      return refuses(def.getter(), at, value);
    case 'pipe':
      return refuses(def.in, at, value);
    case 'union': {
      if (at.length === 0) break;
      const arms = known(def.options.map(option => refuses(option, at, value)));
      return arms.length > 0 ? arms.every(Boolean) : undefined;
    }
    case 'intersection': {
      const sides = known([def.left, def.right].map(side => refuses(side, at, value)));
      return sides.length > 0 ? sides.some(Boolean) : undefined;
    }
  }
  if (at.length === 0) return !schema.safeParse(value).success;
  const [step, ...rest] = at;
  const child = step === '[]' ? def.element : step === '*' ? (def.valueType ?? def.catchall) : (def.shape ?? {})[step];
  return child?._zod ? refuses(child, rest, value) : undefined;
}

/**
 * Constraints the generator does not restore for a reason of its own: the type
 * that holds them has no title in the published schemas, so no pass looks them
 * up. Remove an entry when the generator starts to restore it.
 */
const NOT_RESTORED = [
  'ListCreativesResponse.creatives.[].seller_revision: integer',
  'PriceBreakdown.adjustments.[].amount: exclusiveMinimum',
  'PriceBreakdown.adjustments.[].beneficiary: maxLength',
  'PriceBreakdown.adjustments.[].description: maxLength',
  'PriceBreakdown.adjustments.[].name: maxLength',
  'PriceBreakdown.adjustments.[].rate: exclusiveMaximum',
  'PriceBreakdown.adjustments.[].rate: exclusiveMinimum',
  'UpstreamTrafficSuccess.recorded_calls.[].url: format',
];

describe('generated Zod schemas', () => {
  test('refuse what the published schemas forbid', () => {
    const lost = [];
    let checked = 0;
    for (const [name, copies] of titledSchemas()) {
      const [first, ...others] = copies.map(
        copy => new Map(declaredProperties(copy).map(([at, property]) => [at.join('.'), [at, forbidden(property)]]))
      );
      for (const [key, [at, values]] of first) {
        // Copies of one title can differ. Only what all of them say is owed.
        if (!others.every(copy => isDeepStrictEqual(copy.get(key)?.[1], values))) continue;
        for (const [constraint, value] of values) {
          const refused = refuses(schemas[`${name}Schema`], at, value);
          if (refused === undefined) continue;
          checked++;
          if (!refused) lost.push(`${name}.${key}: ${constraint}`);
        }
      }
    }
    assert.ok(checked > 3500, `only ${checked} constraints were compared`);
    assert.deepEqual(lost.sort(), NOT_RESTORED);
  });

  test('a brand color is a hex string, and a brand font is not', () => {
    const { BrandReferenceSchema, GetProductsRequestSchema } = schemas;
    const accepts = override => {
      const brand = { domain: 'acme.example', brand_kit_override: override };
      const request = { buying_mode: 'brief', brief: 'shoes', brand };
      const verdicts = [BrandReferenceSchema.safeParse(brand), GetProductsRequestSchema.safeParse(request)];
      assert.equal(verdicts[0].success, verdicts[1].success);
      return verdicts[0].success;
    };
    for (const role of ['primary', 'secondary', 'accent']) {
      assert.equal(accepts({ colors: { [role]: '#1a2B3c' } }), true, role);
      for (const color of ['red', '#fff', '1a2b3c', '#1a2b3g', '#1a2b3c4d']) {
        assert.equal(accepts({ colors: { [role]: color } }), false, `${role}: ${color}`);
      }
    }
    assert.equal(accepts({ fonts: { primary: 'Helvetica', secondary: { family: 'Georgia' } } }), true);
  });
});
