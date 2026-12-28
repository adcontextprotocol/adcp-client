/**
 * Schema-driven projection between two AdCP releases.
 *
 * Converting a payload down from a newer release to an older one removes what
 * the older release cannot express: properties the newer schema declares but
 * the older one does not, enum values the older release does not define, and
 * union variants whose discriminator the older release does not know.
 * Everything the projection removes is reported so callers can surface it.
 *
 * The projection is a diff of the two schemas, not a whitelist of the older
 * one. A property neither release declares (an adopter extension at an open
 * object, say) is left alone, as is anything under an object whose older
 * schema declares no properties (a free-form map such as `ext`).
 */

import { getSchemaDocumentByRef, getToolSchemaDocument, type Direction } from '../../validation/schema-loader';
import type { PayloadPath } from './payload-paths';

type Schema = Record<string, unknown>;

interface SchemaDocument {
  root: Schema;
  base: string;
  version: string;
}

interface SchemaNode {
  schema: Schema;
  doc: SchemaDocument;
}

export interface ProjectionDrop {
  /** JSON path of the removed value, e.g. `packages[0].bidding`. */
  path: string;
  /** What kind of value the older release could not express. */
  kind: 'field' | 'enum_value' | 'variant';
}

export interface ProjectionResult<T = unknown> {
  value: T;
  dropped: ProjectionDrop[];
  /** Values replaced by the older one they supersede, as `path=value`. */
  renamed?: Array<{ from: string; to: string }>;
}

interface ProjectionReport {
  dropped: ProjectionDrop[];
  renamed: Array<{ from: string; to: string }>;
  /** Paths of dropped fields whose object the older release leaves open to other fields. */
  open?: Set<string>;
  /** Paths of fields the older release does not declare that are sent all the same (see `sentAnyway`). */
  kept?: string[];
}

const OMIT = Symbol('omit');
const MAX_DEPTH = 64;
const SCHEMA_HOST = 'https://adcontextprotocol.org';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function absoluteBase(id: unknown): string {
  if (typeof id !== 'string' || id.length === 0) return `${SCHEMA_HOST}/schemas/unknown/root.json`;
  if (id.startsWith('/')) return `${SCHEMA_HOST}${id}`;
  return id;
}

function documentFor(version: string, ref: string): SchemaDocument | undefined {
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return undefined;
  }
  const match = /^\/schemas\/[^/]+\/(.+)$/.exec(url.pathname);
  if (!match?.[1]) return undefined;
  const resolved = getSchemaDocumentByRef(match[1], version);
  if (!resolved) return undefined;
  return { root: resolved.schema as Schema, base: url.origin + url.pathname, version };
}

