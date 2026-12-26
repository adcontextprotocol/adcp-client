/**
 * Schema documents as the type generators read them.
 *
 * Two authoring patterns AdCP 4.0 introduced change nothing on the wire but
 * would change the generated output, so they are undone on the generators'
 * copy. Runtime validation always compiles the untouched signed bundle.
 */

import { schemaRefToCacheRelativePath } from '../schema-cache-ref';

type SchemaDocument = Record<string, unknown>;

/**
 * Shared string formats AdCP 4.0 moved into their own documents. Referencing
 * them by name would turn every date field into a `Timestamp` alias of
 * `string`; 3.x spelled them inline.
 *
 * 4.0 also requires a UTC `Z` through a `pattern`. The generated Zod schemas read
 * 3.x peers too, whose timestamps may carry an offset, so the pattern is left to
 * the JSON Schema validators, which judge each peer by its own release.
 */
const SHARED_SCALARS: Readonly<Record<string, SchemaDocument>> = {
  'core/timestamp.json': { type: 'string', format: 'date-time' },
  'core/calendar-date.json': { type: 'string', format: 'date' },
};

function isDocument(value: unknown): value is SchemaDocument {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Map every object in a schema document, children first. Literal keywords hold data, not schemas. */
function mapSchemaObjects(value: unknown, transform: (schema: SchemaDocument) => unknown): unknown {
  if (Array.isArray(value)) return value.map(item => mapSchemaObjects(item, transform));
  if (!isDocument(value)) return value;
  return transform(
    Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        ['const', 'enum', 'default', 'examples'].includes(key) ? child : mapSchemaObjects(child, transform),
      ])
    )
  );
}

/** The `pattern` 4.0 adds beside a date format, as bundled documents carry it in place. */
const SHARED_SCALAR_PATTERNS = new Set([
  '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$',
  '^\\d{4}-\\d{2}-\\d{2}$',
]);

/** The shared scalar in `anyOf: [<shared scalar>, { type: 'null' }]`, which is how 4.0 writes a nullable date. */
function nullableSharedScalar(members: unknown): SchemaDocument | undefined {
  if (!Array.isArray(members) || members.length !== 2) return undefined;
  const scalar = members.find(member => isDocument(member) && member.type === 'string');
  const isNull = members.some(
    member => isDocument(member) && member.type === 'null' && Object.keys(member).length === 1
  );
  return isNull && Object.values(SHARED_SCALARS).some(shared => JSON.stringify(shared) === JSON.stringify(scalar))
    ? scalar
    : undefined;
}

/**
 * Replace a `$ref` to a shared scalar with the scalar, keeping the referring
 * site's annotations. A nullable one becomes `type: ['string', 'null']`, the
 * 3.x spelling, so its format still reaches the generated types and schemas.
 */
export function inlineSharedScalarRefs(schema: unknown): unknown {
  return mapSchemaObjects(schema, node => {
    const nullable = nullableSharedScalar(node.anyOf);
    if (nullable) {
      const { anyOf: _anyOf, ...annotations } = node;
      return { ...nullable, type: ['string', 'null'], ...annotations };
    }
    if ((node.format === 'date-time' || node.format === 'date') && SHARED_SCALAR_PATTERNS.has(node.pattern as string)) {
      const { pattern: _pattern, ...scalar } = node;
      return scalar;
    }
    const target = typeof node.$ref === 'string' ? schemaRefToCacheRelativePath(node.$ref) : null;
    const scalar = target === null ? undefined : SHARED_SCALARS[target];
    if (!scalar) return node;
    const { $ref: _ref, ...annotations } = node;
    return { ...scalar, ...annotations };
  });
}

/**
 * Replace local `#/$defs/<name>` references with the definition. The generators
 * merge parts of `core/brand-ref.json` into the documents that refer to it,
 * where a pointer into its own `$defs` no longer resolves.
 */
export function inlineLocalDefinitions(schema: unknown): unknown {
  if (!isDocument(schema) || !isDocument(schema.$defs)) return schema;
  const { $defs: definitions, ...root } = schema;
  const expand = (value: unknown, open: readonly string[]): unknown =>
    mapSchemaObjects(value, node => {
      const name = typeof node.$ref === 'string' ? /^#\/\$defs\/([^/]+)$/.exec(node.$ref)?.[1] : undefined;
      if (name === undefined) return node;
      if (!(name in definitions) || open.includes(name)) throw new Error(`Cannot inline local definition ${name}`);
      const { $ref: _ref, ...annotations } = node;
      return { ...(expand(definitions[name], [...open, name]) as SchemaDocument), ...annotations };
    });
  return expand(root, []);
}

/** `schema`, read from `relativePath` in the schema cache, as the type generators consume it. */
export function codegenSchemaDocument<T>(relativePath: string, schema: T): T {
  const document = relativePath === 'core/brand-ref.json' ? inlineLocalDefinitions(schema) : schema;
  return inlineSharedScalarRefs(document) as T;
}

/** Fail when the pinned bundle's shared scalars no longer match the copies inlined here. */
export function assertSharedScalarsMatch(readDocument: (relativePath: string) => SchemaDocument | undefined): void {
  for (const [relativePath, scalar] of Object.entries(SHARED_SCALARS)) {
    const source = readDocument(relativePath);
    if (!source) continue;
    const {
      $schema: _schema,
      $id: _id,
      title: _title,
      description: _description,
      pattern: _pattern,
      ...constraints
    } = source;
    if (JSON.stringify(constraints) !== JSON.stringify(scalar)) {
      throw new Error(`${relativePath} changed; update SHARED_SCALARS in scripts/lib/codegen-schema-document.ts`);
    }
  }
}
