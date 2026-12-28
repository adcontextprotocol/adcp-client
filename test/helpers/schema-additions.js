/**
 * What a newer AdCP release accepts inside a schema that an older one does not:
 * the fields, values, union arms and relaxed constraints it added, by the
 * schema file that defines them.
 */

const fs = require('node:fs');
const path = require('node:path');

const CACHE = path.join(__dirname, '../../schemas/cache');
/** Keywords that describe, or that the walk below reads itself. */
const IGNORED = new Set(
  (
    '$id $schema $comment title description examples default deprecated discriminator enumDescriptions ' +
    'enumMetadata properties patternProperties $defs definitions readOnly writeOnly'
  ).split(' ')
);

/** The packaged bundle of a release line, such as `3.2.8` for `3.2`. */
function bundleOf(line) {
  const found = fs
    .readdirSync(CACHE)
    .filter(name => name.startsWith(`${line}.`) && !name.endsWith('.previous'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  return found.at(-1);
}

function reader(bundle) {
  const files = new Map();
  const load = file => {
    if (!files.has(file)) files.set(file, JSON.parse(fs.readFileSync(path.join(CACHE, bundle, file), 'utf8')));
    return files.get(file);
  };
  const resolve = node => {
    let { schema, file } = node;
    for (let hop = 0; typeof schema?.$ref === 'string' && hop < 16; hop++) {
      const [target, fragment = ''] = schema.$ref.split('#');
      if (target) {
        file = target.startsWith('http')
          ? new URL(target).pathname.replace(/^\/schemas\/(?:\d[^/]*\/)?/, '')
          : path.posix.join(path.posix.dirname(file), target);
      }
      schema = fragment
        .split('/')
        .filter(Boolean)
        .reduce((value, key) => value?.[decodeURIComponent(key).replace(/~1/g, '/').replace(/~0/g, '~')], load(file));
    }
    return { schema, file };
  };
  return { load, resolve };
}

/** What tells one arm of a union from another: its file, its constants, or its position. */
function armName({ schema, file }, index) {
  const constants = Object.entries(schema?.properties ?? {}).filter(([, property]) => property?.const !== undefined);
  if (constants.length > 0) return constants.map(([name, property]) => `${name}=${property.const}`).join(' ');
  return schema?.$id ? file : `${index}`;
}

/** `file: field name`, `file: value of member`, … for everything reachable from `root` that `newer` added. */
function additions(root, olderLine, newerLine) {
  const older = reader(bundleOf(olderLine));
  const newer = reader(bundleOf(newerLine));
  const found = new Set();
  // Schemas are compared once per pair and member, however often they are referred to.
  const ids = new Map();
  const id = schema => ids.get(schema) ?? ids.set(schema, ids.size).get(schema);
  const seen = new Set();
  const visit = (a, b, member) => {
    const from = older.resolve(a);
    const to = newer.resolve(b);
    if (!from.schema || !to.schema || typeof from.schema !== 'object' || typeof to.schema !== 'object') return;
    const key = `${id(from.schema)}|${id(to.schema)}|${member}`;
    if (seen.has(key)) return;
    seen.add(key);
    const { schema: was, file } = from;
    const { schema: is } = to;
    const say = text => found.add(`${file}: ${text}`);
    const inside = (left, right, name) =>
      visit({ schema: left, file: from.file }, { schema: right, file: to.file }, name);
    for (const [name, schema] of Object.entries(is.properties ?? {})) {
      const before = was.properties?.[name];
      if (before !== undefined) inside(before, schema, name);
      else say(`field ${name}${was.additionalProperties === false ? ' (closed)' : ''}`);
    }
    const names = Object.entries(was.patternProperties ?? {});
    Object.entries(is.patternProperties ?? {}).forEach(([pattern, schema], index) => {
      if (!names[index]) return;
      if (names[index][0] !== pattern) say(`${member} member names`);
      inside(names[index][1], schema, member);
    });
    for (const keyword of new Set([...Object.keys(was), ...Object.keys(is)])) {
      if (IGNORED.has(keyword) || keyword.startsWith('x-')) continue;
      const before = was[keyword];
      const now = is[keyword];
      if (keyword === 'required') {
        for (const name of (before ?? []).filter(entry => !(now ?? []).includes(entry))) say(`optional ${name}`);
      } else if (keyword === 'enum') {
        for (const value of (now ?? []).filter(entry => before && !before.includes(entry))) say(`${member} ${value}`);
        if (before && !now && !is.allOf && !is.anyOf) say(`${member} any value`);
      } else if (['allOf', 'anyOf', 'oneOf'].includes(keyword)) {
        const left = (before ?? []).map((arm, index) => [
          armName(older.resolve({ schema: arm, file: from.file }), index),
          arm,
        ]);
        for (const [index, arm] of (now ?? []).entries()) {
          const name = armName(newer.resolve({ schema: arm, file: to.file }), index);
          const match = left.find(([known]) => known === name);
          if (match) inside(match[1], arm, member);
          else if (before && keyword !== 'allOf') say(`${member} variant ${name}`);
        }
      } else if (['items', 'additionalProperties', 'if', 'then', 'else'].includes(keyword)) {
        if (before && now && typeof before === 'object' && typeof now === 'object') inside(before, now, member);
      } else if (keyword === 'pattern' && before !== undefined && before !== now) {
        say(`${member} pattern`);
      } else if (/^(?:max|min)/.test(keyword) && before !== undefined && before !== now) {
        const looser = now === undefined || (keyword.startsWith('max') ? now > before : now < before);
        if (looser) say(`${member} ${keyword}`);
      }
    }
  };
  visit({ schema: older.load(root), file: root }, { schema: newer.load(root), file: root }, '');
  return [...found].sort();
}

module.exports = { additions, bundleOf };