function pointer(root: Schema, fragment: string): Schema | undefined {
  if (fragment === '' || fragment === '/') return root;
  let current: unknown = root;
  for (const encoded of fragment.replace(/^\//, '').split('/')) {
    if (!isObject(current)) return undefined;
    current = current[decodeURIComponent(encoded).replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return isObject(current) ? current : undefined;
}

function resolveRef(node: SchemaNode, depth: number): SchemaNode {
  let current = node;
  for (let hop = 0; hop < 16 && depth + hop < MAX_DEPTH; hop++) {
    const ref = current.schema.$ref;
    if (typeof ref !== 'string') return current;
    if (ref.startsWith('#')) {
      const target = pointer(current.doc.root, ref.slice(1));
      if (!target) return current;
      current = { schema: target, doc: current.doc };
      continue;
    }
    let absolute: URL;
    try {
      absolute = new URL(ref, current.doc.base);
    } catch {
      return current;
    }
    const doc = documentFor(current.doc.version, absolute.origin + absolute.pathname);
    if (!doc) return current;
    const target = pointer(doc.root, absolute.hash.replace(/^#/, ''));
    if (!target) return current;
    current = { schema: target, doc };
  }
  return current;
}

function child(node: SchemaNode, value: unknown): SchemaNode | undefined {
  return isObject(value) ? { schema: value, doc: node.doc } : undefined;
}

/** Const-valued properties of a branch, used to pick oneOf/anyOf variants. */
function discriminatorMatch(node: SchemaNode, value: unknown, depth: number): boolean | undefined {
  if (!isObject(value)) return undefined;
  const resolved = resolveRef(node, depth);
  const properties = resolved.schema.properties;
  if (!isObject(properties)) return undefined;
  let found = false;
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!isObject(propertySchema)) continue;
    const prop = resolveRef({ schema: propertySchema, doc: resolved.doc }, depth + 1).schema;
    if (!Object.hasOwn(prop, 'const')) continue;
    found = true;
    if (!Object.hasOwn(value, key) || value[key] !== prop.const) return false;
  }
  return found ? true : undefined;
}

interface Expansion {
  nodes: SchemaNode[];
  /** A union whose const discriminators were present but none matched. */
  unmatchedVariant: boolean;
}

/**
 * Expand a schema into every subschema that applies to `value`: the node
 * itself, `allOf` members, `if/then/else` arms, and the `oneOf`/`anyOf`
 * branches whose const discriminators match (all branches when none carry
 * discriminators).
 */
function expand(node: SchemaNode, value: unknown, depth = 0): Expansion {
  if (depth > MAX_DEPTH) return { nodes: [], unmatchedVariant: false };
  const resolved = resolveRef(node, depth);
  const nodes: SchemaNode[] = [resolved];
  let unmatchedVariant = false;
  const add = (expansion: Expansion) => {
    nodes.push(...expansion.nodes);
    unmatchedVariant ||= expansion.unmatchedVariant;
  };
  for (const keyword of ['allOf'] as const) {
    const branches = resolved.schema[keyword];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const branchNode = child(resolved, branch);
      if (branchNode) add(expand(branchNode, value, depth + 1));
    }
  }
  for (const keyword of ['then', 'else'] as const) {
    const branchNode = child(resolved, resolved.schema[keyword]);
    if (branchNode) add(expand(branchNode, value, depth + 1));
  }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const branches = resolved.schema[keyword];
    if (!Array.isArray(branches)) continue;
    const branchNodes = branches.map(branch => child(resolved, branch)).filter((b): b is SchemaNode => !!b);
    const matches = branchNodes.map(branch => discriminatorMatch(branch, value, depth + 1));
    const matched = branchNodes.filter((_, index) => matches[index] === true);
    const discriminated = matches.some(match => match !== undefined);
    if (discriminated && matched.length === 0 && matches.every(match => match === false)) unmatchedVariant = true;
    for (const branch of matched.length > 0 ? matched : branchNodes) add(expand(branch, value, depth + 1));
  }
  return { nodes, unmatchedVariant };
}

function allowedScalars(nodes: SchemaNode[]): unknown[] | undefined {
  let values: unknown[] | undefined;
  for (const { schema } of nodes) {
    if (Array.isArray(schema.enum)) values = [...(values ?? []), ...schema.enum];
    if (Object.hasOwn(schema, 'const')) values = [...(values ?? []), schema.const];
  }
  return values;
}

/** The deprecated enum value that `value` supersedes, per the schema's `enumMetadata`. */
function supersededOriginal(nodes: SchemaNode[], value: unknown): string | undefined {
  for (const { schema } of nodes) {
    if (!isObject(schema.enumMetadata)) continue;
    for (const [original, metadata] of Object.entries(schema.enumMetadata)) {
      if (isObject(metadata) && Object.is(metadata['x-superseded-by'], value)) return original;
    }
  }
  return undefined;
}

function hasScalarConstraint(nodes: SchemaNode[]): boolean {
  return nodes.some(({ schema }) => Array.isArray(schema.enum) || Object.hasOwn(schema, 'const'));
}

function scalarType(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/**
 * Whether some subschema accepts the scalar without an enum, e.g. the
 * free-string arm of `anyOf: [{ enum: [...] }, { type: 'string' }]`.
 */
function acceptsScalarOpenly(nodes: SchemaNode[], value: unknown): boolean {
  const type = scalarType(value);
  return nodes.some(({ schema }) => {
    if (Array.isArray(schema.enum) || Object.hasOwn(schema, 'const')) return false;
    const declared = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
    return declared.includes(type) || (type === 'integer' && declared.includes('number'));
  });
}

interface PropertyIndex {
  declares: boolean;
  schemas: Map<string, SchemaNode[]>;
  patterns: Array<{ pattern: RegExp; node: SchemaNode }>;
  additional: SchemaNode[];
}

function indexProperties(nodes: SchemaNode[]): PropertyIndex {
  const index: PropertyIndex = { declares: false, schemas: new Map(), patterns: [], additional: [] };
  for (const node of nodes) {
    const { properties, patternProperties, additionalProperties } = node.schema;
    if (isObject(properties)) {
      index.declares = true;
      for (const [key, value] of Object.entries(properties)) {
        const propertyNode = child(node, value);
        if (!propertyNode) continue;
        index.schemas.set(key, [...(index.schemas.get(key) ?? []), propertyNode]);
      }
    }
    if (isObject(patternProperties)) {
      index.declares = true;
      for (const [pattern, value] of Object.entries(patternProperties)) {
        const propertyNode = child(node, value);
        if (!propertyNode) continue;
        try {
          index.patterns.push({ pattern: new RegExp(pattern, 'u'), node: propertyNode });
        } catch {
          // Unparseable patterns cannot match; skip them.
        }
      }
    }
    const additionalNode = child(node, additionalProperties);
    if (additionalNode) index.additional.push(additionalNode);
  }
  return index;
}

function schemasForKey(index: PropertyIndex, key: string): SchemaNode[] | undefined {
  const declared = index.schemas.get(key);
  const patterned = index.patterns.filter(({ pattern }) => pattern.test(key)).map(({ node }) => node);
  if (declared || patterned.length > 0) return [...(declared ?? []), ...patterned];
  return undefined;
}

function nonEmpty<T>(values: T[]): T[] | undefined {
  return values.length > 0 ? values : undefined;
}

function joinPath(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function project(
  value: unknown,
  source: SchemaNode[],
  target: SchemaNode[],
  path: string,
  report: ProjectionReport,
  depth: number,
  protectedKeys: ReadonlySet<string> = NO_PROTECTED_KEYS
): unknown {
  if (depth > MAX_DEPTH || source.length === 0 || target.length === 0) return value;
  const sourceExpansions = source.map(node => expand(node, value, depth));
  const targetExpansions = target.map(node => expand(node, value, depth));
  const sourceNodes = sourceExpansions.flatMap(e => e.nodes);
  const targetNodes = targetExpansions.flatMap(e => e.nodes);

  // A discriminated variant the source knows but the target does not.
  if (
    targetExpansions.some(e => e.unmatchedVariant) &&
    !sourceExpansions.some(e => e.unmatchedVariant) &&
    path !== ''
  ) {
    report.dropped.push({ path, kind: 'variant' });
    return OMIT;
  }

  if (!isObject(value) && !Array.isArray(value)) {
    if (!hasScalarConstraint(targetNodes) || acceptsScalarOpenly(targetNodes, value)) return value;
    const targetAllowed = allowedScalars(targetNodes) ?? [];
    if (targetAllowed.some(allowed => Object.is(allowed, value))) return value;
    const sourceAllowed = allowedScalars(sourceNodes);
    // Only remove values the newer release defines. A value neither release
    // allows is the caller's error and is left for validation to report.
    if (sourceAllowed?.some(allowed => Object.is(allowed, value))) {
      // A replacement for a deprecated value goes to an older release as the
      // original it supersedes (`pass` for `passed`, adcontextprotocol/adcp#8915).
      const original = supersededOriginal(sourceNodes, value);
      if (original !== undefined && targetAllowed.some(allowed => Object.is(allowed, original))) {
        report.renamed.push({ from: `${path}=${String(value)}`, to: `${path}=${original}` });
        return original;
      }
      report.dropped.push({ path, kind: 'enum_value' });
      return OMIT;
    }
    return value;
  }

  if (Array.isArray(value)) {
    const sourceItems = sourceNodes.map(node => child(node, node.schema.items)).filter((n): n is SchemaNode => !!n);
    const targetItems = targetNodes.map(node => child(node, node.schema.items)).filter((n): n is SchemaNode => !!n);
    if (sourceItems.length === 0 || targetItems.length === 0) return value;
    let changed = false;
    const items: unknown[] = [];
    value.forEach((item, index) => {
      const projected = project(item, sourceItems, targetItems, `${path}[${index}]`, report, depth + 1);
      if (projected !== item) changed = true;
      if (projected !== OMIT) items.push(projected);
    });
    return changed ? items : value;
  }

  const sourceIndex = indexProperties(sourceNodes);
  const targetIndex = indexProperties(targetNodes);
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    // An undefined value never reaches the wire, so it cannot be lost.
    if (entry === undefined) {
      out[key] = entry;
      continue;
    }
    // A typed `additionalProperties` schema accepts undeclared keys; the
    // boolean `true` of an open object does not count, because a seller on
    // the older release ignores (or rejects) what it does not declare.
    const sourceSchemas = schemasForKey(sourceIndex, key) ?? nonEmpty(sourceIndex.additional);
    const targetSchemas = schemasForKey(targetIndex, key) ?? nonEmpty(targetIndex.additional);
    const entryPath = joinPath(path, key);
    if (protectedKeys.has(key)) {
      out[key] = entry;
      continue;
    }
    if (sourceIndex.declares && targetIndex.declares && schemasForKey(sourceIndex, key) && !targetSchemas) {
      const open = !targetNodes.some(node => node.schema.additionalProperties === false);
      if (open && report.kept && sentAnyway(value, key)) {
        report.kept.push(entryPath);
        out[key] = entry;
        continue;
      }
      if (open) report.open?.add(entryPath);
      report.dropped.push({ path: entryPath, kind: 'field' });
      changed = true;
      continue;
    }
    if (!sourceSchemas?.length || !targetSchemas?.length) {
      out[key] = entry;
      continue;
    }
    const projected = project(entry, sourceSchemas, targetSchemas, entryPath, report, depth + 1);
    if (projected === OMIT) {
      changed = true;
      continue;
    }
    if (projected !== entry) changed = true;
    out[key] = projected;
  }
  return changed ? out : value;
}

const RIGHTS_CHANNEL_LIMITS: ReadonlySet<string> = new Set(['channels', 'excluded_channels']);

/**
 * AdCP 3.3 added the channels a rights grant is limited to. Every release's
 * `core/rights-constraint.json` accepts other fields, and a peer that never
 * receives the limit may run the creative where the grant forbids it.
 */
function sentAnyway(value: Record<string, unknown>, key: string): boolean {
  return RIGHTS_CHANNEL_LIMITS.has(key) && typeof value.rights_id === 'string' && isObject(value.rights_agent);
}

function toolRoot(toolName: string, direction: Direction, version: string): SchemaNode | undefined {
  let document;
  try {
    document = getToolSchemaDocument(toolName, direction, version);
  } catch {
    return undefined;
  }
  if (!document) return undefined;
  const root = document.schema as Schema;
  return { schema: root, doc: { root, base: absoluteBase(root.$id), version } };
}

/**
 * Project a tool payload from the `fromVersion` schema to the `toVersion`
 * schema. Returns the original reference unchanged (and no drops) when
 * nothing needs removing or when either release has no schema for the tool.
 */
export function projectToolPayload<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  fromVersion: string,
  toVersion: string
): ProjectionResult<T> {
  const source = toolRoot(toolName, direction, fromVersion);
  const target = toolRoot(toolName, direction, toVersion);
  if (!source || !target || !isObject(payload)) return { value: payload, dropped: [] };
  const report: ProjectionReport = { dropped: [], renamed: [] };
  const projected = project(payload, [source], [target], '', report, 0, envelopeKeys(toVersion));
  return { value: (projected === OMIT ? payload : projected) as T, ...report };
}

/**
 * {@link projectToolPayload}, except that a rights grant keeps the channels it
 * is limited to (`kept`). `open` holds the dropped fields that the older
 * release's schema would have accepted as undeclared ones.
 */
export function projectAnswer<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  fromVersion: string,
  toVersion: string
): ProjectionResult<T> & { kept: string[]; open: ReadonlySet<string> } {
  const source = toolRoot(toolName, direction, fromVersion);
  const target = toolRoot(toolName, direction, toVersion);
  const report = { dropped: [], renamed: [], kept: [], open: new Set<string>() } satisfies ProjectionReport;
  if (!source || !target || !isObject(payload)) return { value: payload, ...report };
  const projected = project(payload, [source], [target], '', report, 0, envelopeKeys(toVersion));
  return { value: (projected === OMIT ? payload : projected) as T, ...report };
}

