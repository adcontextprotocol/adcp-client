/**
 * Where AdCP 3.3 allows something AdCP 4.0 doesn't: a property 4.0 dropped or
 * renamed, a value it removed, a form it narrowed. What 4.0 only adds is left
 * out, because data that is valid in 3.3 is still valid.
 *
 * Schema documents are compared one by one. A `$ref` to the same document on
 * both sides is equal, since that document is compared itself; one that moved
 * is followed.
 */

const fs = require('node:fs');
const path = require('node:path');

const CACHE = path.join(__dirname, '../../schemas/cache');
const ANNOTATIONS = new Set([
  '$comment',
  '$id',
  '$schema',
  'default',
  'deprecated',
  'description',
  'enumDescriptions',
  'enumMetadata',
  'examples',
  'readOnly',
  'title',
]);
/** Directories and files that hold no authored schemas of what goes on the wire. */
const NOT_SCHEMAS = /^(?:mcp|bundled|extensions|registries)\/|(?:^|\/)(?:index|manifest)\.json$/;
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions']);

const UNIONS = ['oneOf', 'anyOf'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function documentsOf(version) {
  const root = path.join(CACHE, version);
  const documents = new Map();
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.relative(root, path.join(entry.parentPath ?? entry.path, entry.name));
    if (entry.isFile() && file.endsWith('.json') && !NOT_SCHEMAS.test(file)) {
      documents.set(file, normalize(JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))));
    }
  }
  return documents;
}

/** Without annotations, and with one spelling for a timestamp and for a date. */
function normalize(node, inMap = false) {
  if (Array.isArray(node)) return node.map(item => normalize(item));
  if (!isObject(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node).sort(([left], [right]) => (left < right ? -1 : 1))) {
    if (!inMap && (ANNOTATIONS.has(key) || key.startsWith('x-'))) continue;
    out[key] = normalize(value, !inMap && SCHEMA_MAPS.has(key));
  }
  if (inMap) return out;
  if (typeof out.$ref === 'string') out.$ref = out.$ref.replace(/^.*\/schemas\/[^/]+\//, '');
  if (/^core\/timestamp\.json$/.test(out.$ref) || (out.type === 'string' && out.format === 'date-time')) {
    return { timestamp: true };
  }
  if (/^core\/calendar-date\.json$/.test(out.$ref) || (out.type === 'string' && out.format === 'date')) {
    return { date: true };
  }
  if (Array.isArray(out.type) && out.type.includes('null') && out.type.length === 2) {
    const { type, ...rest } = out;
    return { anyOf: [normalize({ ...rest, type: type.find(name => name !== 'null') }), { type: 'null' }] };
  }
  return out;
}

/** The differences between two releases, as `document#path`, sorted. */
function narrowedSince(older, newer) {
  const [before, after] = [documentsOf(older), documentsOf(newer)];
  const found = new Set();
  const resolve = (node, documents, file) => {
    let current = { node, file };
    for (let hop = 0; hop < 16 && typeof current.node?.$ref === 'string'; hop++) {
      const [target, fragment = ''] = current.node.$ref.split('#');
      const document = target || current.file;
      let next = documents.get(document);
      for (const part of fragment.split('/').filter(Boolean)) next = next?.[decodeURIComponent(part)];
      const { $ref: _, ...siblings } = current.node;
      current = { node: isObject(next) ? { ...next, ...siblings } : next, file: document };
    }
    return current;
  };
  const visit = (a, b, at, fileA, fileB, depth = 0) => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    const report = () => found.add(at);
    if (depth > 40) return report();
    if (isObject(a) && isObject(b) && (a.$ref ?? b.$ref) !== undefined && a.$ref !== b.$ref) {
      const [left, right] = [resolve(a, before, fileA), resolve(b, after, fileB)];
      return visit(left.node, right.node, at, left.file, right.file, depth + 1);
    }
    if (!isObject(a) || !isObject(b)) return report();
    // 4.0 takes the same form and another one, such as null.
    if ((b.anyOf ?? b.oneOf)?.some(arm => JSON.stringify(resolve(arm, after, fileB).node) === JSON.stringify(a)))
      return;
    // A form was dropped: the value is one place, not one for each keyword.
    const dropped = UNIONS.some(
      key => a[key] !== undefined && (a[key].length !== b[key]?.length || !!b.type !== !!a.type)
    );
    if (dropped && a.properties === undefined && !at.endsWith('#')) {
      return report();
    }
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const [left, right, place] = [a[key], b[key], `${at}/${key}`];
      if (JSON.stringify(left) === JSON.stringify(right)) continue;
      if (SCHEMA_MAPS.has(key)) {
        for (const name of Object.keys(left ?? {})) {
          if (right?.[name] === undefined) found.add(`${place}/${name}`);
          else visit(left[name], right[name], `${place}/${name}`, fileA, fileB, depth + 1);
        }
      } else if (key === 'required') {
        for (const name of right ?? []) if (!left?.includes(name)) found.add(`${place}/${name}`);
      } else if (key === 'enum') {
        for (const value of left ?? []) if (!right?.includes(value)) found.add(`${place}/${value}`);
        if (left === undefined) found.add(place);
      } else if (isObject(left) && isObject(right)) {
        visit(left, right, place, fileA, fileB, depth + 1);
      } else if (Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every(isObject)) {
        left.forEach((item, index) => visit(item, right[index], `${place}/${index}`, fileA, fileB, depth + 1));
      } else if (right !== undefined) {
        found.add(place);
      } else if (['oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else'].includes(key)) {
        // A dropped alternative or condition: reported, since the form it stood for may be gone.
        found.add(place);
      }
    }
  };
  for (const [file, document] of before) {
    if (!after.has(file)) found.add(`${file}#`);
    else visit(document, after.get(file), `${file}#`, file, file);
  }
  return [...found].sort();
}

module.exports = { narrowedSince };