/**
 * Walk the objects of a payload. `visit` gets each one with its place and the
 * question which members the release's schema declares there.
 */
export function walkDeclared(
  toolName: string,
  direction: Direction,
  version: string,
  payload: unknown,
  visit: (value: Record<string, unknown>, path: PayloadPath, declares: (member: string) => boolean) => void
): void {
  const root = toolRoot(toolName, direction, version);
  if (!root) return;
  const walk = (value: unknown, schemas: SchemaNode[], path: PayloadPath): void => {
    if (path.length > MAX_DEPTH || value === null || typeof value !== 'object') return;
    const nodes = schemas.flatMap(node => expand(node, value).nodes);
    if (Array.isArray(value)) {
      const items = nodes.map(node => child(node, node.schema.items)).filter((n): n is SchemaNode => !!n);
      for (const [index, item] of ownEntries(value)) walk(item, items, [...path, Number(index)]);
      return;
    }
    const index = indexProperties(nodes);
    visit(value as Record<string, unknown>, path, member => schemasForKey(index, member) !== undefined);
    for (const [key, entry] of ownEntries(value))
      walk(entry, schemasForKey(index, key) ?? index.additional, [...path, key]);
  };
  walk(payload, [root], []);
}

/** Where a payload carries the channels a rights grant is limited to although the release does not declare them. */
export function undeclaredChannelLimits(
  toolName: string,
  direction: Direction,
  version: string,
  payload: unknown,
  except: ReadonlySet<object>
): PayloadPath[] {
  const paths: PayloadPath[] = [];
  walkDeclared(toolName, direction, version, payload, (value, path, declares) => {
    if (except.has(value)) return;
    for (const key of RIGHTS_CHANNEL_LIMITS) {
      if (value[key] !== undefined && sentAnyway(value, key) && !declares(key)) paths.push([...path, key]);
    }
  });
  return paths;
}

/** Whether the release defines a root `member` for the call, and accepts it beside what `payload` holds. */
export function hasRoomFor(
  toolName: string,
  direction: Direction,
  version: string,
  payload: object,
  member: string
): boolean {
  const root = toolRoot(toolName, direction, version);
  return (
    root !== undefined &&
    indexProperties(expand(root, payload).nodes).schemas.has(member) &&
    !forbidsBeside(root, payload, member)
  );
}

/**
 * Whether the release rejects a root `member` beside what `payload` holds: a
 * success shape that forbids it (`errors`, usually), or a union in which the
 * member would select a second shape.
 */
function forbidsBeside(root: SchemaNode, payload: object, member: string): boolean {
  const has = (schema: Schema): string[] => (Array.isArray(schema.required) ? schema.required.map(String) : []);
  const fits = (schema: Schema): boolean => has(schema).every(name => name === member || Object.hasOwn(payload, name));
  const rulesOut = (not: unknown): boolean =>
    isObject(not) && ((has(not).length === 1 && has(not)[0] === member) || [not.anyOf].flat().some(rulesOut));
  const nodes = expand(root, payload).nodes;
  return nodes.some(({ schema, doc }) => {
    if (fits(schema) && rulesOut(schema.not)) return true;
    const arms = (Array.isArray(schema.oneOf) ? schema.oneOf : [])
      .filter(isObject)
      .map(arm => resolveRef({ schema: arm, doc }, 0).schema)
      .filter(fits);
    return arms.length > 1 && arms.some(arm => has(arm).includes(member));
  });
}

/** Copy-on-write: a payload without the members that no release in `sources` declares and `toVersion` forbids. */
export function withoutForeignMembers<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  sources: readonly string[],
  toVersion: string
): T {
  const source = sources.map(version => toolRoot(toolName, direction, version)).filter((n): n is SchemaNode => !!n);
  const target = toolRoot(toolName, direction, toVersion);
  if (source.length === 0 || !target) return payload;
  const visit = (value: unknown, sourceSchemas: SchemaNode[], targetSchemas: SchemaNode[], depth: number): unknown => {
    if (depth > MAX_DEPTH || value === null || typeof value !== 'object' || targetSchemas.length === 0) return value;
    const sourceNodes = sourceSchemas.flatMap(node => expand(node, value, depth).nodes);
    const targetNodes = targetSchemas.flatMap(node => expand(node, value, depth).nodes);
    if (Array.isArray(value)) {
      const items = (nodes: SchemaNode[]) =>
        nodes.map(node => child(node, node.schema.items)).filter((n): n is SchemaNode => !!n);
      const next = value.map(item => visit(item, items(sourceNodes), items(targetNodes), depth + 1));
      return next.some((item, index) => item !== value[index]) ? next : value;
    }
    const sourceIndex = indexProperties(sourceNodes);
    const targetIndex = indexProperties(targetNodes);
    const closed = targetNodes.some(node => node.schema.additionalProperties === false);
    let out = value as Record<string, unknown>;
    for (const [key, entry] of ownEntries(value)) {
      const known = schemasForKey(sourceIndex, key) ?? nonEmpty(sourceIndex.additional);
      const accepted = schemasForKey(targetIndex, key) ?? nonEmpty(targetIndex.additional);
      if (closed && !known && !accepted) {
        const { [key]: _foreign, ...rest } = out;
        out = rest;
        continue;
      }
      const next = visit(entry, known ?? [], accepted ?? [], depth + 1);
      if (next !== entry) out = { ...out, [key]: next };
    }
    return out;
  };
  return visit(payload, source, [target], 0) as T;
}

const declaredNames = new Map<string, ReadonlySet<string>>();

/** Every property name the release's schema for the tool declares, at any depth. */
export function propertyNamesOf(toolName: string, direction: Direction, version: string): ReadonlySet<string> {
  const root = toolRoot(toolName, direction, version);
  if (!root) return new Set();
  const cacheKey = `${root.doc.base}\0${direction}`;
  const cached = declaredNames.get(cacheKey);
  if (cached) return cached;
  const names = new Set<string>();
  const seen = new Set<unknown>();
  const visit = (value: unknown, doc: SchemaDocument): void => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (isObject(value)) {
      if (isObject(value.properties)) for (const name of Object.keys(value.properties)) names.add(name);
      if (typeof value.$ref === 'string') {
        const target = resolveRef({ schema: value, doc }, 0);
        if (target.schema !== value) visit(target.schema, target.doc);
      }
    }
    for (const entry of Object.values(value)) visit(entry, doc);
  };
  visit(root.schema, root.doc);
  if (declaredNames.size < 512) declaredNames.set(cacheKey, names);
  return names;
}

interface StringMapping {
  /** Cheap test for the strings of interest, so most payloads never touch a schema. */
  matches(value: string): boolean;
  /** Whether a schema that applies to the string declares it. */
  declared(schema: Record<string, unknown>): boolean;
  map(path: string, value: string): string;
}

/**
 * Copy-on-write: replace the strings of a tool payload that the release's
 * schema declares a certain way. Returns the original reference when nothing
 * changes.
 */
export function mapPayloadStrings<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  version: string,
  mapping: StringMapping
): T {
  if (!isObject(payload) || !containsString(payload, mapping.matches)) return payload;
  const root = toolRoot(toolName, direction, version);
  return root ? (mapStrings(payload, [root], '', mapping, 0) as T) : payload;
}

function containsString(value: unknown, matches: (value: string) => boolean, seen = new WeakSet<object>()): boolean {
  if (typeof value === 'string') return matches(value);
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  return ownEntries(value).some(([, entry]) => containsString(entry, matches, seen));
}

/** Own enumerable data properties, read without running a getter or an iterator. */
function ownEntries(value: object): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) entries.push([key, descriptor.value]);
  }
  return entries;
}

function mapStrings(
  value: unknown,
  schemas: SchemaNode[],
  path: string,
  mapping: StringMapping,
  depth: number
): unknown {
  if (depth > MAX_DEPTH || schemas.length === 0) return value;
  if (typeof value === 'string' && !mapping.matches(value)) return value;
  if (value === null || (typeof value !== 'object' && typeof value !== 'string')) return value;
  const nodes = schemas.flatMap(node => expand(node, value, depth).nodes);
  if (typeof value === 'string') {
    return nodes.some(node => mapping.declared(node.schema)) ? mapping.map(path, value) : value;
  }
  if (Array.isArray(value)) {
    const items = nodes.map(node => child(node, node.schema.items)).filter((n): n is SchemaNode => !!n);
    let changed = false;
    const mapped = ownEntries(value).map(([index, item]) => {
      const next = mapStrings(item, items, `${path}[${index}]`, mapping, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    // An array with a getter or a hole is left as is.
    return changed && mapped.length === value.length ? mapped : value;
  }
  const index = indexProperties(nodes);
  let out = value as Record<string, unknown>;
  for (const [key, entry] of ownEntries(value)) {
    const entrySchemas = schemasForKey(index, key) ?? index.additional;
    const mapped = mapStrings(entry, entrySchemas, joinPath(path, key), mapping, depth + 1);
    if (mapped !== entry) out = { ...out, [key]: mapped };
  }
  return out;
}

function refRoot(schemaRef: string, version: string): SchemaNode | undefined {
  let document;
  try {
    document = getSchemaDocumentByRef(schemaRef, version);
  } catch {
    return undefined;
  }
  if (!document) return undefined;
  const root = document.schema as Schema;
  return { schema: root, doc: { root, base: absoluteBase(root.$id), version } };
}

/**
 * Project a payload whose shape is a shared schema rather than a tool's
 * (`core/error.json` for an error, say) from the `fromVersion` schema to the
 * `toVersion` schema, with the same diff as {@link projectToolPayload}.
 * Returns the original reference unchanged when nothing needs removing or when
 * either release has no such schema.
 */
export function projectSchemaPayload<T>(
  schemaRef: string,
  payload: T,
  fromVersion: string,
  toVersion: string
): ProjectionResult<T> {
  const source = refRoot(schemaRef, fromVersion);
  const target = refRoot(schemaRef, toVersion);
  if (!source || !target || !isObject(payload)) return { value: payload, dropped: [] };
  const report: ProjectionReport = { dropped: [], renamed: [] };
  const projected = project(payload, [source], [target], '', report, 0);
  return { value: (projected === OMIT ? payload : projected) as T, ...report };
}

function typesObject(schema: Schema): boolean {
  return schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object'));
}

function keepDeclared(
  value: unknown,
  nodes: SchemaNode[],
  path: string,
  dropped: ProjectionDrop[],
  depth: number
): unknown {
  if (depth > MAX_DEPTH) throw new RangeError('Value exceeds the maximum schema projection depth');
  const expanded = nodes.flatMap(node => expand(node, value, depth).nodes);
  // An unresolved reference would let its whole subtree through unexamined.
  if (expanded.some(node => typeof node.schema.$ref === 'string')) {
    throw new Error('Declared-member projection could not resolve a schema reference');
  }
  if (Array.isArray(value)) {
    const items = expanded.map(node => child(node, node.schema.items)).filter((n): n is SchemaNode => !!n);
    if (items.length === 0) return value;
    let changed = false;
    const out = value.map((item, index) => {
      const projected = keepDeclared(item, items, `${path}[${index}]`, dropped, depth + 1);
      if (projected !== item) changed = true;
      return projected;
    });
    return changed ? out : value;
  }
  if (!isObject(value)) return value;
  const index = indexProperties(expanded);
  // Only a schema that explicitly types the value as an object while declaring
  // no members is a free-form map, such as `ext`. Any other undeclaring
  // schema (a scalar type, or none) keeps none of the object's members.
  if (!index.declares && expanded.some(node => typesObject(node.schema))) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = joinPath(path, key);
    const schemas = schemasForKey(index, key) ?? nonEmpty(index.additional);
    if (!schemas) {
      dropped.push({ path: entryPath, kind: 'field' });
      changed = true;
      continue;
    }
    const projected = keepDeclared(entry, schemas, entryPath, dropped, depth + 1);
    if (projected !== entry) changed = true;
    out[key] = projected;
  }
  return changed ? out : value;
}

/**
 * Remove every member the schema at `schemaRef` does not declare, at any depth.
 * Declared free-form maps (objects whose schema declares no properties, such as
 * `ext`) keep their contents, and a typed `additionalProperties` schema
 * declares its keys; the boolean `additionalProperties: true` of an open object
 * declares nothing. Used where AdCP 3.3.0-beta.6 opened schemas
 * (adcontextprotocol/adcp#8866) that the SDK relied on to keep undeclared data
 * out. Throws when the schema is unavailable or the value is deeper than the
 * projection bound.
 */
export function projectToDeclaredMembers<T>(schemaRef: string, value: T, version?: string): ProjectionResult<T> {
  const document = getSchemaDocumentByRef(schemaRef, version);
  if (!document) throw new Error(`Schema unavailable for declared-member projection: ${schemaRef}`);
  const root = document.schema as Schema;
  const node: SchemaNode = {
    schema: root,
    doc: { root, base: absoluteBase(root.$id), version: version ?? document.resolvedVersion },
  };
  const dropped: ProjectionDrop[] = [];
  return { value: keepDeclared(value, [node], '', dropped, 0) as T, dropped };
}

const NO_PROTECTED_KEYS: ReadonlySet<string> = new Set();

/** Envelope fields the protocol has defined since 3.0, used when a bundle omits the envelope schemas. */
const BASELINE_ENVELOPE_KEYS = [
  'adcp_error',
  'adcp_major_version',
  'adcp_version',
  'context',
  'context_id',
  'governance_context',
  'message',
  'payload',
  'push_notification_config',
  'replayed',
  'status',
  'task_id',
  'timestamp',
];

const envelopeKeyCache = new Map<string, ReadonlySet<string>>();

/**
 * Root-level fields of the protocol and version envelopes. The envelope
 * applies to every task payload whether or not a task schema composes it
 * (some 3.2 proposal-flow responses did not, which DR-0036 correction (b)
 * fixes), so the projection never removes them.
 */
function envelopeKeys(version: string): ReadonlySet<string> {
  const cached = envelopeKeyCache.get(version);
  if (cached) return cached;
  const keys = new Set(BASELINE_ENVELOPE_KEYS);
  for (const ref of ['core/protocol-envelope.json', 'core/version-envelope.json']) {
    try {
      const properties = getSchemaDocumentByRef(ref, version)?.schema.properties;
      if (isObject(properties)) for (const key of Object.keys(properties)) keys.add(key);
    } catch {
      // A bundle without the envelope schemas keeps the baseline set.
    }
  }
  envelopeKeyCache.set(version, keys);
  return keys;
}

/** Whether the release's schema bundle defines a request schema for the tool. */
export function releaseDefinesTool(toolName: string, version: string): boolean {
  try {
    return getToolSchemaDocument(toolName, 'request', version) !== undefined;
  } catch {
    return false;
  }
}
