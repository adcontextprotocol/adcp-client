#!/usr/bin/env tsx

import { generate } from 'ts-to-zod';
import $RefParser from '@apidevtools/json-schema-ref-parser';
import { jsonSchemaToZod } from 'json-schema-to-zod';
import ts from 'typescript';
import { writeFileSync, readFileSync, existsSync, readdirSync } from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { relaxArrayCardinalityTypes } from './typescript-array-cardinality';
import { codegenSchemaDocument, inlineSharedScalarRefs } from './lib/codegen-schema-document';
import { retainedSchemaPath } from './lib/retained-schemas';
import { schemaRefToCacheRelativePath } from './schema-cache-ref';

/**
 * Generate Zod v4 schemas from TypeScript types
 * Uses ts-to-zod to convert our generated TypeScript types to Zod schemas
 *
 * This script generates schemas for ALL types in the source files.
 * Previously we used a whitelist approach, but that was fragile and caused
 * missing dependency bugs. Generating everything is simpler and more reliable.
 */

const CORE_SOURCE_FILE = path.join(__dirname, '../src/lib/types/core.generated.ts');
const TOOLS_SOURCE_FILE = path.join(__dirname, '../src/lib/types/tools.generated.ts');
const OUTPUT_FILE = path.join(__dirname, '../src/lib/types/schemas.generated.ts');
const SOURCE_SCHEMA_CACHE_ROOT = path.join(__dirname, '../schemas/cache/latest');

type SourceSchemaReader = (file: string, pointer?: string) => Record<string, unknown>;

/**
 * Read one object schema from the synced source cache by file and JSON
 * Pointer. AdCP 3.x schemas are open unless the source closes them with
 * `additionalProperties: false` (adcontextprotocol/adcp#8866), so the
 * post-processors that restore strictness lost in the TypeScript projection
 * read closure from here instead of asserting it. A missing file or pointer
 * fails generation: the source moved and its mapping needs review.
 */
function sourceSchemaAt(file: string, pointer = ''): Record<string, unknown> {
  const sourcePath = retainedSchemaPath(file, SOURCE_SCHEMA_CACHE_ROOT) ?? path.join(SOURCE_SCHEMA_CACHE_ROOT, file);
  let node: unknown = JSON.parse(readFileSync(sourcePath, 'utf8'));
  for (const token of pointer.split('/').slice(1)) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    node = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined;
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new Error(`Source schema ${file}#${pointer} is missing or is not an object schema.`);
  }
  return node as Record<string, unknown>;
}

/** The Zod unknown-key policy a source object schema declares: strict only when it is closed. */
function sourceUnknownKeyPolicy(schema: Record<string, unknown>): '.strict()' | '.passthrough()' {
  return schema.additionalProperties === false ? '.strict()' : '.passthrough()';
}

/**
 * JSON Pointers of the open inline object schemas below a source object.
 * A post-processor that closes a whole generated expression must not close
 * these by accident, so it fails generation when one appears outside its
 * reviewed exceptions. `$ref` targets are separate exports and are skipped.
 */
function openInlineObjectPointers(schema: Record<string, unknown>, pointer = ''): string[] {
  const open: string[] = [];
  const visit = (node: unknown, at: string): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const child = node as Record<string, unknown>;
    if (typeof child.$ref === 'string') return;
    if ((child.type === 'object' || child.properties) && child.additionalProperties !== false) open.push(at);
    descend(child, at);
  };
  const descend = (node: Record<string, unknown>, at: string): void => {
    if (node.properties && typeof node.properties === 'object') {
      for (const [name, child] of Object.entries(node.properties as Record<string, unknown>)) {
        visit(child, `${at}/properties/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`);
      }
    }
    visit(node.items, `${at}/items`);
    visit(node.additionalProperties, `${at}/additionalProperties`);
    for (const keyword of ['oneOf', 'anyOf', 'allOf'] as const) {
      const members = node[keyword];
      if (Array.isArray(members)) members.forEach((member, index) => visit(member, `${at}/${keyword}/${index}`));
    }
  };
  descend(schema, pointer);
  return open;
}

/**
 * Schema construction only creates local validators and captures their dependencies.
 * Wrap the entire initializer in a pure IIFE so unused definitions, including all
 * nested Zod calls and format helpers, can be removed by consumer bundlers. Marking
 * only the outer Zod call pure would leave its effectful-looking arguments behind.
 * Run this last so structural post-processors still see their original expressions.
 */
function postProcessPureInitializers(content: string): string {
  const source = ts.createSourceFile('adcp-generated-zod.ts', content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const edits: { start: number; end: number; text: string }[] = [];
  for (const statement of source.statements) {
    // Generated initializers must construct local validators, without shared
    // registry setup or other externally observable initialization effects.
    if (
      ts.isImportDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      (ts.isExportDeclaration(statement) && statement.isTypeOnly)
    ) {
      continue;
    }
    if (!ts.isVariableStatement(statement)) {
      throw new Error('Generated schemas may only contain imports, types, and const declarations.');
    }
    if (!(statement.declarationList.flags & ts.NodeFlags.Const)) {
      throw new Error('Generated schema initializers must be const before marking them pure.');
    }
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer;
      if (!initializer) continue;
      const start = initializer.getStart(source);
      const leadingTrivia = content.slice(initializer.getFullStart(), start);
      if (
        leadingTrivia.includes('@__PURE__') &&
        ts.isCallExpression(initializer) &&
        initializer.arguments.length === 0 &&
        ts.isParenthesizedExpression(initializer.expression) &&
        ts.isArrowFunction(initializer.expression.expression) &&
        initializer.expression.expression.parameters.length === 0
      ) {
        continue;
      }
      edits.push({
        start,
        end: initializer.end,
        text: `/* @__PURE__ */ (() => (${initializer.getText(source)}))()`,
      });
    }
  }
  return edits
    .reverse()
    .reduce((result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end), content);
}

/**
 * Post-process generated Zod schemas to convert .optional() to .nullish() globally.
 * This is needed because real-world API responses often send explicit null values for optional
 * fields, but ts-to-zod generates .optional() which only accepts undefined.
 * Using .nullish() accepts both undefined and null.
 *
 * Many JSON serializers (Python, Java, etc.) default to sending null for absent optional fields,
 * so treating "optional" as "can be undefined OR null" is the pragmatic approach.
 */
function postProcessForNullish(content: string): string {
  // Replace .optional() with .nullish() globally, except when preceded by .never()
  // z.never().optional() must stay as-is: it means "this field must not be provided",
  // and converting to .nullish() would allow null values through, weakening that constraint.
  return content.replace(/(?<!\.never\(\))\.optional\(\)/g, '.nullish()');
}

/**
 * Post-process generated Zod schemas to fix imports from "undefined".
 *
 * ts-to-zod generates `import { type X } from "undefined"` for recursive types
 * when passed combined source text instead of real file paths. The TypeScript type
 * is needed for the z.ZodSchema<X> annotation on z.lazy() schemas. Since all tool
 * types live in tools.generated.ts (same directory as the output), replace the
 * broken import with the correct relative path.
 */
function postProcessUndefinedImports(content: string): string {
  return content.replace(/from "undefined"/g, 'from "./tools.generated"');
}

/**
 * Large union schemas exceed TypeScript's serialization limit (TS7056) when their inferred
 * type has to be written into a .d.ts file. The fix is to give them an explicit `z.ZodType`
 * annotation so TypeScript stops trying to serialize the inferred shape.
 *
 * ts-to-zod doesn't know which schemas will trip TS7056, so we patch the known offenders
 * after generation. If a new schema hits TS7056 in the future, add it to this list rather
 * than scattering annotations across the codebase.
 */
/**
 * Schemas that hit TS7056. Each entry maps the schema name to the typed
 * surface its `z.ZodType<TS>` annotation should carry — without the typed
 * parameter, callers that destructure `params` get `unknown`, breaking
 * downstream inference.
 *
 * Existing entries (`AdCPAsyncResponseDataSchema`, `MCPWebhookPayloadSchema`)
 * use bare `z.ZodType` because they're validation-only — adopters consume
 * the output through `.parse()`'s type-narrowing, not inference. Newer
 * entries from the 3.1.0-beta.2 pin flip carry a TS type because internal
 * call sites destructure their output.
 */
/**
 * Schemas that hit TS7056. Entries can carry an optional `tsType` (the
 * Output/Input TS type for `z.ZodType<T, T>`) and an optional `objectShape`
 * flag — when true, the schema is annotated as `z.ZodObject<...>` instead
 * of `z.ZodType<...>` so call sites that need ZodObject methods (like
 * `withOptionalAccount(...)` which constrains to `z.ZodObject<any>`)
 * keep working.
 *
 * Generated annotations are intentionally verbose; add new TS7056 cases here
 * instead of hand-authoring equivalent schema declarations elsewhere.
 */
const TS7056_SCHEMAS: Array<{
  name: string;
  tsType?: string;
  objectShape?: boolean;
  typeSource?: 'tools' | 'core' | 'v2-projection';
  typedInput?: boolean;
}> = [
  { name: 'AdCPAsyncResponseDataSchema' },
  { name: 'MCPWebhookPayloadSchema' },
  {
    name: 'MediaBuyDeliveryWebhookResultSchema',
    tsType: 'MediaBuyDeliveryWebhookResult',
    objectShape: true,
    typeSource: 'core',
  },
  // 3.1.0-beta.2 pin flip — `.and(z.union([...]))` compound patterns push
  // inferred types past TS7056's .d.ts serialization limit. Carry the TS
  // type so callers' `params` keep narrowing.
  { name: 'PreviewCreativeRequestSchema', tsType: 'PreviewCreativeRequest', objectShape: true },
  { name: 'UpdateMediaBuyRequestSchema', tsType: 'UpdateMediaBuyRequest', objectShape: true },
  { name: 'UpdateMediaBuyResponseSchema', tsType: 'UpdateMediaBuyResponse' },
  { name: 'BuildCreativeResponseSchema', tsType: 'BuildCreativeResponse' },
  { name: 'RequestProposalsResponseSchema', tsType: 'RequestProposalsResponse' },
  { name: 'RefineProposalsResponseSchema', tsType: 'RefineProposalsResponse' },
  { name: 'SyncEventSourcesResponseSchema', tsType: 'SyncEventSourcesResponse' },
  { name: 'AssetVariantSchema', tsType: 'AssetVariant', typeSource: 'core', typedInput: true },
  { name: 'VideoBriefAssetSchema', tsType: 'VideoBriefAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'AudienceEvidenceSchema' },
  { name: 'AudienceEvidenceSelectionSchema' },
  { name: 'ProductSchema', tsType: 'Product', objectShape: true },
  // Public creative asset schemas are loose objects at runtime, but their
  // parse output must remain assignable to the corresponding generated
  // protocol interfaces. Without explicit annotations, nested passthrough
  // objects such as Provenance acquire incompatible string index signatures.
  { name: 'ImageAssetSchema', tsType: 'ImageAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'VideoAssetSchema', tsType: 'VideoAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'AudioAssetSchema', tsType: 'AudioAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'TextAssetSchema', tsType: 'TextAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'URLAssetSchema', tsType: 'URLAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'HTMLAssetSchema', tsType: 'HTMLAsset', objectShape: true, typeSource: 'core', typedInput: true },
  {
    name: 'JavaScriptAssetSchema',
    tsType: 'JavaScriptAsset',
    objectShape: true,
    typeSource: 'core',
    typedInput: true,
  },
  { name: 'ZipAssetSchema', tsType: 'ZipAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'WebhookAssetSchema', tsType: 'WebhookAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'CSSAssetSchema', tsType: 'CSSAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'MarkdownAssetSchema', tsType: 'MarkdownAsset', objectShape: true, typeSource: 'core', typedInput: true },
  { name: 'CardAssetSchema', tsType: 'CardAsset', objectShape: true, typeSource: 'core', typedInput: true },
  {
    name: 'GetProductsRequestSchema',
    tsType: 'GetProductsRequest',
    objectShape: true,
  },
  { name: 'GetProductsAsyncInputRequiredSchema' },
  { name: 'WholesaleFeedEventSchema' },
  { name: 'PackageRequestSchema', tsType: 'PackageRequest', objectShape: true },
  { name: 'ExplicitPackagesWithFixedAllocationSchema' },
  { name: 'PackageSchema', tsType: 'Package', objectShape: true },
  { name: 'CreateMediaBuySuccessSchema' },
  { name: 'PackageUpdateSchema', tsType: 'PackageUpdate', objectShape: true, typeSource: 'core' },
  { name: 'UpdateMediaBuySuccessSchema' },
  { name: 'CreativeLocalizationReadbackSchema' },
  { name: 'SyncCreativesRequestSchema', tsType: 'SyncCreativesRequest', objectShape: true },
  { name: 'SyncCreativesSuccessSchema' },
  { name: 'GetProductsCompletionSchema' },
  { name: 'ComplianceTaskCompletionDataSchema' },
  { name: 'MediaBuySchema' },
  { name: 'GetProductsResponseSchema', tsType: 'GetProductsResponse', objectShape: true },
  { name: 'CreateMediaBuyResponseSchema' },
  { name: 'SyncCreativesResponseSchema' },
  { name: 'ListedCreativeNamedFormatReferenceSchema' },
  { name: 'ListedCreativeCanonicalFormatKindSchema' },
  { name: 'CreateMediaBuyRequestSchema', tsType: 'CreateMediaBuyRequest', objectShape: true },
  { name: 'CanonicalProposalSchema', tsType: 'CanonicalProposal', objectShape: true },
  { name: 'TargetingOverlaySchema', tsType: 'TargetingOverlay', objectShape: true },
  { name: 'TargetingOverlayInputSchema', tsType: 'TargetingOverlayInput', objectShape: true },
  { name: 'GetMediaBuysResponseMediaBuySchema' },
  { name: 'GetMediaBuysResponseSchema' },
  { name: 'WholesaleFeedWebhookSchema' },
  { name: 'ComplyTestControllerRequestSchema', objectShape: true },
  { name: 'ListCreativesResponseSchema' },
  // 3.2.0-beta.6 expands canonical format declarations and creative-agent
  // responses enough to exceed declaration serialization limits.
  { name: 'ProductFormatDeclarationSchema', tsType: 'ProductFormatDeclaration', objectShape: true },
  { name: 'PlacementSchema', tsType: 'Placement' },
  { name: 'FormatSchema', tsType: 'Format', objectShape: true, typeSource: 'core' },
  { name: 'TransformerSchema', tsType: 'Transformer', objectShape: true },
  { name: 'AvailablePackageSchema', tsType: 'AvailablePackage', objectShape: true, typeSource: 'core' },
  { name: 'ListCreativeFormatsResponseSchema', tsType: 'ListCreativeFormatsResponse', objectShape: true },
  { name: 'PackageStatusSchema', tsType: 'PackageStatus', objectShape: true },
  {
    name: 'ListTransformersResponseCreativeAgentSchema',
    tsType: 'ListTransformersResponseCreativeAgent',
    objectShape: true,
  },
  { name: 'GetAdCPCapabilitiesResponseSchema', tsType: 'GetAdCPCapabilitiesResponse', objectShape: true },
  { name: 'ListTransformersResponseSchema', tsType: 'ListTransformersResponse', objectShape: true },
  {
    name: 'CanonicalFormatSellerRenderedStatefulDisplaySchema',
    tsType: 'CanonicalFormatSellerRenderedStatefulDisplay',
    objectShape: true,
  },
  {
    name: 'CanonicalFormatCoordinatedPlacementsSchema',
    tsType: 'CanonicalFormatCoordinatedPlacements',
    objectShape: true,
  },
];

function postProcessTS7056Annotations(content: string): string {
  let result = content;
  const productObjectShapeType = `{ [K in keyof Product]-?: K extends 'publisher_properties' ? z.ZodType<PublisherPropertySelector[], PublisherPropertySelector[]> : undefined extends Product[K] ? z.ZodOptional<z.ZodType<Exclude<Product[K], undefined>, Exclude<Product[K], undefined>>> : z.ZodType<Product[K], Product[K]> }`;
  const typesToImport = {
    tools: new Set<string>(),
    core: new Set<string>(),
    v2Projection: new Set<string>(),
  };
  for (const { name, tsType, objectShape, typeSource = 'tools', typedInput = false } of TS7056_SCHEMAS) {
    const pattern = new RegExp(`export const ${name} = `);
    if (!pattern.test(result)) {
      throw new Error(
        `postProcessTS7056Annotations: expected to find "export const ${name} = " in generated output. ` +
          'The schema may have been renamed or removed — update TS7056_SCHEMAS.'
      );
    }
    // Object-shaped schemas (pure `z.object({...}).passthrough()`) are
    // annotated as ZodObjects so call sites that use `.shape`, `.extend()`,
    // `.pick()`, or `.omit()` keep working. When a TS type is available,
    // keep the shape keys and field value types tied to that type so
    // downstream helpers like customToolFor() still infer typed args. Use the
    // concrete loose-object config: `any` makes every derived schema infer as
    // `any` in Zod 4. The trailing ZodType keeps exact parse output for
    // intersection/union-backed TypeScript contracts whose common object keys
    // alone cannot reconstruct the full public type.
    //
    // Intersection-shaped schemas (`z.object().passthrough().and(z.union(...))`)
    // use the 2-type-param `z.ZodType<Output, Input>` form. `z.input<typeof X>`
    // resolves to the right shape, and `& Record<string, unknown>` reflects
    // the runtime passthrough so callers expecting `Record<string, unknown>`
    // keep their narrowing.
    let annotation: string;
    if (objectShape) {
      if (tsType) {
        const widened = `${tsType} & Record<string, unknown>`;
        const typedObjectShape = `{ [K in keyof ${tsType}]-?: undefined extends ${tsType}[K] ? z.ZodOptional<z.ZodType<Exclude<${tsType}[K], undefined>, Exclude<${tsType}[K], undefined>>> : z.ZodType<${tsType}[K], ${tsType}[K]> }`;
        const objectShapeType =
          name === 'PreviewCreativeRequestSchema'
            ? `{ request_type: z.ZodType<PreviewCreativeRequest['request_type'], PreviewCreativeRequest['request_type']> } & Record<string, z.ZodType>`
            : name === 'ProductSchema'
              ? 'ProductSchemaShape'
              : typedObjectShape;
        // Product composition has two deliberate compatibility bridges:
        // adopters replace publisher selectors with resolved properties and
        // older placement views with their local output shape. Keep normal
        // safeExtend compatibility checks for every other existing field and
        // preserve the bridges across staged composition.
        const objectType =
          name === 'ProductSchema'
            ? `ProductSchemaObject<${objectShapeType}>`
            : `z.ZodObject<${objectShapeType}, z.core.$loose>`;
        annotation = typedInput
          ? `Omit<${objectType}, keyof z.ZodType> & z.ZodType<${widened}, ${tsType}>`
          : `${objectType} & z.ZodType<${widened}, ${widened}>`;
        const importBucket = typeSource === 'v2-projection' ? typesToImport.v2Projection : typesToImport[typeSource];
        importBucket.add(tsType);
        if (name === 'ProductSchema') typesToImport.tools.add('PublisherPropertySelector');
      } else {
        annotation =
          name === 'ProductSchema'
            ? 'z.ZodObject<{ product_id: z.ZodType; name: z.ZodType; description: z.ZodType; forecast: z.ZodType }>'
            : 'z.ZodObject<Record<string, z.ZodType>, any>';
      }
    } else if (tsType) {
      const widened = `${tsType} & Record<string, unknown>`;
      annotation = typedInput ? `z.ZodType<${tsType}, ${tsType}>` : `z.ZodType<${widened}, ${widened}>`;
      const importBucket = typeSource === 'v2-projection' ? typesToImport.v2Projection : typesToImport[typeSource];
      importBucket.add(tsType);
    } else {
      annotation = 'z.ZodType';
    }
    const projectionGuard = tsType
      ? '// @ts-ignore -- preserve the public schema type across lossy TS-to-Zod projection details.\n'
      : '';
    result = result.replace(pattern, `${projectionGuard}export const ${name}: ${annotation} = `);
  }
  // Inject `import type { ... } from './tools.generated'` for the typed-zod
  // entries. The compound schemas reference response types defined there.
  if (typesToImport.tools.size > 0 || typesToImport.core.size > 0 || typesToImport.v2Projection.size > 0) {
    const importStatements = [
      typesToImport.tools.size > 0
        ? `import type { ${[...typesToImport.tools].join(', ')} } from './tools.generated';`
        : undefined,
      typesToImport.core.size > 0
        ? `import type { ${[...typesToImport.core].join(', ')} } from './core.generated';`
        : undefined,
      typesToImport.v2Projection.size > 0
        ? `import type { ${[...typesToImport.v2Projection].join(', ')} } from '../v2/projection/creative-delivery';`
        : undefined,
    ]
      .filter(Boolean)
      .join('\n');
    const productSchemaHelperTypes = `export type ProductSchemaShape = ${productObjectShapeType};
export type ProductSchemaSafeExtendShape<
  Base extends z.core.$ZodShape,
  U extends z.core.$ZodShape,
> = {
  [K in keyof U]: K extends 'publisher_properties' | 'placements'
    ? U[K]
    : K extends keyof Base
      ? z.core.output<U[K]> extends z.core.output<Base[K]>
        ? z.core.input<U[K]> extends z.core.input<Base[K]>
          ? U[K]
          : never
        : never
      : U[K];
};
export type ProductSchemaObject<Shape extends z.core.$ZodShape> = {
  safeExtend<U extends z.core.$ZodShape>(
    shape: ProductSchemaSafeExtendShape<Shape, U>
  ): ProductSchemaObject<Omit<Shape, keyof U> & U>;
} & z.ZodObject<Shape, z.core.$loose>;`;
    result = result.replace(
      /import { z } from "zod";\n/,
      `import { z } from "zod";\n${importStatements}\n${productSchemaHelperTypes}\n`
    );
  }
  return result;
}

/**
 * Preserve CreateMediaBuyRequestSchema as a ZodObject. The source type is an
 * intersection between the shared request envelope and a lifecycle-mode
 * union, which ts-to-zod naturally projects as ZodIntersection. Reapplying
 * that union through a refinement keeps identical validation while retaining
 * public object helpers such as `.shape`, `.pick()`, and `.extend()`.
 */
function postProcessCreateMediaBuyRequestObject(content: string): string {
  const lifecycle =
    'z.union([ExplicitPackagesWithFixedAllocationSchema, ExplicitPackagesWithSellerOptimizedAllocationSchema, CommittedProposalExecutionSchema])';
  const escapedLifecycle = lifecycle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `export const CreateMediaBuyRequestSchema = ${escapedLifecycle}\\.and\\((z\\.object\\(\\{[\\s\\S]*?^\\}\\)\\.passthrough\\(\\))\\);`,
    'm'
  );
  if (!pattern.test(content)) {
    throw new Error(
      'postProcessCreateMediaBuyRequestObject: expected the generated lifecycle-union intersection. ' +
        'The source shape changed — update this projection deliberately.'
    );
  }
  return content.replace(
    pattern,
    `export const CreateMediaBuyRequestSchema = $1.superRefine((value, ctx) => {\n` +
      `    const lifecycleResult = ${lifecycle}.safeParse(value);\n` +
      `    if (!lifecycleResult.success) {\n` +
      `        for (const issue of lifecycleResult.error.issues) {\n` +
      `            ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });\n` +
      `        }\n` +
      `    }\n` +
      `});`
  );
}

/**
 * Post-process generated Zod schemas to loosen explicit type annotations on lazy schemas.
 *
 * ts-to-zod generates `export const XSchema: z.ZodSchema<X> = z.lazy(() => ...)` for
 * recursive types. After our .nullish() post-processing the inferred type no longer
 * matches the strict TypeScript type X (optional fields become `T | null | undefined`
 * instead of `T | undefined`). Replace the annotation with `z.ZodTypeAny` to avoid
 * the incompatibility while still breaking the circular reference TypeScript needs.
 *
 * Note: `[^>]+` assumes the type parameter is a simple identifier with no nested generics
 * (e.g., `z.ZodSchema<Foo>` not `z.ZodSchema<Map<string, Foo>>`). ts-to-zod only ever
 * generates simple identifiers here in practice.
 */
function postProcessLazyTypeAnnotations(content: string): string {
  const result = content.replace(/: z\.ZodSchema<[^>]+>/g, ': z.ZodTypeAny');
  // Guard: if any broken annotation remains, fail fast rather than silently produce
  // a TypeScript error that's hard to trace back to this post-processing step.
  if (result.includes('from "undefined"') || result.includes(': z.ZodSchema<')) {
    throw new Error(
      'postProcessLazyTypeAnnotations: unresolved z.ZodSchema<> annotation or "undefined" import in output. ' +
        'A recursive type may have a nested generic parameter — update the regex.'
    );
  }
  return result;
}

const typePrinter = ts.createPrinter({ removeComments: true });
function canonicalSchemaExpression(expression: string): string {
  const sourceFile = ts.createSourceFile(
    'zod-expression.ts',
    `const schema = ${expression};`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const statement = sourceFile.statements[0];
  if (!statement || !ts.isVariableStatement(statement)) return expression;
  const initializer = statement.declarationList.declarations[0]?.initializer;
  return initializer ? typePrinter.printNode(ts.EmitHint.Expression, initializer, sourceFile) : expression;
}

/** Reflect checked nonempty array bounds without changing their JSON Schema. */
function postProcessNonemptyArrays(content: string): string {
  const source = ts.createSourceFile('schemas.ts', content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  type Edit = { start: number; end: number; text: string };
  const render = (node: ts.Node, edits: Edit[]): string => {
    const start = node.getStart(source);
    return edits
      .filter(edit => edit.start >= start && edit.end <= node.end)
      .reverse()
      .reduce(
        (text, edit) => text.slice(0, edit.start - start) + edit.text + text.slice(edit.end - start),
        node.getText(source)
      );
  };
  const visit = (node: ts.Node): Edit[] => {
    const edits: Edit[] = [];
    ts.forEachChild(node, child => {
      edits.push(...visit(child));
    });
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'min' ||
      node.arguments.length !== 1 ||
      !ts.isNumericLiteral(node.arguments[0]!) ||
      node.arguments[0]!.text !== '1'
    )
      return edits;
    const array = node.expression.expression;
    if (
      !ts.isCallExpression(array) ||
      !ts.isPropertyAccessExpression(array.expression) ||
      !ts.isIdentifier(array.expression.expression) ||
      array.expression.expression.text !== 'z' ||
      array.expression.name.text !== 'array' ||
      !array.arguments[0]
    )
      return edits;
    return [
      { start: node.getStart(source), end: node.end, text: `nonemptyArray(${render(array.arguments[0], edits)})` },
    ];
  };
  return render(source, visit(source));
}

/**
 * Normalize homogeneous tuple/rest projections whose array provenance was lost
 * during JSON Schema -> TypeScript generation (for example array branches inside
 * patternProperties). Fixed tuples and bounded structural tuple unions are not
 * touched. Token comparison ignores generator indentation without conflating
 * whitespace inside string or regular-expression literals.
 */
function postProcessTupleRestArrays(content: string): string {
  const marker = 'z.tuple(';
  let result = '';
  let cursor = 0;

  while (cursor < content.length) {
    const tupleStart = content.indexOf(marker, cursor);
    if (tupleStart < 0) {
      result += content.slice(cursor);
      break;
    }

    result += content.slice(cursor, tupleStart);
    const tupleCall = scanBalanced(content, tupleStart + 'z.tuple'.length);
    const tupleArgument = tupleCall?.body.trim();
    const tupleArray = tupleArgument?.startsWith('[') ? scanBalanced(tupleArgument, 0, '[', ']') : undefined;
    const members =
      tupleArray && !tupleArgument!.slice(tupleArray.end).trim() && tupleArray.body.trim()
        ? splitTopLevelList(tupleArray.body)
        : undefined;
    const restStart = tupleCall?.end;
    const restCall =
      restStart !== undefined && content.startsWith('.rest(', restStart)
        ? scanBalanced(content, restStart + '.rest'.length)
        : undefined;

    if (
      members?.length === 1 &&
      restCall &&
      canonicalSchemaExpression(members[0]!) === canonicalSchemaExpression(restCall.body)
    ) {
      result += `z.array(${postProcessTupleRestArrays(members[0]!)})`;
      cursor = restCall.end;
      continue;
    }

    if (!tupleCall) {
      result += marker;
      cursor = tupleStart + marker.length;
      continue;
    }
    result += `z.tuple(${postProcessTupleRestArrays(tupleCall.body)})`;
    cursor = tupleCall.end;
  }

  return result;
}

interface ArrayMaxItemsConstraint {
  schemaName: string;
  path: string[];
  maxItems: number;
}

function jsDocNumberTag(node: ts.Node, name: string): number | undefined {
  const tag = ts.getJSDocTags(node).find(candidate => candidate.tagName.text === name);
  if (!tag) return undefined;
  const value = Number(String(tag.comment ?? '').trim());
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function isTupleType(type: ts.TypeNode): boolean {
  let unwrapped = type;
  while (ts.isParenthesizedTypeNode(unwrapped)) unwrapped = unwrapped.type;
  return ts.isTupleTypeNode(unwrapped);
}

/**
 * Collect maxItems annotations which survive the JSON-Schema-to-TypeScript
 * hop as JSDoc. ts-to-zod deliberately only knows scalar/string JSDoc
 * constraints, so arrays need this small source-aware bridge.
 *
 * `path` allows nested type literals to be handled without matching an
 * unrelated same-named field elsewhere in a generated schema. An exact tuple
 * already enforces its cardinality, and must remain a tuple for compatibility.
 */
function collectArrayMaxItemsConstraints(
  source: string,
  tagName: 'maxItems' | 'minItems' = 'maxItems'
): ArrayMaxItemsConstraint[] {
  const sourceFile = ts.createSourceFile(
    'adcp-generated-types.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const constraints: ArrayMaxItemsConstraint[] = [];

  const visitType = (type: ts.TypeNode, schemaName: string, path: string[]): void => {
    if (ts.isParenthesizedTypeNode(type)) {
      visitType(type.type, schemaName, path);
      return;
    }
    if (ts.isTypeLiteralNode(type)) {
      for (const member of type.members) {
        if (!ts.isPropertySignature(member) || !member.type) continue;
        const propertyName =
          ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) || ts.isNumericLiteral(member.name)
            ? member.name.text
            : undefined;
        if (!propertyName) continue;
        collectMember(member, schemaName, [...path, propertyName]);
      }
      return;
    }
    if (ts.isArrayTypeNode(type)) {
      visitType(type.elementType, schemaName, path);
      return;
    }
    if (
      ts.isTypeReferenceNode(type) &&
      ts.isIdentifier(type.typeName) &&
      (type.typeName.text === 'Array' || type.typeName.text === 'ReadonlyArray') &&
      type.typeArguments?.[0]
    ) {
      visitType(type.typeArguments[0], schemaName, path);
      return;
    }
    if (ts.isTupleTypeNode(type)) {
      for (const element of type.elements) {
        if (ts.isRestTypeNode(element)) visitType(element.type, schemaName, path);
        else if (ts.isNamedTupleMember(element)) visitType(element.type, schemaName, path);
        else visitType(element, schemaName, path);
      }
      return;
    }
    if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
      type.types.forEach(member => visitType(member, schemaName, path));
    }
  };

  const collectMember = (member: ts.PropertySignature, schemaName: string, path: string[]): void => {
    const maxItems = jsDocNumberTag(member, tagName);
    const minItems = jsDocNumberTag(member, 'minItems');
    if (maxItems !== undefined && (tagName === 'minItems' || (minItems !== maxItems && !isTupleType(member.type!)))) {
      constraints.push({ schemaName, path, maxItems });
    }
    visitType(member.type!, schemaName, path);
  };

  for (const statement of sourceFile.statements) {
    if (ts.isInterfaceDeclaration(statement)) {
      for (const member of statement.members) {
        if (!ts.isPropertySignature(member) || !member.type) continue;
        const propertyName =
          ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) || ts.isNumericLiteral(member.name)
            ? member.name.text
            : undefined;
        if (propertyName) collectMember(member, statement.name.text, [propertyName]);
      }
      continue;
    }
    if (!ts.isTypeAliasDeclaration(statement)) continue;

    const maxItems = jsDocNumberTag(statement, tagName);
    const minItems = jsDocNumberTag(statement, 'minItems');
    if (maxItems !== undefined && (tagName === 'minItems' || (minItems !== maxItems && !isTupleType(statement.type)))) {
      constraints.push({ schemaName: statement.name.text, path: [], maxItems });
    }
    visitType(statement.type, statement.name.text, []);
  }

  const unique = new Map<string, ArrayMaxItemsConstraint>();
  for (const constraint of constraints) {
    const key = `${constraint.schemaName}:${constraint.path.join('.')}`;
    const existing = unique.get(key);
    if (existing && existing.maxItems !== constraint.maxItems) {
      throw new Error(`Conflicting @${tagName} values for ${key}: ${existing.maxItems} and ${constraint.maxItems}.`);
    }
    unique.set(key, constraint);
  }
  return [...unique.values()];
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;
}

function isZodArrayCall(node: ts.Expression): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'array' &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'z'
  );
}

function isZodTupleCall(node: ts.Expression): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'tuple' &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'z'
  );
}

/** Find a local array expression to which a cardinality check can be attached. */
function findZodArrayBase(
  node: ts.Expression,
  sourceFile: ts.SourceFile,
  allowWrappers = true,
  visited = new Set<string>()
): ts.Expression | undefined {
  if (isZodArrayCall(node)) return node;
  if (ts.isIdentifier(node)) {
    if (visited.has(node.text)) return undefined;
    const initializer = findSchemaVariable(sourceFile, node.text);
    const nextVisited = new Set(visited).add(node.text);
    // Keep bounds local to this reference. Editing the shared declaration
    // would also constrain unrelated, unbounded uses of the same array.
    if (initializer && findZodArrayBase(initializer, sourceFile, false, nextVisited)) return node;
    return undefined;
  }
  if (ts.isParenthesizedExpression(node)) {
    return findZodArrayBase(node.expression, sourceFile, allowWrappers, visited);
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    // At the use site we can insert before optional()/nullable(). A referenced
    // schema must itself remain a ZodArray, or `.min()`/`.max()` is unavailable.
    if (
      !allowWrappers &&
      !['min', 'max', 'length', 'nonempty', 'describe', 'meta'].includes(node.expression.name.text)
    ) {
      return undefined;
    }
    return findZodArrayBase(node.expression.expression, sourceFile, allowWrappers, visited);
  }
  return undefined;
}

function fixedZodTupleLength(node: ts.Expression): number | undefined {
  if (isZodTupleCall(node)) {
    const values = node.arguments[0];
    return values && ts.isArrayLiteralExpression(values) ? values.elements.length : undefined;
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    return fixedZodTupleLength(node.expression.expression);
  }
  return undefined;
}

function zodArrayMaxItems(node: ts.Expression, method: 'max' | 'min' = 'max'): number | undefined {
  let current = node;
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    if (
      current.expression.name.text === method &&
      current.arguments.length === 1 &&
      ts.isNumericLiteral(current.arguments[0])
    ) {
      return Number(current.arguments[0].text);
    }
    current = current.expression.expression;
  }
  return undefined;
}

function findSchemaVariable(sourceFile: ts.SourceFile, schemaName: string): ts.Expression | undefined {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === schemaName && declaration.initializer) {
        return declaration.initializer;
      }
    }
  }
  return undefined;
}

function isZodObjectCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'object' &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === 'z'
  );
}

function collectObjectPropertyValues(
  expression: ts.Expression,
  path: readonly string[],
  bounds?: {
    sourceFile: ts.SourceFile;
    constraint: ArrayMaxItemsConstraint;
    constraints: readonly ArrayMaxItemsConstraint[];
  },
  visited = new Set<string>()
): ts.Expression[] {
  if (path.length === 0) return [expression];
  const values: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (!bounds) return;
      const { sourceFile, constraint, constraints } = bounds;
      const key = `${node.text}:${path.join('.')}`;
      if (visited.has(key)) return;
      // A nested bound may be reached through a named object/array schema.
      // Only descend when that declaration independently owns the same bound;
      // otherwise editing its body would tighten unrelated uses of the alias.
      const ownsBound = constraints.some(
        candidate =>
          `${candidate.schemaName}Schema` === node.text &&
          candidate.path.join('.') === path.join('.') &&
          candidate.maxItems === constraint.maxItems
      );
      const initializer = ownsBound && findSchemaVariable(sourceFile, node.text);
      if (initializer) {
        values.push(...collectObjectPropertyValues(initializer, path, bounds, new Set(visited).add(key)));
      }
      return;
    }
    if (isZodObjectCall(node)) {
      const shape = node.arguments[0];
      if (shape && ts.isObjectLiteralExpression(shape)) {
        for (const property of shape.properties) {
          if (!ts.isPropertyAssignment(property) || propertyNameText(property.name) !== path[0]) continue;
          if (path.length === 1) values.push(property.initializer);
          else {
            values.push(...collectObjectPropertyValues(property.initializer, path.slice(1), bounds, visited));
          }
        }
      }
      // Properties inside this object are a deeper schema level. Only enter a
      // matching property above, after consuming the current path segment.
      return;
    }
    if (ts.isObjectLiteralExpression(node)) {
      // Object literals outside z.object() are configuration/data arguments,
      // not schema shapes.
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return values;
}

/**
 * Restore JSON Schema maxItems as ZodArray `.max(N)` chains after ts-to-zod
 * generation. This is intentionally source-driven rather than a list of
 * known fields so newly added schema bounds receive runtime validation.
 */
function postProcessArrayMaxItems(content: string, typeSource: string, method: 'max' | 'min' = 'max'): string {
  const tagName = method === 'max' ? 'maxItems' : 'minItems';
  const constraints = collectArrayMaxItemsConstraints(typeSource, tagName);
  if (constraints.length === 0) return content;

  const sourceFile = ts.createSourceFile(
    'adcp-generated-zod.ts',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const insertions = new Map<number, number>();
  for (const constraint of constraints) {
    const schema = findSchemaVariable(sourceFile, `${constraint.schemaName}Schema`);
    if (!schema) continue; // ts-to-zod may intentionally omit unsupported declarations.
    const values = collectObjectPropertyValues(schema, constraint.path, { sourceFile, constraint, constraints });
    let foundArray = false;
    let fixedTupleSatisfiesBound = false;
    for (const value of values) {
      const array = findZodArrayBase(value, sourceFile);
      if (!array) {
        const tupleLength = fixedZodTupleLength(value);
        if (
          tupleLength !== undefined &&
          (method === 'max' ? tupleLength <= constraint.maxItems : tupleLength >= constraint.maxItems)
        )
          fixedTupleSatisfiesBound = true;
        continue;
      }
      foundArray = true;
      const existingMax = zodArrayMaxItems(value, method);
      if (existingMax !== undefined) {
        if (existingMax !== constraint.maxItems) {
          throw new Error(
            `Conflicting generated Zod ${tagName} values at ${constraint.schemaName}.${constraint.path.join('.')}: ` +
              `${existingMax} and ${constraint.maxItems}.`
          );
        }
        continue;
      }
      const existing = insertions.get(array.end);
      if (existing !== undefined && existing !== constraint.maxItems) {
        throw new Error(
          `Conflicting generated Zod ${tagName} values at ${constraint.schemaName}.${constraint.path.join('.')}.`
        );
      }
      insertions.set(array.end, constraint.maxItems);
    }
    if (!foundArray && !fixedTupleSatisfiesBound) {
      throw new Error(
        `Unable to restore @${tagName} for ${constraint.schemaName}.${constraint.path.join('.')}: ` +
          'the generated schema did not contain a ZodArray.'
      );
    }
  }

  return [...insertions.entries()]
    .sort(([left], [right]) => right - left)
    .reduce(
      (result, [position, maxItems]) => result.slice(0, position) + `.${method}(${maxItems})` + result.slice(position),
      content
    );
}

/**
 * ts-to-zod narrows `unknown` properties nested in an open object to another
 * open object. Transformer parameter defaults and enumerable option values
 * are explicitly arbitrary JSON, including scalars and null, so restore the
 * TypeScript contract on this one schema.
 */
export function postProcessTransformerParamJsonValues(content: string): string {
  const start = content.indexOf('export const TransformerParamSchema =');
  if (start < 0) return content;
  const end = content.indexOf('\nexport const ', start + 1);
  const blockEnd = end < 0 ? content.length : end;
  const block = content
    .slice(start, blockEnd)
    .replace(/value:\s*(?:z\.object\(\{\}\)\.passthrough\(\)|JsonValueSchema)/, 'value: z.json()')
    .replace(
      /default:\s*(?:z\.object\(\{\}\)\.passthrough\(\)|JsonValueSchema)\.optional\(\),/,
      'default: z.json().optional(),'
    );
  return content.slice(0, start) + block + content.slice(blockEnd);
}

/**
 * Post-process generated Zod schemas to remove z.undefined() from unions.
 *
 * ts-to-zod generates z.undefined() in unions for TypeScript types like
 * `Record<string, boolean | undefined>` → `z.union([z.boolean(), z.undefined()])`.
 * z.undefined() has no JSON Schema representation, so toJSONSchema() throws.
 *
 * For two-member unions like `z.union([X, z.undefined()])`, unwrap to just `X`.
 * For multi-member unions, remove the z.undefined() member.
 *
 * This is safe because:
 * - In record values: absent keys already return undefined
 * - In .nullish() fields: undefined is already accepted
 * - z.unknown() already accepts undefined at runtime
 *
 * Uses balanced-bracket scanning to handle nested schemas like
 * z.union([z.object({...}).passthrough(), z.undefined()]).
 */
function postProcessUndefinedUnions(content: string): string {
  const MARKER = 'z.union([';
  let result = '';
  let i = 0;

  while (i < content.length) {
    if (content.startsWith(MARKER, i)) {
      // Scan forward to find the matching ])
      const start = i;
      i += MARKER.length;
      let depth = 1; // tracking [ ] balance
      let body = '';
      while (i < content.length && depth > 0) {
        const ch = content[i]!;
        if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) {
            // Check for closing ]) — the ] we just found plus )
            if (content[i + 1] === ')') {
              // body contains the union members
              // Recursively process the body so nested unions get cleaned first
              const processedBody = postProcessUndefinedUnions(body);
              // ts-to-zod always places z.undefined() as the last union member.
              // If that ever changes, this endsWith check will need to scan all members.
              if (processedBody.endsWith(', z.undefined()')) {
                const inner = processedBody.slice(0, -', z.undefined()'.length);
                // Check if there's only one remaining member (no top-level comma)
                // by scanning for commas at depth 0
                let commaCount = 0;
                let d = 0;
                for (const c of inner) {
                  if (c === '(' || c === '[' || c === '{') d++;
                  else if (c === ')' || c === ']' || c === '}') d--;
                  else if (c === ',' && d === 0) commaCount++;
                }
                if (commaCount === 0) {
                  // Two-member union: unwrap to just the first member
                  result += inner;
                } else {
                  // Multi-member union: keep union without z.undefined()
                  result += MARKER + inner + '])';
                }
                i += 2; // skip ])
                break;
              }
            }
            // Not our pattern — emit with recursively processed body
            result += MARKER + postProcessUndefinedUnions(body) + ']';
            i++; // skip ]
            break;
          }
        }
        body += ch;
        i++;
      }
    } else {
      result += content[i];
      i++;
    }
  }

  return result;
}

/**
 * ts-to-zod maps TypeScript index signatures with maxProperties JSDoc to
 * `z.record(...).max(n)`, but Zod v4 records do not expose string/array-style
 * `.max()`. Keep the record validator and drop the property-count constraint;
 * JSON-schema validation remains the source of truth for those rare caps.
 */
function postProcessRecordSizeConstraints(content: string): string {
  const MARKER = 'z.record(';
  let result = '';
  let i = 0;

  while (i < content.length) {
    if (!content.startsWith(MARKER, i)) {
      result += content[i];
      i++;
      continue;
    }

    const recordStart = i;
    i += MARKER.length;
    let depth = 1;
    while (i < content.length && depth > 0) {
      if (content[i] === '"' || content[i] === "'") {
        const quote = content[i];
        i++;
        while (i < content.length && content[i] !== quote) {
          if (content[i] === '\\') i++;
          i++;
        }
      } else if (content[i] === '(') {
        depth++;
      } else if (content[i] === ')') {
        depth--;
      }
      i++;
    }

    result += content.slice(recordStart, i);
    const sizeMatch = content.slice(i).match(/^\.(?:min|max|length)\(\d+\)/);
    if (sizeMatch) i += sizeMatch[0].length;
  }

  return result;
}

/**
 * JSON Schema string keywords are ignored for non-string union arms. ts-to-zod
 * instead appends `.min()` to the entire Zod union, which is not a valid Zod
 * API and crashes module evaluation. Move the constraint onto the string arm.
 */
function postProcessUnionStringLengthConstraints(content: string): string {
  return content.replace(
    /z\.union\(\[z\.object\(\{\}\)\.passthrough\(\), z\.string\(\)\]\)\.min\(1\)/g,
    'z.union([z.object({}).passthrough(), z.string().min(1)])'
  );
}

/**
 * JSDoc stating that the webhook result union is structural.
 *
 * `core/async-response-data.json` is untagged, and the source says a
 * terminal result MUST also be validated against its task's own schema. A
 * Zod union keeps the first arm that parses, so the parsed `result` does not
 * identify the task that sent it (adcp-client#3846). The schemas stay a 1:1
 * projection of the source; the docs point to the dispatching helper.
 */
function postProcessWebhookResultUnionDocs(content: string): string {
  const docs: ReadonlyArray<readonly [string, string]> = [
    [
      'AdCPAsyncResponseDataSchema',
      "/**\n * Structural union of every async task result. It keeps the first arm that parses, so it cannot tell\n * which task sent a result. Validate webhooks with `parseMCPWebhookPayload` from `@adcp/sdk/webhooks`,\n * which checks a terminal result against the schema of the envelope's `task_type`.\n */\n",
    ],
    [
      'MCPWebhookPayloadSchema',
      '/**\n * MCP webhook envelope. `result` is the structural {@link AdCPAsyncResponseDataSchema} union: a parsed\n * result is not dispatched by `task_type` and must not be used to tell the task apart. Validate webhooks\n * with `parseMCPWebhookPayload` from `@adcp/sdk/webhooks` instead.\n */\n',
    ],
  ];
  return docs.reduce((result, [schemaName, doc]) => {
    const declaration = `export const ${schemaName} = `;
    const start = result.indexOf(declaration);
    if (start < 0) throw new Error(`postProcessWebhookResultUnionDocs: unable to locate ${schemaName}.`);
    return result.slice(0, start) + doc + result.slice(start);
  }, content);
}

/** TypeScript's string[] preserves the element type but loses its wire length bounds. */
function postProcessRejectedProductSuggestions(content: string): string {
  for (const [name, file] of [
    ['GetProductsRejectedSchema', 'get-products-rejected.json'],
    ['GetProductsResponseSchema', 'get-products-response.json'],
  ]) {
    const source = JSON.parse(readFileSync(path.join(__dirname, '../schemas/cache/latest/media-buy', file), 'utf8'));
    const { minLength, maxLength } = source.properties.suggestions.items;
    if (
      !Number.isSafeInteger(minLength) ||
      !Number.isSafeInteger(maxLength) ||
      minLength < 0 ||
      maxLength < minLength
    ) {
      throw new Error(`Expected bounded suggestion strings in ${file}`);
    }
    // JSON Schema counts Unicode code points. JS string.length counts UTF-16 code units.
    const item = `z.string().regex(/^[\\s\\S]{${minLength},${maxLength}}$/u).meta({ minLength: ${minLength}, maxLength: ${maxLength} })`;
    const field = new RegExp(
      String.raw`(export const ${name}\b(?:(?!\n\nexport const)[\s\S])*?suggestions: (?:nonemptyArray|z\.array)\()z\.string\(\)`
    );
    if (!field.test(content)) throw new Error(`Missing ${name} suggestion items`);
    content = content.replace(field, (_, prefix: string) => prefix + item);
  }
  return content;
}

/** Restore ForecastRange's JSON-Schema-only mid-or-low/high requirement. */
function postProcessForecastRangeConstraint(content: string): string {
  const start = content.indexOf('export const ForecastRangeSchema = ');
  if (start === -1) throw new Error('Unable to locate ForecastRangeSchema');
  const end = content.indexOf('\n\nexport const ', start);
  if (end === -1) throw new Error('Unable to locate ForecastRangeSchema boundary');
  const block = content.slice(start, end);
  const constrained = block.replace(
    /;\s*$/,
    `.superRefine((value, ctx) => {
    const hasMid = value.mid !== undefined;
    const hasRange = value.low !== undefined && value.high !== undefined;
    if (!hasMid && !hasRange) {
        ctx.addIssue({ code: "custom", path: [], message: "forecast range requires mid or both low and high" });
    }
});`
  );
  const withForecastRange = content.slice(0, start) + constrained + content.slice(end);
  const rateTarget = findSchemaExportExpressions(withForecastRange).find(
    entry => entry.name === 'ForecastRateRangeSchema'
  );
  if (!rateTarget) throw new Error('Unable to locate ForecastRateRangeSchema');
  // ts-to-zod resolves the rate scalar alias as an object, so the generated
  // target rejects every numeric rate. ForecastRateRange intentionally shares
  // ForecastRange's low/mid/high structure and adds the published upper bound.
  const rateConstraint = `ForecastRangeSchema.superRefine((value, ctx) => {
    // forecast rate JSON Schema parity
    for (const field of ["low", "mid", "high"] as const) {
        if (value[field] !== undefined && value[field] > 1) {
            ctx.addIssue({ code: "custom", path: [field], message: "forecast rate values must not exceed 1" });
        }
    }
})`;
  return (
    withForecastRange.slice(0, rateTarget.expressionStart) +
    rateConstraint +
    withForecastRange.slice(rateTarget.expressionEnd)
  );
}

/** Restore the price-adjustment XOR and signed 1..20 array bounds. */
function postProcessPriceBreakdownConstraints(content: string): string {
  const adjustmentStart = content.indexOf('export const PriceAdjustmentSchema = ');
  const adjustmentEnd = content.indexOf('\n\nexport const ', adjustmentStart + 1);
  if (adjustmentStart === -1 || adjustmentEnd === -1) {
    throw new Error('Unable to locate PriceAdjustmentSchema boundary');
  }
  const adjustment = content.slice(adjustmentStart, adjustmentEnd).replace(
    /;\s*$/,
    `.superRefine((value, ctx) => {
    if ((value.rate !== undefined) === (value.amount !== undefined)) {
        ctx.addIssue({ code: "custom", path: [], message: "price adjustment requires exactly one of rate or amount" });
    }
});`
  );
  content = content.slice(0, adjustmentStart) + adjustment + content.slice(adjustmentEnd);

  const breakdownStart = content.indexOf('export const PriceBreakdownSchema = ');
  const breakdownEnd = content.indexOf('\n\nexport const ', breakdownStart + 1);
  if (breakdownStart === -1 || breakdownEnd === -1) {
    throw new Error('Unable to locate PriceBreakdownSchema boundary');
  }
  const breakdown = content
    .slice(breakdownStart, breakdownEnd)
    .replace(
      'adjustments: z.array(PriceAdjustmentSchema)',
      'adjustments: z.array(PriceAdjustmentSchema).min(1).max(20)'
    );
  if (!breakdown.includes('adjustments: z.array(PriceAdjustmentSchema).min(1).max(20)')) {
    throw new Error('Unable to preserve PriceBreakdownSchema adjustment bounds');
  }
  return content.slice(0, breakdownStart) + breakdown + content.slice(breakdownEnd);
}

/** Restore beta.4 constraints that TypeScript cannot fully encode for Zod generation. */
function postProcessBeta4OfferAndOutcomeConstraints(content: string): string {
  const replaceBlock = (schemaName: string, transform: (block: string) => string): void => {
    const start = content.indexOf(`export const ${schemaName}Schema = `);
    const end = content.indexOf('\n\nexport const ', start + 1);
    if (start < 0 || end < 0) throw new Error(`Unable to locate ${schemaName}Schema boundary`);
    const block = content.slice(start, end);
    const corrected = transform(block);
    if (corrected === block) throw new Error(`Unable to restore ${schemaName}Schema constraints`);
    content = content.slice(0, start) + corrected + content.slice(end);
  };

  replaceBlock('TimeForecastDimension', block =>
    block
      .replace('start_time: z.string(),', 'start_time: z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time"),')
      .replace('end_time: z.string()', 'end_time: z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time")')
  );

  replaceBlock('ProductOfferFilters', block => {
    const corrected = block
      .replace('start_date: z.string().optional(),', 'start_date: z.iso.date().optional(),')
      .replace('end_date: z.string().optional(),', 'end_date: z.iso.date().optional(),')
      .replace(
        'start_time: z.string(),\n        end_time: z.string()',
        'start_time: z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time"),\n        end_time: z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time")'
      );
    return corrected.replace(
      /;\s*$/,
      `.superRefine((value, ctx) => {
    if (value.availability_horizon !== undefined && (value.start_date !== undefined || value.end_date !== undefined)) {
        ctx.addIssue({ code: "custom", path: ["availability_horizon"], message: "availability_horizon is mutually exclusive with start_date and end_date" });
    }
});`
    );
  });

  replaceBlock('OutcomeTarget', block => {
    const corrected = block
      .replace('custom_event_name: z.string().optional()', 'custom_event_name: z.string().min(1).optional()')
      .replace('volume: z.number()', 'volume: z.number().gt(0)');
    return corrected.replace(
      /;\s*$/,
      `.superRefine((value, ctx) => {
    if (value.goal.kind === "event" && value.goal.event_type === "custom" && !value.goal.custom_event_name) {
        ctx.addIssue({ code: "custom", path: ["goal", "custom_event_name"], message: "custom_event_name is required for a custom event" });
    }
});`
    );
  });

  return content;
}

/** Restore preview mode and batch routing constraints that TypeScript cannot encode. */
function postProcessPreviewCreativeRequestConstraints(content: string): string {
  const schemaStart = content.indexOf('export const PreviewCreativeRequestSchema');
  if (schemaStart < 0) throw new Error('Could not locate PreviewCreativeRequestSchema.');
  const nextSchema = content.indexOf('\n\nexport const ', schemaStart + 1);
  const schemaEnd = nextSchema < 0 ? content.length : nextSchema;
  const block = content.slice(schemaStart, schemaEnd);
  const suffix = '}).passthrough());';
  if (!block.endsWith(suffix)) throw new Error('PreviewCreativeRequestSchema has an unexpected generated suffix.');
  const refined = `${block.slice(0, -suffix.length)}}).passthrough()).superRefine((value, ctx) => {
    const defined = (field: string): boolean => value[field as keyof typeof value] !== undefined;
    const rejectPair = (left: string, right: string): void => {
        if (defined(left) && defined(right)) {
            ctx.addIssue({ code: "custom", path: [right], message: "the paired fields are mutually exclusive" });
        }
    };
    rejectPair("target_capability_id", "format_id");
    rejectPair("creative_manifest", "creative_id");
    if (value.requests !== undefined) {
        if (value.requests.length < 1 || value.requests.length > 50) {
            ctx.addIssue({ code: "custom", path: ["requests"], message: "preview requests must contain 1 to 50 items" });
        }
        const canonicalRouting = defined("target_capability_id") || value.requests.some(item => item.target_capability_id !== undefined);
        const legacyRouting = defined("format_id") || value.requests.some(item => item.format_id !== undefined);
        if (canonicalRouting && legacyRouting) {
            ctx.addIssue({ code: "custom", path: ["requests"], message: "preview requests cannot mix canonical and legacy routing selectors" });
        }
        for (const [index, item] of value.requests.entries()) {
            const hasManifest = item.creative_manifest !== undefined;
            const hasCreativeId = item.creative_id !== undefined;
            if (hasManifest === hasCreativeId) {
                ctx.addIssue({ code: "custom", path: ["requests", index, "creative_manifest"], message: "each preview request requires exactly one of creative_manifest or creative_id" });
            }
        }
    }
    if (value.request_type === "single") {
        const hasManifest = defined("creative_manifest");
        const hasCreativeId = defined("creative_id");
        if (hasManifest === hasCreativeId) {
            ctx.addIssue({ code: "custom", path: ["creative_manifest"], message: "single preview requires exactly one of creative_manifest or creative_id" });
        }
    } else if (value.request_type === "batch") {
        if (value.requests === undefined) {
            ctx.addIssue({ code: "custom", path: ["requests"], message: "batch preview requires 1 to 50 requests" });
        }
    } else if (value.request_type === "variant" && !defined("variant_id")) {
        ctx.addIssue({ code: "custom", path: ["variant_id"], message: "variant_id is required for variant preview" });
    }
});`;
  return content.slice(0, schemaStart) + refined + content.slice(schemaEnd);
}

/**
 * Post-process generated Zod schemas to strip .and(z.record(...)) intersections
 * and equivalent record-only union intersections from object schemas that
 * already have .passthrough().
 *
 * ts-to-zod generates these for TypeScript types with index signatures like
 * `{ field: string } & { [k: string]: unknown }`. Since .passthrough() already
 * preserves unknown keys, the .and(z.record(...)) is redundant and creates
 * ZodIntersection types that lose .shape access (needed by MCP SDK for tool registration).
 *
 * Also handles z.record(...).and(z.object({...})) patterns (record-first intersections)
 * by extracting just the z.object() portion, plus inline or named
 * z.union([RecordUnknownA, RecordUnknownB]).and(z.object({...})) patterns where
 * every union member is only a Record<string, unknown> container.
 */
function postProcessRecordIntersections(content: string): string {
  let result = content;

  // Pass 1: Strip `.and(z.record(z.string(), z.unknown()))` — redundant with .passthrough()
  result = result.replace(/\.and\(z\.record\(z\.string\(\), z\.unknown\(\)\)\)/g, '');

  // Pass 2: Replace `z.record(...).and(CONTENT)` with CONTENT (only for redundant records)
  result = unwrapRecordIntersections(result);

  // Pass 3: Replace `z.union([RecordUnknown...]).and(CONTENT)` with CONTENT.
  result = unwrapRecordUnionIntersections(result);

  // Pass 4: Replace `NamedRecordUnion.and(CONTENT)` with CONTENT.
  result = unwrapNamedRecordUnionIntersections(result);

  // Pass 5: Strip `.and(z.union([...]))` where content contains z.never()
  result = stripNeverUnionIntersections(result);

  return result;
}

/**
 * Collapse impossible empty-object/primitive intersections emitted for
 * string schemas whose JSON Schema `anyOf` branches contain only lexical
 * validators. Ajv retains the original format/pattern validation; the Zod
 * projection must preserve the primitive runtime shape.
 */
function postProcessPrimitiveIntersections(content: string): string {
  let result = content;
  for (;;) {
    const source = ts.createSourceFile('adcp-generated-zod.ts', result, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const declarations = new Map<string, ts.Expression>();
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) {
          declarations.set(declaration.name.text, declaration.initializer);
        }
      }
    }
    const isZodCall = (node: ts.Expression, method: string): node is ts.CallExpression =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'z' &&
      node.expression.name.text === method;
    const isMarker = (node: ts.Expression): boolean => {
      if (ts.isParenthesizedExpression(node)) return isMarker(node.expression);
      if (isZodCall(node, 'object')) {
        const shape = node.arguments[0];
        return !!shape && ts.isObjectLiteralExpression(shape) && shape.properties.length === 0;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'passthrough' &&
        node.arguments.length === 0
      ) {
        return isMarker(node.expression.expression);
      }
      if (isZodCall(node, 'union')) {
        const arms = node.arguments[0];
        return !!arms && ts.isArrayLiteralExpression(arms) && arms.elements.length > 0 && arms.elements.every(isMarker);
      }
      return false;
    };
    const isPrimitive = (node: ts.Expression, seen = new Set<string>()): boolean => {
      if (ts.isParenthesizedExpression(node)) return isPrimitive(node.expression, seen);
      if (ts.isIdentifier(node)) {
        if (seen.has(node.text)) return false;
        const initializer = declarations.get(node.text);
        return !!initializer && isPrimitive(initializer, new Set([...seen, node.text]));
      }
      if (
        ['string', 'number', 'boolean', 'bigint', 'null', 'literal', 'enum'].some(method => isZodCall(node, method))
      ) {
        // Literal arrays and objects are not primitive values.
        return (
          !isZodCall(node, 'literal') ||
          node.arguments.every(
            argument =>
              ts.isStringLiteral(argument) ||
              ts.isNumericLiteral(argument) ||
              argument.kind === ts.SyntaxKind.TrueKeyword ||
              argument.kind === ts.SyntaxKind.FalseKeyword ||
              argument.kind === ts.SyntaxKind.NullKeyword
          )
        );
      }
      if (isZodCall(node, 'union')) {
        const arms = node.arguments[0];
        return (
          !!arms &&
          ts.isArrayLiteralExpression(arms) &&
          arms.elements.length > 0 &&
          arms.elements.every(arm => isPrimitive(arm, seen))
        );
      }
      return false;
    };
    const edits: Array<{ start: number; end: number; text: string }> = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'and' &&
        node.arguments.length === 1
      ) {
        const left = node.expression.expression;
        const right = node.arguments[0];
        const primitive =
          isMarker(left) && isPrimitive(right) ? right : isPrimitive(left) && isMarker(right) ? left : undefined;
        if (primitive) {
          edits.push({ start: node.getStart(source), end: node.end, text: primitive.getText(source) });
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (edits.length === 0) return result;
    result = edits
      .reverse()
      .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), result);
  }
}

/**
 * `not.const` and `not.enum` become empty object marker arms in the TypeScript
 * projection. Removing those impossible primitive intersections must retain
 * the canonical exclusions. Narrow the finite vocabulary from its source
 * enum, keeping validators portable to Zod's JSON Schema exporter.
 */
function postProcessPrimitiveEnumExclusions(
  content: string,
  cacheRoot = path.join(__dirname, '../schemas/cache/latest')
): string {
  const readSource = (file: string): any => JSON.parse(readFileSync(path.join(cacheRoot, file), 'utf8'));
  const excludedValues = (schema: any): string[] => {
    if (isDeepStrictEqual(schema, { const: schema?.const }) && typeof schema.const === 'string') {
      return [schema.const];
    }
    if (
      isDeepStrictEqual(schema, { enum: schema?.enum }) &&
      Array.isArray(schema.enum) &&
      schema.enum.every((value: unknown) => typeof value === 'string')
    ) {
      return schema.enum;
    }
    throw new Error('Unsupported canonical primitive enum exclusion.');
  };
  const domain = (schema: any, enumFile: string, additionalExclusions: string[] = []): string[] => {
    const arms = schema?.allOf;
    if (
      !Array.isArray(arms) ||
      arms.length !== 2 ||
      typeof arms[0]?.$ref !== 'string' ||
      !arms[0].$ref.endsWith(`/${enumFile}`) ||
      !isDeepStrictEqual(arms[0], { $ref: arms[0].$ref }) ||
      !isDeepStrictEqual(arms[1], { not: arms[1]?.not })
    ) {
      throw new Error(`Unsupported canonical primitive enum intersection for ${enumFile}.`);
    }
    const enumeration = readSource(enumFile);
    if (
      enumeration.type !== 'string' ||
      !Array.isArray(enumeration.enum) ||
      !enumeration.enum.every((value: unknown) => typeof value === 'string')
    ) {
      throw new Error(`Expected a canonical string enum in ${enumFile}.`);
    }
    const excluded = new Set([...excludedValues(arms[1].not), ...additionalExclusions]);
    const allowed = enumeration.enum.filter((value: string) => !excluded.has(value));
    if (allowed.length === 0 || allowed.length === enumeration.enum.length) {
      throw new Error(`Canonical exclusions did not narrow ${enumFile} to a non-empty vocabulary.`);
    }
    return allowed;
  };
  const macro = readSource('core/macro-resolution-capability.json');
  const vast = readSource('core/assets/vast-tracker-asset.json');
  const daast = readSource('core/assets/daast-tracker-asset.json');
  const notification = readSource('core/agent-notification-config.json');
  const notificationState = readSource('core/agent-notification-config-state.json');
  const packageMetric = readSource('core/package-delivery-metric-value.json');
  const aggregate = readSource('core/delivery-metric-aggregate.json');
  const packageExclusion = packageMetric.allOf?.[1]?.not;
  if (
    !isDeepStrictEqual(packageExclusion, {
      properties: { metric_id: packageExclusion?.properties?.metric_id },
      required: ['metric_id'],
    }) ||
    !packageMetric.allOf?.[0]?.$ref?.endsWith('/core/delivery-metric-aggregate.json#/oneOf/0')
  ) {
    throw new Error('Unsupported package delivery metric exclusion.');
  }
  const targets = [
    {
      name: 'MacroProcessingCapabilitySchema',
      field: 'supported_contexts',
      reference: 'MacroValueContextSchema',
      values: domain(macro.properties.supported_contexts.items, 'enums/macro-value-context.json'),
    },
    {
      name: 'VASTTrackerAssetSchema',
      field: 'vast_event',
      reference: 'VASTTrackingEventSchema',
      values: domain(vast.properties.vast_event, 'enums/vast-tracking-event.json'),
    },
    {
      name: 'DAASTTrackerAssetSchema',
      field: 'daast_event',
      reference: 'DAASTTrackingEventSchema',
      values: domain(daast.properties.daast_event, 'enums/daast-tracking-event.json'),
    },
    {
      name: 'PackageDeliveryMetricValueSchema',
      field: 'metric_id',
      reference: 'AvailableMetricSchema',
      values: domain(
        aggregate.oneOf[0].properties.metric_id,
        'enums/available-metric.json',
        excludedValues(packageExclusion.properties.metric_id)
      ),
    },
    {
      name: 'AgentNotificationConfigSchema',
      field: 'event_types',
      reference: 'NotificationTypeSchema',
      values: domain(notification.properties.event_types.items, 'enums/notification-type.json'),
    },
    {
      name: 'AgentNotificationConfigStateSchema',
      field: 'event_types',
      reference: 'NotificationTypeSchema',
      values: domain(notificationState.properties.event_types.items, 'enums/notification-type.json'),
    },
  ];
  const source = ts.createSourceFile('adcp-generated-zod.ts', content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const target of targets) {
    const schema = findSchemaVariable(source, target.name);
    if (!schema) throw new Error(`Missing ${target.name} while restoring canonical primitive exclusions.`);
    const fields = collectObjectPropertyValues(schema, [target.field]);
    if (fields.length === 0) throw new Error(`Missing ${target.name}.${target.field}.`);
    const narrowed = `z.enum(${JSON.stringify(target.values)})`;
    for (const field of fields) {
      let found = false;
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === target.reference) {
          edits.push({ start: node.getStart(source), end: node.end, text: narrowed });
          found = true;
          return;
        }
        if (node.getText(source) === narrowed) {
          found = true;
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(field);
      if (!found) throw new Error(`Unsupported ${target.name}.${target.field} primitive projection.`);
    }
  }
  return edits
    .sort((a, b) => b.start - a.start)
    .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), content);
}

/**
 * Collapse the canonical-format size-mode marker intersection. The marker
 * models cross-field JSON Schema rules that are enforced by the canonical Ajv
 * schema; retaining it here turns an otherwise ergonomic public object schema
 * into a ZodIntersection without `.shape`/`.extend`/`.pick` support.
 *
 * Keep the base schema by merging the concrete format object into it. This
 * preserves `.shape`, `.extend()`, `.pick()`, and `.omit()` for SDK consumers.
 */
function postProcessCanonicalFormatMarkerIntersections(content: string): string {
  return content
    .replace(
      /CanonicalFormatBaseSchema\.and\(SizeModeMutexSchema\)\.and\(z\.object\(/g,
      'CanonicalFormatBaseSchema.merge(z.object('
    )
    .replace(/SizeModeMutexSchema\.and\(z\.object\(/g, 'z.object({}).passthrough().merge(z.object(');
}

/**
 * Guard against lossy per-format `slots` projections.
 *
 * Canonical formats are compiled from their normalized standalone schemas, so
 * slots must reach ts-to-zod as arrays. Fail generation if bundled-schema
 * ordering ever regresses one of them to Record<string, unknown> again.
 */
function postProcessCanonicalFormatSlots(content: string): string {
  const schemaNames = [
    'CanonicalFormatDisplayTagSchema',
    'CanonicalFormatImageCarouselSchema',
    'CanonicalFormatHostedVideoSchema',
    'CanonicalFormatVASTVideoSchema',
    'CanonicalFormatHostedAudioSchema',
    'CanonicalFormatDAASTAudioSchema',
    'CanonicalFormatSponsoredPlacementRetailMediaCatalogDrivenSchema',
    'CanonicalFormatNativeInFeedSchema',
    'CanonicalFormatResponsiveCreativeSchema',
    'CanonicalFormatAgentPlacementAISurfaceSponsoredPlacementSchema',
    'CanonicalFormatHTML5BannerSchema',
  ] as const;

  let result = content;
  for (const schemaName of schemaNames) {
    const start = result.indexOf(`export const ${schemaName} = `);
    const end = result.indexOf('\n\nexport const ', start + 1);
    if (start === -1 || end === -1) {
      throw new Error(`postProcessCanonicalFormatSlots: unable to locate ${schemaName}.`);
    }
    const block = result.slice(start, end);
    if (/^[ \t]*slots: z\.record\(z\.string\(\), z\.unknown\(\)\)\.optional\(\),$/m.test(block)) {
      throw new Error(`postProcessCanonicalFormatSlots: ${schemaName} emitted lossy record-valued slots.`);
    }
  }
  return result;
}

/**
 * Restore CreativeBrief.compliance.required_disclosures minItems: 1.
 *
 * The TypeScript generator intentionally removes array cardinality constraints
 * because ordinary TypeScript arrays cannot represent them without tuple types.
 * That means ts-to-zod cannot recover this runtime-only constraint. Keep the
 * public TypeScript field ergonomic while restoring the authoritative JSON
 * Schema validation on the generated Zod schema.
 */
function postProcessCreativeBriefRequiredDisclosures(content: string): string {
  const schemaStart = content.indexOf('export const CreativeBriefSchema = ');
  const schemaEnd = content.indexOf('\n\nexport const ', schemaStart + 1);
  if (schemaStart === -1 || schemaEnd === -1) {
    throw new Error('postProcessCreativeBriefRequiredDisclosures: unable to locate CreativeBriefSchema.');
  }

  const block = content.slice(schemaStart, schemaEnd);
  const fieldStart = block.indexOf('required_disclosures: z.array(');
  const nextFieldStart = block.indexOf('\n        prohibited_claims:', fieldStart + 1);
  if (fieldStart === -1 || nextFieldStart === -1) {
    throw new Error(
      'postProcessCreativeBriefRequiredDisclosures: unable to locate required_disclosures field boundary.'
    );
  }

  const field = block.slice(fieldStart, nextFieldStart);
  if (/\.passthrough\(\)\)\.min\(1\)\.optional\(\),$/.test(field)) {
    return content;
  }
  const correctedField = field.replace(/(\.passthrough\(\)\))\.optional\(\),$/, '$1.min(1).optional(),');
  if (correctedField === field) {
    throw new Error('postProcessCreativeBriefRequiredDisclosures: unable to restore minItems on required_disclosures.');
  }

  const correctedBlock = block.slice(0, fieldStart) + correctedField + block.slice(nextFieldStart);
  return content.slice(0, schemaStart) + correctedBlock + content.slice(schemaEnd);
}

/** Restore native PostalArea.values minItems: 1 after tuple relaxation. */
function postProcessPostalAreaValues(content: string): string {
  const schemaStart = content.indexOf('export const PostalAreaSchema = ');
  const schemaEnd = content.indexOf('\n\nexport const ', schemaStart + 1);
  if (schemaStart === -1 || schemaEnd === -1) {
    throw new Error('postProcessPostalAreaValues: unable to locate PostalAreaSchema.');
  }

  const block = content.slice(schemaStart, schemaEnd);
  if (block.includes('native postal values must contain at least one entry')) {
    return content;
  }
  const correctedBlock = block.replace(
    /;\s*$/,
    `.superRefine((value, ctx) => {
  const postal = value as { country?: unknown; values?: unknown };
  if (typeof postal.country === "string" && (!Array.isArray(postal.values) || postal.values.length === 0)) {
    ctx.addIssue({
      code: "custom",
      path: ["values"],
      message: "native postal values must contain at least one entry",
    });
  }
});`
  );
  if (correctedBlock === block) {
    throw new Error('postProcessPostalAreaValues: unable to append native values refinement.');
  }
  return content.slice(0, schemaStart) + correctedBlock + content.slice(schemaEnd);
}

/**
 * Preserve the primitive `not: { enum: [...] }` fallback in
 * PostalCountrySystem. The TypeScript projection represents JSON Schema's
 * `not` branch as an open object, which makes the generated intersection
 * impossible: the branch asks for an object-valued `country` while the outer
 * schema requires the same field to be a string.
 */
function postProcessPostalCountrySystemSchema(content: string): string {
  const schemaStart = content.indexOf('export const PostalCountrySystemSchema = ');
  const schemaEnd = content.indexOf('\n\nexport const ', schemaStart + 1);
  if (schemaStart === -1 || schemaEnd === -1) {
    throw new Error('postProcessPostalCountrySystemSchema: unable to locate PostalCountrySystemSchema.');
  }

  const block = content.slice(schemaStart, schemaEnd);
  const fallbackCountry = 'country: z.object({}).passthrough().optional()';
  if (!block.includes(fallbackCountry)) {
    throw new Error('postProcessPostalCountrySystemSchema: unable to locate the generated fallback country arm.');
  }

  const registeredCountries = [
    ...new Set(
      [...block.matchAll(/country: ([^\n]+)\.optional\(\),\n\s+system:/g)].flatMap(match =>
        [...match[1].matchAll(/z\.literal\("([A-Z]{2})"\)/g)].map(countryMatch => countryMatch[1])
      )
    ),
  ];
  if (registeredCountries.length === 0) {
    throw new Error('postProcessPostalCountrySystemSchema: unable to derive the registered-country union.');
  }

  const countryList = JSON.stringify(registeredCountries);
  const correctedBlock = block.replace(
    fallbackCountry,
    `country: z.string().refine(country => !${countryList}.includes(country)).optional()`
  );
  if (correctedBlock === block) {
    throw new Error('postProcessPostalCountrySystemSchema: fallback replacement did not change the schema.');
  }
  return content.slice(0, schemaStart) + correctedBlock + content.slice(schemaEnd);
}

/**
 * Restore the beta.4 compatibility continuation input exactly. It is strict
 * only while media-buy/legacy-purchase-continuation-input.json is closed.
 */
function postProcessCompatibilityPurchaseCoordinatorInput(
  content: string,
  readSource: SourceSchemaReader = sourceSchemaAt
): string {
  const startMarker = 'export const CompatibilityPurchaseCoordinatorInputSchema = ';
  const start = content.indexOf(startMarker);
  if (start < 0) throw new Error('CompatibilityPurchaseCoordinatorInputSchema was not generated.');
  const end = content.indexOf('\n\nexport const ', start + 1);
  if (end < 0) throw new Error('Could not locate the end of CompatibilityPurchaseCoordinatorInputSchema.');
  const block = content.slice(start, end);
  if ((block.match(/export const /g) ?? []).length !== 1) {
    throw new Error('CompatibilityPurchaseCoordinatorInputSchema post-processing would remove other exports.');
  }
  const policy = sourceUnknownKeyPolicy(readSource('media-buy/legacy-purchase-continuation-input.json'));
  const replacement = `export const CompatibilityPurchaseCoordinatorInputSchema = z.object({
    idempotency_key: z.uuid(),
    continuation_token: z.string().min(16),
    account: AccountReferenceSchema,
    selected_product_ids: z.array(z.string().min(1)).min(1).superRefine((ids, ctx) => {
        if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "selected_product_ids must be unique" });
    }),
    accepted_losses: z.array(z.union([z.literal("feed_version_not_atomic"), z.literal("pricing_version_not_atomic"), z.literal("mutation_idempotency_not_guaranteed")])).min(2).superRefine((losses, ctx) => {
        if (new Set(losses).size !== losses.length) ctx.addIssue({ code: "custom", message: "accepted_losses must be unique" });
        for (const required of ["feed_version_not_atomic", "pricing_version_not_atomic"] as const) {
            if (!losses.includes(required)) ctx.addIssue({ code: "custom", message: \`accepted_losses must contain \${required}\` });
        }
    }),
    legacy_create_request: z.object({}).passthrough().refine(value => Object.keys(value).length > 0, "legacy_create_request must not be empty")
})${policy};`;
  return `${content.slice(0, start)}${replacement}${content.slice(end)}`;
}

/**
 * Restore beta.4 runtime-only membership constraints on projected legacy
 * continuations. AdCP 4.0 removed the continuation and its `products_available`
 * outcome, so for a source without them only the remaining outcomes are
 * constrained.
 */
function postProcessLegacyPurchaseContinuationResponse(content: string, hasContinuation = true): string {
  const source = ts.createSourceFile('adcp-generated-zod.ts', content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const fail = (reason: string): never => {
    throw new Error(`Could not locate the legacy_create purchase continuation response arm: ${reason}`);
  };
  const declaration = (name: string): ts.Expression => {
    const matches = source.statements.flatMap(statement =>
      ts.isVariableStatement(statement)
        ? statement.declarationList.declarations.filter(node => ts.isIdentifier(node.name) && node.name.text === name)
        : []
    );
    if (matches.length !== 1 || !matches[0].initializer) return fail(`missing or ambiguous ${name}`);
    return matches[0].initializer;
  };
  const root = declaration('RequestProposalsResponseSchema');
  // Follow only schema composition at the current object level. In particular,
  // never search unrelated object fields, callback bodies or metadata for a
  // matching literal. Aliases are resolved to their owning declarations.
  const objects = (node: ts.Expression, visited = new Set<string>()): ts.CallExpression[] => {
    if (ts.isParenthesizedExpression(node)) return objects(node.expression, visited);
    if (ts.isIdentifier(node)) {
      if (visited.has(node.text)) return fail(`cyclic alias ${node.text}`);
      return objects(declaration(node.text), new Set(visited).add(node.text));
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
      return fail('unsupported schema composition');
    }
    const receiver = node.expression.expression;
    const method = node.expression.name.text;
    if (ts.isIdentifier(receiver) && receiver.text === 'z') {
      if (method === 'object') return [node];
      if (method === 'union' || method === 'discriminatedUnion') {
        const arms = node.arguments[method === 'union' ? 0 : 1];
        if (!arms || !ts.isArrayLiteralExpression(arms)) return fail('unsupported union arms');
        return arms.elements.flatMap(arm => objects(arm as ts.Expression, visited));
      }
      if (method === 'intersection' && node.arguments.length === 2) {
        return node.arguments.flatMap(arm => objects(arm, visited));
      }
      if (method === 'never') return [];
      return fail(`unsupported z.${method}`);
    }
    if (['and', 'merge', 'or'].includes(method) && node.arguments.length === 1) {
      const left = objects(receiver, visited);
      const right = objects(node.arguments[0], visited);
      if (method === 'merge') {
        const leftKeys = new Set(left.flatMap(object => [...fields(object).keys()]));
        if (right.some(object => [...fields(object).keys()].some(key => leftKeys.has(key)))) {
          return fail('ambiguous overlapping merge fields');
        }
      }
      return [...left, ...right];
    }
    if (['passthrough', 'strict', 'strip', 'optional', 'nullable', 'nullish', 'describe', 'meta'].includes(method)) {
      return objects(receiver, visited);
    }
    return fail(`unsupported schema method ${method}`);
  };
  const fields = (object: ts.CallExpression): Map<string, ts.Expression> => {
    const shape = object.arguments[0];
    if (!shape || !ts.isObjectLiteralExpression(shape)) return fail('unsupported object shape');
    const result = new Map<string, ts.Expression>();
    for (const property of shape.properties) {
      if (!ts.isPropertyAssignment(property)) return fail('unsupported object property');
      const name = propertyNameText(property.name);
      if (name === undefined || result.has(name)) return fail('ambiguous object property');
      result.set(name, property.initializer);
    }
    return result;
  };
  const base = (node: ts.Expression, visited = new Set<string>()): ts.CallExpression => {
    if (ts.isParenthesizedExpression(node)) return base(node.expression, visited);
    if (ts.isIdentifier(node)) {
      if (visited.has(node.text)) return fail(`cyclic field alias ${node.text}`);
      return base(declaration(node.text), new Set(visited).add(node.text));
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression))
      return fail('malformed arm field');
    const receiver = node.expression.expression;
    if (ts.isIdentifier(receiver) && receiver.text === 'z') return node;
    if (receiver.getText(source) === 'z.iso' && node.expression.name.text === 'datetime') return node;
    if (['min', 'max', 'length', 'nonempty', 'datetime', 'describe', 'meta'].includes(node.expression.name.text)) {
      return base(receiver, visited);
    }
    return fail('optional or unsupported arm field');
  };
  const literal = (node: ts.Expression | undefined, value: string | boolean): boolean => {
    if (!node) return false;
    const call = base(node);
    if ((call.expression as ts.PropertyAccessExpression).name.text !== 'literal') return false;
    const argument = call.arguments[0];
    return typeof value === 'string'
      ? argument !== undefined && ts.isStringLiteral(argument) && argument.text === value
      : argument?.kind === (value ? ts.SyntaxKind.TrueKeyword : ts.SyntaxKind.FalseKeyword);
  };
  const finiteStrings = (node: ts.Expression): string[] => {
    const call = base(node);
    const method = (call.expression as ts.PropertyAccessExpression).name.text;
    const argument = call.arguments[0];
    if (method === 'literal' && argument && ts.isStringLiteral(argument)) return [argument.text];
    if ((method === 'enum' || method === 'union') && argument && ts.isArrayLiteralExpression(argument)) {
      return argument.elements.flatMap(element => {
        if (method === 'union') return finiteStrings(element as ts.Expression);
        return ts.isStringLiteral(element) ? [element.text] : fail('malformed enum member');
      });
    }
    return fail('unbounded continuation enum');
  };
  const expectDomain = (node: ts.Expression, expected: readonly string[]): void => {
    const values = finiteStrings(node);
    if (
      values.length !== expected.length ||
      new Set(values).size !== expected.length ||
      values.some(value => !expected.includes(value))
    )
      fail('continuation enum domain changed');
  };
  const targets = new Set<ts.Expression>();
  for (const object of objects(root)) {
    const continuation = fields(object).get('purchase_continuation');
    if (!continuation) continue;
    const arms = objects(continuation).filter(arm => literal(fields(arm).get('kind'), 'legacy_create'));
    if (arms.length > 1) return fail('ambiguous legacy_create arms');
    for (const arm of arms) {
      const properties = fields(arm);
      for (const name of [
        'continuation_token',
        'continuation_expires_at',
        'source_adcp_version',
        'product_ids',
        'losses',
      ]) {
        if (!properties.has(name)) return fail(`missing ${name}`);
      }
      if (!literal(properties.get('requires_explicit_acceptance'), true)) return fail('missing explicit acceptance');
      for (const name of ['continuation_token', 'continuation_expires_at']) {
        const scalar = base(properties.get(name)!);
        const method = (scalar.expression as ts.PropertyAccessExpression).name.text;
        if (method !== 'string' && !(name === 'continuation_expires_at' && method === 'datetime')) {
          return fail(`malformed ${name}`);
        }
      }
      expectDomain(properties.get('source_adcp_version')!, ['2.5', '3.0', '3.1']);
      for (const name of ['product_ids', 'losses']) {
        const array = base(properties.get(name)!);
        if (!isZodArrayCall(array) || !array.arguments[0]) return fail(`malformed ${name}`);
        if (
          name === 'product_ids' &&
          (base(array.arguments[0]).expression as ts.PropertyAccessExpression).name.text !== 'string'
        ) {
          return fail('malformed product ID');
        }
        if (name === 'losses')
          expectDomain(array.arguments[0], [
            'feed_version_not_atomic',
            'pricing_version_not_atomic',
            'mutation_idempotency_not_guaranteed',
          ]);
      }
      // Refine after the complete use-site composition. Refining a shared
      // object first would make a subsequent Zod .merge() throw at import.
      targets.add(continuation);
    }
  }
  if (targets.size === 0 && hasContinuation) return fail('missing source-owned continuation');
  if (targets.size > 0 && !hasContinuation) return fail('unexpected continuation');
  const refineArm = (arm: string) => `${arm}.superRefine((value, ctx) => {
            if (value?.kind !== "legacy_create") return;
            if (value.product_ids.length === 0) {
                ctx.addIssue({ code: "custom", path: ["product_ids"], message: "product_ids must contain at least one entry" });
            }
            if (value.product_ids.some(productId => productId.length === 0)) {
                ctx.addIssue({ code: "custom", path: ["product_ids"], message: "product_ids must not contain empty IDs" });
            }
            if (new Set(value.product_ids).size !== value.product_ids.length) {
                ctx.addIssue({ code: "custom", path: ["product_ids"], message: "product_ids must be unique" });
            }
            if (value.losses.length < 2) {
                ctx.addIssue({ code: "custom", path: ["losses"], message: "losses must contain at least two entries" });
            }
            if (new Set(value.losses).size !== value.losses.length) {
                ctx.addIssue({ code: "custom", path: ["losses"], message: "losses must be unique" });
            }
            for (const required of ["feed_version_not_atomic", "pricing_version_not_atomic"] as const) {
                if (!value.losses.includes(required)) {
                    ctx.addIssue({ code: "custom", path: ["losses"], message: \`losses must contain \${required}\` });
                }
            }
            if (value.source_adcp_version === "2.5" && !value.losses.includes("mutation_idempotency_not_guaranteed")) {
                ctx.addIssue({ code: "custom", path: ["losses"], message: "AdCP 2.5 losses must contain mutation_idempotency_not_guaranteed" });
            }
        })`;
  // Attach the source-schema invariants to whichever top-level expression
  // ts-to-zod emits. The old lossy type produced union(...).and(object(...));
  // while the materialized discriminated type correctly produces union(...);
  // coupling this postprocessor to either suffix makes type generation fragile.
  const continuationField = hasContinuation ? ' "purchase_continuation",' : '';
  const rootRefinement = `.superRefine((value: any, ctx) => {
    const present = (field: string): boolean => Object.prototype.hasOwnProperty.call(value, field);
    const requireNonEmptyArray = (field: "products" | "proposals"): void => {
        if (!Array.isArray(value[field]) || value[field].length === 0) {
            ctx.addIssue({ code: "custom", path: [field], message: \`\${field} must contain at least one entry\` });
        }
    };
    const forbid = (fields: readonly string[]): void => {
        for (const field of fields) {
            if (present(field)) ctx.addIssue({ code: "custom", path: [field], message: \`\${field} is forbidden for this outcome\` });
        }
    };
    if (value.status === "submitted" && (typeof value.task_id !== "string" || value.task_id.length === 0)) {
        ctx.addIssue({ code: "custom", path: ["task_id"], message: "submitted responses require a non-empty task_id" });
    }
    forbid(["refinement_applied", "pagination", "unchanged", "wholesale_feed_version"]);
    if (value.suggestions !== undefined && (value.suggestions.length === 0 || value.suggestions.some((suggestion: string) => suggestion.length === 0))) {
        ctx.addIssue({ code: "custom", path: ["suggestions"], message: "suggestions must contain non-empty strings" });
    }
    if (value.incomplete !== undefined && value.incomplete.length === 0) {
        ctx.addIssue({ code: "custom", path: ["incomplete"], message: "incomplete must contain at least one entry" });
    }
    if (value.outcome === "proposed") {
        requireNonEmptyArray("proposals");
        requireNonEmptyArray("products");
        forbid(["reason", "suggestions",${continuationField} "task_id"]);
    }${
      hasContinuation
        ? ` else if (value.outcome === "products_available") {
        requireNonEmptyArray("products");
        if (!present("purchase_continuation") || value.purchase_continuation === undefined) {
            ctx.addIssue({ code: "custom", path: ["purchase_continuation"], message: "purchase_continuation is required" });
        }
        forbid(["proposals", "reason", "suggestions", "task_id"]);
        if (value.purchase_continuation?.kind === "listed_purchase") {
            const ids = value.purchase_continuation.product_ids;
            if (ids.length === 0 || ids.some((productId: string) => productId.length === 0)) {
                ctx.addIssue({ code: "custom", path: ["purchase_continuation", "product_ids"], message: "product_ids must contain non-empty IDs" });
            }
            if (new Set(ids).size !== ids.length) {
                ctx.addIssue({ code: "custom", path: ["purchase_continuation", "product_ids"], message: "product_ids must be unique" });
            }
            const returnedIds = (value.products ?? []).map((product: any) => product.product_id);
            const returnedIdSet = new Set(returnedIds);
            if (
                returnedIds.length !== ids.length ||
                returnedIdSet.size !== returnedIds.length ||
                ids.some((productId: string) => !returnedIdSet.has(productId))
            ) {
                ctx.addIssue({ code: "custom", path: ["purchase_continuation", "product_ids"], message: "listed product_ids must exactly match returned products" });
            }
            for (const [index, product] of (value.products ?? []).entries()) {
                if (!Array.isArray(product.pricing_options) || product.pricing_options.length === 0) {
                    ctx.addIssue({ code: "custom", path: ["products", index, "pricing_options"], message: "listed products require pricing_options" });
                }
            }
            for (const [index, incomplete] of (value.incomplete ?? []).entries()) {
                if (["products", "pricing", "wholesale_feed"].includes(incomplete.scope)) {
                    ctx.addIssue({ code: "custom", path: ["incomplete", index, "scope"], message: "listed purchase cannot report incomplete product or pricing data" });
                }
            }
        }
    }`
        : ''
    } else if (value.outcome === "rejected") {
        if (!present("reason")) ctx.addIssue({ code: "custom", path: ["reason"], message: "reason is required" });
        forbid(["proposals", "products", "incomplete",${continuationField} "task_id"]);
    }
});`;
  const edits = [...targets].map(arm => ({
    start: arm.getStart(source),
    end: arm.end,
    text: refineArm(arm.getText(source)),
  }));
  edits.push({ start: root.end, end: root.end, text: rootRefinement.slice(0, -1) });
  return edits
    .sort((a, b) => b.start - a.start)
    .reduce((result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end), content);
}

/** Replace the lossy TS round-trip with Zod generated from the dereferenced canonical wire schema. */
function postProcessCanonicalProposalRuntimeConstraints(content: string, exactSchemaExpression: string): string {
  const schemaStart = content.indexOf('export const CanonicalProposalSchema = ');
  const schemaEnd = content.indexOf('\n\nexport const ', schemaStart + 1);
  if (schemaStart === -1 || schemaEnd === -1) {
    throw new Error('postProcessCanonicalProposalRuntimeConstraints: unable to locate canonical proposal schema.');
  }

  // The SDK deliberately preserves unknown extension fields on public Zod
  // objects. Keep that documented policy while retaining every other scalar,
  // cardinality, conditional, and nested commercial-term constraint.
  const exactWithPassthrough = exactSchemaExpression
    .replaceAll('.strict()', '.passthrough()')
    .replaceAll('.url()', '.refine(adcpJsonSchemaUri, "Invalid URI")');
  const replacement = `export const CanonicalProposalSchema = ${exactWithPassthrough};`;
  const replaced = content.slice(0, schemaStart) + replacement + content.slice(schemaEnd);
  return replaced.replace(
    'import { z } from "zod";\n',
    `import { z } from "zod";\nimport { fullFormats as adcpJsonSchemaFormats } from "ajv-formats/dist/formats.js";\n\nconst adcpDateTimeFormat = adcpJsonSchemaFormats["date-time"] as { validate: (value: string) => boolean };\nconst adcpUriFormat = adcpJsonSchemaFormats.uri as (value: string) => boolean;\nconst adcpJsonSchemaDateTime = (value: string): boolean => adcpDateTimeFormat.validate(value);\nconst adcpJsonSchemaUri = (value: string): boolean => adcpUriFormat(value);\n`
  );
}

/** Replace a generated schema expression with one projected from its authoritative JSON Schema. */
function postProcessExactSchema(content: string, schemaName: string, exactSchemaExpression: string): string {
  const target = findSchemaExportExpressions(content).find(entry => entry.name === schemaName);
  if (!target) throw new Error(`postProcessExactSchema: unable to locate ${schemaName}.`);
  return content.slice(0, target.expressionStart) + exactSchemaExpression + content.slice(target.expressionEnd);
}

/** Restore canonical cardinality constraints for signal expressions. */
function postProcessSignalTargetingExpressionConstraints(content: string): string {
  const target = findSchemaExportExpressions(content).find(entry => entry.name === 'SignalTargetingExpressionSchema');
  if (!target) {
    throw new Error('postProcessSignalTargetingExpressionConstraints: unable to locate schema.');
  }
  const expression = content.slice(target.expressionStart, target.expressionEnd);
  const refined = `${expression}.superRefine((value, ctx) => {
    if (value.value_type === "categorical" && value.values.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["values"],
        message: "categorical signal values must contain at least one entry",
      });
    }
    if (
      value.value_type === "numeric" &&
      value.min_value !== undefined &&
      value.max_value !== undefined &&
      value.min_value > value.max_value
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["min_value"],
        message: "min_value must be less than or equal to max_value",
      });
    }
  })`;
  return content.slice(0, target.expressionStart) + refined + content.slice(target.expressionEnd);
}

/** Add a refinement to one property schema inside a generated z.object expression. */
function refineGeneratedObjectProperty(expression: string, propertyName: string, refinement: string): string {
  const marker = `"${propertyName}": `;
  const propertyStart = expression.indexOf(marker);
  if (propertyStart < 0) throw new Error(`Unable to locate generated property ${propertyName}.`);
  const valueStart = propertyStart + marker.length;
  let depth = 0;

  for (let i = valueStart; i < expression.length; i++) {
    const literalEnd = skipQuotedOrRegexLiteral(expression, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }
    const ch = expression[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      const value = expression.slice(valueStart, i);
      return expression.slice(0, valueStart) + `${value}.superRefine(${refinement})` + expression.slice(i);
    }
  }

  throw new Error(`Unable to locate the end of generated property ${propertyName}.`);
}

/**
 * Restore refine_proposals runtime constraints that TypeScript cannot retain.
 *
 * The general Zod pipeline intentionally relaxes minItems for legacy arrays,
 * but empty compact refinement results/successors cannot be correlated to the
 * ordered mutation request. The source schema also carries `not` exclusions
 * and an all-finalized batch invariant that disappear during TS projection.
 * Keep TypeScript ergonomic while restoring those wire-boundary checks in the
 * public admission schema.
 */
function postProcessRefineProposalsRuntimeConstraints(content: string): string {
  const schemaStart = content.indexOf('export const RefineProposalsResponseSchema = ');
  const schemaEnd = content.indexOf('\n\nexport const ', schemaStart + 1);
  if (schemaStart === -1 || schemaEnd === -1) {
    throw new Error('postProcessRefineProposalsRuntimeConstraints: unable to locate response schema.');
  }

  const addMinItems = (source: string, fieldName: string, required: boolean): string => {
    const marker = `${fieldName}: z.array(`;
    let corrected = '';
    let cursor = 0;
    let matches = 0;
    while (true) {
      const fieldStart = source.indexOf(marker, cursor);
      if (fieldStart === -1) break;
      const openParen = fieldStart + marker.length - 1;
      const arrayCall = scanBalanced(source, openParen);
      if (!arrayCall) {
        throw new Error(`postProcessRefineProposalsRuntimeConstraints: unbalanced ${fieldName} array schema.`);
      }
      corrected += source.slice(cursor, arrayCall.end);
      if (!source.startsWith('.min(1)', arrayCall.end)) corrected += '.min(1)';
      cursor = arrayCall.end;
      matches++;
    }
    if (required && matches === 0) {
      throw new Error(`postProcessRefineProposalsRuntimeConstraints: ${fieldName} field was not generated.`);
    }
    return corrected + source.slice(cursor);
  };

  let block = content.slice(schemaStart, schemaEnd);
  for (const [fieldName, required] of [
    ['results', true],
    ['proposals', true],
    ['unsatisfied_constraints', false],
    ['suggestions', false],
  ] as const) {
    block = addMinItems(block, fieldName, required);
  }

  const refinement = `.superRefine((value, ctx) => {
    const payload = value as Record<string, unknown>;
    const forbid = (target: Record<string, unknown>, field: string, path: Array<string | number>) => {
        if (target[field] !== undefined) {
            ctx.addIssue({ code: "custom", path: [...path, field], message: \`\${field} is not allowed for this refine_proposals arm\` });
        }
    };
    if (payload.status !== "submitted") forbid(payload, "task_id", []);
    const results = Array.isArray(payload.results) ? payload.results : [];
    const rows = results.filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
    if (rows.some(row => row.outcome === "finalized") && rows.some(row => row.outcome !== "finalized")) {
        ctx.addIssue({ code: "custom", path: ["results"], message: "a batch containing finalized must contain only finalized results" });
    }
    rows.forEach((row, index) => {
        const path: Array<string | number> = ["results", index];
        if (typeof row.source_proposal_id === "string" && row.source_proposal_id.length === 0) {
            ctx.addIssue({ code: "custom", path: [...path, "source_proposal_id"], message: "source_proposal_id must not be empty" });
        }
        if (typeof row.reason === "string" && row.reason.length === 0) {
            ctx.addIssue({ code: "custom", path: [...path, "reason"], message: "reason must not be empty" });
        }
        for (const field of ["unsatisfied_constraints", "suggestions"] as const) {
            const values = row[field];
            if (!Array.isArray(values)) continue;
            if (values.some(item => typeof item !== "string" || item.length === 0)) {
                ctx.addIssue({ code: "custom", path: [...path, field], message: \`\${field} entries must be non-empty strings\` });
            }
            if (field === "unsatisfied_constraints" && new Set(values).size !== values.length) {
                ctx.addIssue({ code: "custom", path: [...path, field], message: "unsatisfied_constraints entries must be unique" });
            }
        }
        const productChanges = row.unsatisfied_product_changes;
        if (productChanges && typeof productChanges === "object" && !Array.isArray(productChanges)) {
            const entries = Object.entries(productChanges as Record<string, unknown>);
            if (entries.length === 0 || entries.some(([key, action]) => key.length === 0 || (action !== "include" && action !== "omit"))) {
                ctx.addIssue({ code: "custom", path: [...path, "unsatisfied_product_changes"], message: "unsatisfied_product_changes must be a non-empty product action map" });
            }
        }
        if (row.reason_code === "constraint_unsatisfiable" &&
            row.unsatisfied_constraints === undefined && row.unsatisfied_product_changes === undefined) {
            ctx.addIssue({ code: "custom", path, message: "constraint_unsatisfiable requires unsatisfied details" });
        }
        const forbiddenByOutcome: Record<string, string[]> = {
            revised: ["proposal", "reason_code", "reason", "unsatisfied_constraints", "unsatisfied_product_changes"],
            partial: ["proposal"],
            finalized: ["proposals", "reason_code", "reason", "unsatisfied_constraints", "unsatisfied_product_changes"],
            unable: ["proposal", "proposals"]
        };
        for (const field of forbiddenByOutcome[String(row.outcome)] ?? []) {
            forbid(row, field, path);
        }
        const proposals = [
            ...(row.proposal && typeof row.proposal === "object" ? [row.proposal] : []),
            ...(Array.isArray(row.proposals) ? row.proposals : [])
        ];
        proposals.forEach((proposal, proposalIndex) => {
            const parsed = CanonicalProposalSchema.safeParse(proposal);
            if (!parsed.success) {
                for (const issue of parsed.error.issues) {
                    const prefix = row.proposal === proposal ? ["proposal"] : ["proposals", proposalIndex];
                    ctx.addIssue({ code: "custom", path: [...path, ...prefix, ...issue.path], message: issue.message });
                }
            }
        });
    });
})`;
  const refinedBlock = block.replace(/;\s*$/, `${refinement};`);
  if (refinedBlock === block) {
    throw new Error('postProcessRefineProposalsRuntimeConstraints: unable to append response refinement.');
  }
  return content.slice(0, schemaStart) + refinedBlock + content.slice(schemaEnd);
}

/**
 * Post-process generated Zod schemas to add .passthrough() to all z.object() calls,
 * including deeply nested inline objects.
 *
 * By default, Zod object schemas strip unknown keys during parsing. This causes real-world
 * agent responses with extra/platform-specific fields to lose those fields after validation.
 * Adding .passthrough() preserves unknown keys while still validating known fields.
 *
 * This uses balanced-parenthesis scanning. The body of each z.object() is accumulated and
 * recursively post-processed before emitting, so nested inline z.object() calls also
 * receive .passthrough().
 *
 * LIMITATION: The depth counter does not account for string literals or comments containing
 * bare parentheses. This is safe for ts-to-zod output, which only places parentheses inside
 * function-call syntax, never inside string values. If that assumption ever breaks, switch
 * to an AST-based approach.
 */
function postProcessForPassthrough(content: string): string {
  const MARKER = 'z.object(';
  let result = '';
  let i = 0;

  while (i < content.length) {
    if (content.startsWith(MARKER, i)) {
      result += MARKER;
      i += MARKER.length;

      // Accumulate the body of z.object(...) by tracking balanced parens.
      // We start with depth=1 (the opening `(` has already been consumed).
      let depth = 1;
      let body = '';
      while (i < content.length && depth > 0) {
        const ch = content[i];
        if (ch === '(') {
          depth++;
        } else if (ch === ')') {
          depth--;
          if (depth === 0) {
            // Recursively process the body so nested z.object() calls also get .passthrough()
            result += postProcessForPassthrough(body);
            result += ').passthrough()';
            i++;
            break;
          }
        }
        body += ch;
        i++;
      }
    } else {
      result += content[i];
      i++;
    }
  }

  return result;
}

/**
 * Most AdCP Zod schemas intentionally preserve unknown fields for seller and
 * platform extensions. Trusted Match request schemas are different: their
 * JSON Schemas explicitly set `additionalProperties: false` because context
 * and identity travel on separate privacy-boundary paths. Keep that contract
 * in the generated Zod exports for as long as the source keeps it closed.
 */
function postProcessTrustedMatchPrivacyBoundaryStrictness(
  content: string,
  readSource: SourceSchemaReader = sourceSchemaAt
): string {
  const strictSchemaExport = (
    source: string,
    schemaName: string,
    sourceFile: string,
    openExceptions: string[] = []
  ): string => {
    const sourceSchema = readSource(sourceFile);
    if (sourceSchema.additionalProperties !== false) return source;
    const unexpectedOpen = openInlineObjectPointers(sourceSchema).filter(pointer => !openExceptions.includes(pointer));
    if (unexpectedOpen.length > 0) {
      throw new Error(
        `postProcessTrustedMatchPrivacyBoundaryStrictness: ${sourceFile} is closed but keeps ${unexpectedOpen.join(', ')} open.`
      );
    }
    const start = source.indexOf(`export const ${schemaName} = z.object({`);
    if (start === -1) return source;
    // Close only this export. Generated exports between the request and a
    // named neighbour (TargetingKvsSchema follows the context request) are
    // response shapes with their own source closure.
    const end = source.indexOf('\n\nexport const ', start + 1);
    if (end === -1) {
      throw new Error(
        `postProcessTrustedMatchPrivacyBoundaryStrictness: unable to locate schema boundary after ${schemaName}.`
      );
    }

    const before = source.slice(0, start);
    const block = source
      .slice(start, end)
      .replace(/\.passthrough\(\)/g, '.strict()')
      // identities[].attestation.proof intentionally allows scheme-specific
      // proof material (`additionalProperties: true` in the source schema).
      .replace(/proof: z\.object\(\{\}\)\.strict\(\)/g, 'proof: z.object({}).passthrough()');
    const after = source.slice(end);
    return before + block + after;
  };

  let result = strictSchemaExport(content, 'ContextMatchRequestSchema', 'trusted-match/context-match-request.json');
  result = strictSchemaExport(result, 'IdentityMatchRequestSchema', 'trusted-match/identity-match-request.json', [
    '/properties/identities/items/properties/attestation/properties/proof',
  ]);
  return result;
}

type ReportingStatusView = 'summary' | 'periods' | 'revision';

type ReportingStatusClosedObject = {
  /** The closed key set. Absent when the source leaves the object open. */
  allowedFields?: string[];
  requiredFields: string[];
};

type ReportingStatusClosedStructures = {
  scope: ReportingStatusClosedObject;
  deliveryConfigGeneration: ReportingStatusClosedObject;
  obligationCounts: ReportingStatusClosedObject;
  pagination: ReportingStatusClosedObject;
  paginationRequiredByView: Record<'periods' | 'revision', string[]>;
};

/**
 * Read the required fields for each successful get_reporting_status view from
 * the signed bundled response schema. json-schema-to-typescript currently
 * projects the shared response object and each `allOf` view arm separately,
 * which loses the arm's required array before ts-to-zod sees it.
 */
function reportingStatusViewRequiredFields(source: unknown): Record<ReportingStatusView, string[]> {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('get_reporting_status source schema must be an object.');
  }
  const root = source as Record<string, unknown>;
  // The version/protocol envelope is composed into the response at the root.
  // Merge its direct object requirements into every successful view arm. Do
  // not traverse conditionals here: their requirements apply only when their
  // own `if` predicate matches and are handled by the existing response rules.
  const sharedRequired = (Array.isArray(root.allOf) ? root.allOf : []).flatMap(part => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return [];
    const schema = part as Record<string, unknown>;
    return Array.isArray(schema.required)
      ? schema.required.filter((field): field is string => typeof field === 'string')
      : [];
  });
  const requiredByView = new Map<ReportingStatusView, string[]>();
  const views = new Set<ReportingStatusView>(['summary', 'periods', 'revision']);
  const seen = new WeakSet<object>();

  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }

    const schema = value as Record<string, unknown>;
    const view = (schema.properties as Record<string, Record<string, unknown>> | undefined)?.view?.const;
    if (typeof view === 'string' && views.has(view as ReportingStatusView) && Array.isArray(schema.required)) {
      const required = [
        ...new Set([
          ...sharedRequired,
          ...schema.required.filter((field): field is string => typeof field === 'string'),
        ]),
      ];
      const prior = requiredByView.get(view as ReportingStatusView);
      if (prior && !isDeepStrictEqual([...prior].sort(), [...required].sort())) {
        throw new Error(`get_reporting_status contains conflicting ${view} view required fields.`);
      }
      if (!prior) requiredByView.set(view as ReportingStatusView, required);
    }

    Object.values(schema).forEach(visit);
  };

  visit(source);

  const result = {} as Record<ReportingStatusView, string[]>;
  for (const view of views) {
    const required = requiredByView.get(view);
    if (!required?.includes('view')) {
      throw new Error(`get_reporting_status source schema is missing the ${view} view required fields.`);
    }
    result[view] = required;
  }
  return result;
}

/**
 * Read the anonymous response structures that lose their nested checks when
 * the generated response's root object is intersected with its view union,
 * with the closed key set of each one the source closes.
 */
function reportingStatusClosedStructures(source: unknown): ReportingStatusClosedStructures {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('get_reporting_status source schema must be an object.');
  }
  const root = source as Record<string, unknown>;
  const objectAt = (value: unknown, name: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`get_reporting_status source schema is missing ${name}.`);
    }
    return value as Record<string, unknown>;
  };
  const closedObject = (value: unknown, name: string): ReportingStatusClosedObject => {
    const schema = objectAt(value, name);
    const properties = objectAt(schema.properties, `${name}.properties`);
    const requiredFields = Array.isArray(schema.required)
      ? schema.required.filter((field): field is string => typeof field === 'string')
      : [];
    // Required fields apply either way; the key set is enforced only where
    // the source closes the object.
    return schema.additionalProperties === false
      ? { allowedFields: Object.keys(properties), requiredFields }
      : { requiredFields };
  };

  const properties = objectAt(root.properties, 'root.properties');
  const scope = closedObject(properties.scope, 'scope');
  const scopeProperties = objectAt(objectAt(properties.scope, 'scope').properties, 'scope.properties');
  const deliveryConfigGenerations = objectAt(
    scopeProperties.delivery_config_generations,
    'scope.delivery_config_generations'
  );
  const deliveryConfigGeneration = closedObject(
    deliveryConfigGenerations.items,
    'scope.delivery_config_generations.items'
  );
  const obligationCounts = closedObject(properties.obligation_counts, 'obligation_counts');
  const pagination = closedObject(properties.pagination, 'pagination');

  const paginationRequiredByView = new Map<'periods' | 'revision', string[]>();
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const schema = value as Record<string, unknown>;
    const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
    const view = properties?.view?.const;
    if ((view === 'periods' || view === 'revision') && properties) {
      const pagination = objectAt(properties.pagination, `${view} view pagination`);
      const required = Array.isArray(pagination.required)
        ? pagination.required.filter((field): field is string => typeof field === 'string')
        : [];
      const prior = paginationRequiredByView.get(view);
      if (prior && !isDeepStrictEqual([...prior].sort(), [...required].sort())) {
        throw new Error(`get_reporting_status contains conflicting ${view} pagination required fields.`);
      }
      if (!prior) paginationRequiredByView.set(view, required);
    }
    Object.values(schema).forEach(visit);
  };
  visit(source);

  const requiredByView = {} as Record<'periods' | 'revision', string[]>;
  for (const view of ['periods', 'revision'] as const) {
    const required = paginationRequiredByView.get(view);
    if (!required?.includes('has_more') || !required.includes('total_count')) {
      throw new Error(`get_reporting_status source schema is missing ${view} pagination required fields.`);
    }
    requiredByView[view] = required;
  }
  return { scope, deliveryConfigGeneration, obligationCounts, pagination, paginationRequiredByView: requiredByView };
}

/** The installment allOf arm tightens spend and gates proof of publication. */
function postProcessInstallmentDeliveryMetrics(content: string): string {
  const file = 'core/installment-delivery-metrics.json';
  const arm = sourceSchemaAt(file, '/allOf/1');
  const statuses = sourceSchemaAt(file, '/allOf/1/if/properties/installment_status').enum;
  if (
    !Array.isArray(arm.required) ||
    !arm.required.includes('spend') ||
    !Array.isArray(statuses) ||
    !statuses.every(status => typeof status === 'string') ||
    !isDeepStrictEqual(arm.if, {
      properties: { installment_status: { enum: statuses } },
      required: ['installment_status'],
    }) ||
    !isDeepStrictEqual(arm.then, { not: { required: ['publication'] } })
  ) {
    throw new Error('Unexpected installment delivery constraints in the source schema.');
  }
  const target = findSchemaExportExpressions(content).find(entry => entry.name === 'InstallmentDeliveryMetricsSchema');
  if (!target) throw new Error('InstallmentDeliveryMetricsSchema was not generated.');
  const refinement = `.superRefine((row, ctx) => {
        if (row.spend === undefined) {
            ctx.addIssue({ code: "custom", path: ["spend"], message: "Installment spend is required" });
        }
        if (row.publication !== undefined && row.installment_status !== undefined &&
            ${JSON.stringify(statuses)}.includes(row.installment_status)) {
            ctx.addIssue({ code: "custom", path: ["publication"], message: "Publication is not allowed for this installment status" });
        }
    })`;
  return content.slice(0, target.expressionEnd) + refinement + content.slice(target.expressionEnd);
}

/** Restore required fields lost when ts-to-zod projects reporting view allOf arms. */
function postProcessGetReportingStatusViewRequiredFields(
  content: string,
  requiredByView: Record<ReportingStatusView, string[]>
): string {
  const schemaNames: Record<ReportingStatusView, string> = {
    summary: 'SummaryViewSchema',
    periods: 'PeriodsViewSchema',
    revision: 'RevisionViewSchema',
  };
  let result = content;

  for (const [view, schemaName] of Object.entries(schemaNames) as Array<[ReportingStatusView, string]>) {
    const target = findSchemaExportExpressions(result).find(entry => entry.name === schemaName);
    if (!target) throw new Error(`postProcessGetReportingStatusViewRequiredFields: ${schemaName} was not generated.`);
    const expression = result.slice(target.expressionStart, target.expressionEnd);
    if (!expression.includes(`view: z.literal("${view}")`)) {
      throw new Error(`postProcessGetReportingStatusViewRequiredFields: ${schemaName} no longer represents ${view}.`);
    }
    if (expression.includes('// get_reporting_status view required fields')) continue;

    const required = requiredByView[view];
    if (!required.includes('view')) {
      throw new Error(`postProcessGetReportingStatusViewRequiredFields: ${view} is missing its view discriminator.`);
    }
    const refinement = `.superRefine((value, ctx) => {
        // get_reporting_status view required fields
        for (const field of ${JSON.stringify(required)} as const) {
            if ((value as Record<string, unknown>)[field] === undefined) {
                ctx.addIssue({ code: "custom", path: [field], message: "Required by get_reporting_status ${view} view" });
            }
        }
    })`;
    result = result.slice(0, target.expressionStart) + expression + refinement + result.slice(target.expressionEnd);
  }
  return result;
}

/**
 * Reporting evidence is an audit-relevant contract. Where the signed source
 * closes one of these schemas with `additionalProperties: false`, restore that
 * strictness, which the global passthrough post-processor removes. AdCP 3.3
 * opens them (adcontextprotocol/adcp#8866); an open source keeps passthrough.
 */
function postProcessReportingEvidenceStrictness(
  content: string,
  readSource: SourceSchemaReader = sourceSchemaAt
): string {
  // Audited exhaustive named evidence set for the current get_reporting_status
  // bundle, with each schema's source; review this list on schema-version bumps.
  const sources: Array<[schemaName: string, file: string, pointer?: string]> = [
    ['ReportingCoverageSchema', 'core/reporting-coverage.json'],
    ['ReportingStatusIssueSchema', 'core/reporting-status-issue.json'],
    ['ReportingCanonicalContentDigestSchema', 'core/reporting-canonical-content-digest.json'],
    ['IntegerReportingControlTotalSchema', 'core/reporting-control-total.json', '/oneOf/0'],
    ['DecimalReportingControlTotalSchema', 'core/reporting-control-total.json', '/oneOf/1'],
    [
      'SHA256PhysicalChecksumSchema',
      'core/reporting-verification.json',
      '/properties/physical_checksums/items/oneOf/0',
    ],
    [
      'SHA512PhysicalChecksumSchema',
      'core/reporting-verification.json',
      '/properties/physical_checksums/items/oneOf/1',
    ],
    ['ReportingResourceSchema', 'core/reporting-resource.json'],
    ['ReportingVerificationSchema', 'core/reporting-verification.json'],
    ['ReportingScheduleSchema', 'core/reporting-schedule.json'],
    ['ReportingReceiptSchema', 'core/reporting-receipt.json'],
    ['ReportingRevisionSchema', 'core/reporting-revision.json'],
    ['ReportingObligationSchema', 'core/reporting-obligation.json'],
    ['ReportingMaterializationSchema', 'core/reporting-materialization.json'],
  ];
  let result = content;
  for (const [schemaName, file, pointer = ''] of sources) {
    const source = readSource(file, pointer);
    const sourceName = typeof source.title === 'string' ? source.title.replace(/[^A-Za-z0-9]/g, '') : '';
    if (`${sourceName}Schema`.toLowerCase() !== schemaName.toLowerCase()) {
      throw new Error(`postProcessReportingEvidenceStrictness: ${file}#${pointer} is no longer ${schemaName}.`);
    }
    if (source.additionalProperties !== false) continue;
    // A closed root closes the whole generated expression, so every inline
    // object under it must be closed in the source too.
    const openInline = openInlineObjectPointers(source, pointer);
    if (openInline.length > 0) {
      throw new Error(
        `postProcessReportingEvidenceStrictness: ${schemaName} is closed but keeps ${openInline.join(', ')} open.`
      );
    }
    const target = findSchemaExportExpressions(result).find(entry => entry.name === schemaName);
    if (!target) throw new Error(`postProcessReportingEvidenceStrictness: ${schemaName} was not generated.`);
    const expression = result.slice(target.expressionStart, target.expressionEnd);
    const strict = expression.replaceAll('.passthrough()', '.strict()');
    if (strict === expression) {
      throw new Error(`postProcessReportingEvidenceStrictness: ${schemaName} no longer has a passthrough boundary.`);
    }
    result = result.slice(0, target.expressionStart) + strict + result.slice(target.expressionEnd);
  }
  return result;
}

/** Restore code-specific issue constraints lost by the TypeScript projection. */
function postProcessReportingStatusIssueConstraints(
  content: string,
  source = JSON.parse(
    readFileSync(path.join(__dirname, '../schemas/cache/latest/core/reporting-status-issue.json'), 'utf8')
  )
): string {
  const rules: Record<
    string,
    {
      required: string[];
      constants: Record<string, string>;
      action?: { severity: string; then: string; else: string };
    }
  > = {};
  for (const arm of source.allOf) {
    const code = arm.if?.properties?.code?.const;
    if (
      typeof code !== 'string' ||
      rules[code] ||
      !source.properties.code.enum.includes(code) ||
      !isDeepStrictEqual(arm.if, { properties: { code: { const: code } }, required: ['code'] }) ||
      Object.keys(arm).some(key => !['if', 'then'].includes(key))
    )
      throw new Error('Unsupported reporting issue code conditional');
    const required: string[] = arm.then.required ?? [];
    const constants: Record<string, string> = {};
    for (const [field, constraint] of Object.entries(arm.then.properties ?? {})) {
      const value = (constraint as { const?: unknown }).const;
      if (
        typeof value !== 'string' ||
        !isDeepStrictEqual(constraint, { const: value }) ||
        !source.properties[field]?.enum?.includes(value)
      ) {
        throw new Error(`Unsupported reporting issue constant for ${code}.${field}`);
      }
      constants[field] = value;
    }
    if (
      !Array.isArray(required) ||
      required.some(field => !Object.hasOwn(source.properties, field)) ||
      Object.keys(arm.then).some(key => !['required', 'properties', 'if', 'then', 'else'].includes(key))
    ) {
      throw new Error(`Unsupported reporting issue constraints for ${code}`);
    }
    const rule: (typeof rules)[string] = { required, constants };
    if (arm.then.if || arm.then.then || arm.then.else) {
      const severity = arm.then.if?.properties?.severity?.const;
      const thenAction = arm.then.then?.properties?.recommended_action?.const;
      const elseAction = arm.then.else?.properties?.recommended_action?.const;
      if (
        !source.properties.severity ||
        typeof severity !== 'string' ||
        !isDeepStrictEqual(arm.then.if, { properties: { severity: { const: severity } } }) ||
        !isDeepStrictEqual(arm.then.then, { properties: { recommended_action: { const: thenAction } } }) ||
        !isDeepStrictEqual(arm.then.else, { properties: { recommended_action: { const: elseAction } } }) ||
        !source.properties.recommended_action.enum.includes(thenAction) ||
        !source.properties.recommended_action.enum.includes(elseAction)
      ) {
        throw new Error(`Unsupported reporting issue action conditional for ${code}`);
      }
      rule.action = { severity, then: thenAction, else: elseAction };
    }
    rules[code] = rule;
  }
  const target = findSchemaExportExpressions(content).find(entry => entry.name === 'ReportingStatusIssueSchema');
  if (!target) throw new Error('ReportingStatusIssueSchema was not generated');
  const expression = `${target.expression}.superRefine((value, ctx) => {
      // reporting issue canonical code constraints
      const rules: Record<string, {
          required: string[];
          constants: Record<string, string>;
          action?: { severity: string; then: string; else: string };
      }> = ${JSON.stringify(rules)};
      const rule = Object.hasOwn(rules, value.code) ? rules[value.code] : undefined;
      if (!rule) return;
      for (const field of rule.required) {
          if ((value as Record<string, unknown>)[field] === undefined) {
              ctx.addIssue({ code: "custom", path: [field], message: field + " is required for " + value.code });
          }
      }
      for (const [field, expected] of Object.entries(rule.constants)) {
          if ((value as Record<string, unknown>)[field] !== expected) {
              ctx.addIssue({ code: "custom", path: [field], message: "Expected " + expected });
          }
      }
      if (rule.action) {
          const expected = value.severity === rule.action.severity ? rule.action.then : rule.action.else;
          if (value.recommended_action !== expected) {
              ctx.addIssue({ code: "custom", path: ["recommended_action"], message: "Expected " + expected });
          }
      }
  })`;
  return content.slice(0, target.expressionStart) + expression + content.slice(target.expressionEnd);
}

/**
 * Restore sync_reporting_status constraints that are context-sensitive in the
 * canonical schemas and are lost by the JSON Schema -> TypeScript -> Zod
 * projection. Keep this separate from the server's envelope-only dispatch
 * validator: custom integrations using the public schemas need exact wire
 * validation, while the built-in handler deliberately preserves valid
 * siblings in a mixed batch.
 */
function postProcessReportingConsumerStatusConstraints(
  content: string,
  source = JSON.parse(
    readFileSync(path.join(__dirname, '../schemas/cache/latest/core/reporting-consumer-status.json'), 'utf8')
  ),
  requestSource: Record<string, unknown> = sourceSchemaAt('media-buy/sync-reporting-status-request.json')
): string {
  // Read the status arms from the pinned bundle. TypeScript flattens these
  // if/then rules, so ts-to-zod alone cannot preserve their constraints.
  const rules: Record<string, { required: string[]; forbidden: string[] }> = {};
  const snapshotPairing = {
    if: { required: ['seller_ledger_snapshot_id'] },
    then: { required: ['seller_ledger_as_of'] },
    else: { not: { required: ['seller_ledger_as_of'] } },
  };
  let sawSnapshotPairing = false;
  for (const arm of source.allOf) {
    const status = arm.if?.properties?.consumer_status?.const;
    if (typeof status !== 'string') {
      if (sawSnapshotPairing || !isDeepStrictEqual(arm, snapshotPairing)) {
        throw new Error('Unsupported reporting consumer-status non-status conditional; expected snapshot pairing');
      }
      sawSnapshotPairing = true;
      continue;
    }
    const required: string[] = arm.then.required ?? [];
    const forbidden: string[] = arm.then.not?.anyOf
      ? arm.then.not.anyOf.map((entry: { required: string[] }) => {
          if (!Array.isArray(entry.required) || entry.required.length !== 1) {
            throw new Error(`Unexpected consumer-status forbidden field group for ${status}`);
          }
          return entry.required[0]!;
        })
      : (arm.then.not?.required ?? []);
    const expectedNot = arm.then.not?.anyOf
      ? { anyOf: forbidden.map(field => ({ required: [field] })) }
      : forbidden.length === 1
        ? { required: forbidden }
        : undefined;
    if (
      rules[status] ||
      Object.keys(arm).some(key => !['if', 'then'].includes(key)) ||
      !isDeepStrictEqual(arm.if, {
        properties: { consumer_status: { const: status } },
        required: ['consumer_status'],
      }) ||
      !isDeepStrictEqual(arm.then.not, expectedNot) ||
      Object.keys(arm.then).some(key => !['required', 'not'].includes(key))
    ) {
      throw new Error(`Unexpected consumer-status conditional constraints for ${status}`);
    }
    rules[status] = { required, forbidden };
  }
  if (
    !sawSnapshotPairing ||
    !isDeepStrictEqual(Object.keys(rules).sort(), [...source.properties.consumer_status.enum].sort())
  ) {
    throw new Error('Consumer-status constraints must cover every canonical status');
  }
  // Unknown keys are rejected only on the objects the source closes. The
  // emitted key lists below must match a closed source exactly.
  const closedKeySet = (schema: Record<string, any> | undefined, keys: string[], label: string): boolean => {
    if (schema?.additionalProperties !== false) return false;
    if (!isDeepStrictEqual(Object.keys(schema.properties ?? {}).sort(), [...keys].sort())) {
      throw new Error(`Consumer-status constraints: the closed ${label} key set changed`);
    }
    return true;
  };
  const periodKeys = ['start', 'end', 'source_timezone'];
  const requestKeys = [
    'account',
    'idempotency_key',
    'statuses',
    'adcp_version',
    'adcp_major_version',
    'context',
    'ext',
  ];
  const itemUnknownKeyChecks =
    (source.additionalProperties === false
      ? `      const allowed = new Set(${JSON.stringify(Object.keys(source.properties))});
      for (const field of Object.keys(value as Record<string, unknown>)) {
          if (!allowed.has(field)) ctx.addIssue({ code: "custom", path: [field], message: "Unrecognized key" });
      }
`
      : '') +
    (closedKeySet(source.properties.period, periodKeys, 'consumer-status period')
      ? `      const period = (value as Record<string, unknown>).period;
      if (period && typeof period === "object" && !Array.isArray(period)) {
          for (const field of Object.keys(period)) {
              if (!${JSON.stringify(periodKeys).replaceAll(',', ', ')}.includes(field)) {
                  ctx.addIssue({ code: "custom", path: ["period", field], message: "Unrecognized key" });
              }
          }
      }
`
      : '');
  const requestUnknownKeyChecks = closedKeySet(requestSource, requestKeys, 'sync_reporting_status request')
    ? `      const allowed = new Set(${JSON.stringify(requestKeys).replaceAll(',', ', ')});
      for (const field of Object.keys(value as Record<string, unknown>)) {
          if (!allowed.has(field)) ctx.addIssue({ code: "custom", path: [field], message: "Unrecognized key" });
      }
`
    : '';
  const refine = (source: string, schemaName: string, refinement: string, preserveObjectMethods = false): string => {
    const target = findSchemaExportExpressions(source).find(entry => entry.name === schemaName);
    if (!target) throw new Error(`postProcessReportingConsumerStatusConstraints: ${schemaName} was not generated.`);
    if (target.expression.includes('// reporting consumer status canonical parity')) return source;
    const expression = preserveObjectMethods
      ? `(() => {
          const objectSchema = ${target.expression};
          const exactSchema = objectSchema.superRefine(${refinement});
          return Object.assign(exactSchema, {
              // Zod rejects pick/omit on refined objects. Preserve that loud
              // failure instead of silently deriving a schema that drops the
              // published cross-field constraints.
              pick: exactSchema.pick.bind(exactSchema),
              omit: exactSchema.omit.bind(exactSchema),
              extend: exactSchema.extend.bind(exactSchema),
              safeExtend: exactSchema.safeExtend.bind(exactSchema),
          });
      })()`
      : `${target.expression}.superRefine(${refinement})`;
    return source.slice(0, target.expressionStart) + expression + source.slice(target.expressionEnd);
  };

  const itemRefinement = `(value, ctx) => {
      // reporting consumer status canonical parity
      const require = (field: string) => {
          if ((value as Record<string, unknown>)[field] === undefined) {
              ctx.addIssue({ code: "custom", path: [field], message: field + " is required" });
          }
      };
      const forbid = (field: string) => {
          if ((value as Record<string, unknown>)[field] !== undefined) {
              ctx.addIssue({ code: "custom", path: [field], message: field + " is forbidden" });
          }
      };
${itemUnknownKeyChecks}      const rules: Record<string, { required: string[]; forbidden: string[] }> = ${JSON.stringify(rules)};
      const rule = Object.hasOwn(rules, value.consumer_status) ? rules[value.consumer_status] : undefined;
      if (!rule) {
          ctx.addIssue({ code: "custom", path: ["consumer_status"], message: "Unsupported consumer status" });
      } else {
          rule.required.forEach(require);
          rule.forbidden.forEach(forbid);
      }
      if ((value.seller_ledger_snapshot_id === undefined) !== (value.seller_ledger_as_of === undefined)) {
          ctx.addIssue({ code: "custom", path: ["seller_ledger_snapshot_id"], message: "snapshot identity and time must be paired" });
      }
  }`;

  let result = refine(content, 'ReportingConsumerStatusSchema', itemRefinement, true);
  result = refine(
    result,
    'SyncReportingStatusRequestSchema',
    `(value, ctx) => {
      // reporting consumer status canonical parity
${requestUnknownKeyChecks}      if (value.statuses.length < 1) ctx.addIssue({ code: "custom", path: ["statuses"], message: "Array must contain at least 1 element(s)" });
      value.statuses.forEach((status, index) => {
          if ((status as Record<string, unknown>).recorded_at !== undefined) {
              ctx.addIssue({ code: "custom", path: ["statuses", index, "recorded_at"], message: "recorded_at is response-only" });
          }
      });
    }`,
    true
  );
  result = refine(
    result,
    'SyncReportingStatusResponseSchema',
    `(value, ctx) => {
      // reporting consumer status canonical parity
      if (value.status === "completed" && value.results.length < 1) {
          ctx.addIssue({ code: "custom", path: ["results"], message: "Array must contain at least 1 element(s)" });
      }
      if (value.status !== "completed") return;
      value.results.forEach((entry, index) => {
          if (entry.result === "failed") {
              if (entry.errors.length < 1) ctx.addIssue({ code: "custom", path: ["results", index, "errors"], message: "Array must contain at least 1 element(s)" });
              return;
          }
          const status = entry.consumer_status as Record<string, unknown>;
          if (status.recorded_at === undefined) {
              ctx.addIssue({ code: "custom", path: ["results", index, "consumer_status", "recorded_at"], message: "recorded_at is required" });
          }
      });
  }`
  );
  return result;
}

type ReportingFileManifestStrictnessTarget = {
  schemaName: string;
  path: string[];
};

type ReportingFileManifestClosedStructures = {
  strictTargets: ReportingFileManifestStrictnessTarget[];
};

const JSON_SCHEMA_STRUCTURAL_KEYS = new Set([
  '$schema',
  '$id',
  'title',
  'description',
  'x-status',
  'x-adcp-validation',
  'type',
  'required',
  'additionalProperties',
  'minProperties',
  'maxProperties',
  'minItems',
  'maxItems',
  'uniqueItems',
  'enum',
  'const',
  'format',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'default',
]);

function sourceSchemaDocumentsById(cacheRoot: string): Record<string, unknown> {
  const documents: Record<string, unknown> = {};
  const visitDirectory = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visitDirectory(absolute);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const document = JSON.parse(readFileSync(absolute, 'utf8')) as Record<string, unknown>;
      if (typeof document.$id === 'string') documents[document.$id] = document;
    }
  };
  visitDirectory(cacheRoot);
  return documents;
}

/** Dereference canonical schema URIs exclusively from the verified local cache. */
async function dereferenceFromVerifiedSchemaCache(source: unknown, cacheRoot: string): Promise<any> {
  const documents = sourceSchemaDocumentsById(cacheRoot);
  const clonedSource = inlineSharedScalarRefs(structuredClone(source)) as Record<string, unknown>;
  if (typeof clonedSource.$id === 'string') documents[clonedSource.$id] = clonedSource;
  const cacheResolver = {
    order: 1,
    canRead: (file: { url: string }) => Object.hasOwn(documents, file.url),
    read: (file: { url: string }) => {
      const document = documents[file.url];
      if (!document) throw new Error(`Schema reference is absent from the verified cache: ${file.url}`);
      return codegenSchemaDocument(schemaRefToCacheRelativePath(file.url) ?? '', structuredClone(document));
    },
  };
  return $RefParser.dereference(clonedSource, {
    resolve: { file: false, http: false, cache: cacheResolver },
  });
}

/**
 * Map every source-closed object reachable from the reporting manifest to
 * its generated Zod export and precise inline property path. The TypeScript
 * intermediary loses `additionalProperties`, so this signed JSON Schema
 * traversal is the authority. New closed references are mapped by title or
 * cause generation to fail rather than silently becoming permissive.
 */
function reportingFileManifestClosedStructures(
  manifestSource: unknown,
  documentsById: Record<string, unknown>
): ReportingFileManifestClosedStructures {
  const object = (value: unknown, name: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`reporting-file-manifest source is missing ${name}.`);
    }
    return value as Record<string, unknown>;
  };
  const schemaName = (schema: Record<string, unknown>, label: string): string => {
    if (typeof schema.title !== 'string' || !schema.title.trim()) {
      throw new Error(`reporting-file-manifest source has a closed ${label} without a title.`);
    }
    return schema.title.replace(/[^A-Za-z0-9]/g, '');
  };
  const targets = new Map<string, ReportingFileManifestStrictnessTarget>();
  const addTarget = (name: string, path: string[]): void => {
    targets.set(`${name}:${path.join('.')}`, { schemaName: name, path });
  };
  const containsClosedObject = (value: unknown, seen = new WeakSet<object>()): boolean => {
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(item => containsClosedObject(item, seen));
    const schema = value as Record<string, unknown>;
    return (
      schema.additionalProperties === false || Object.values(schema).some(item => containsClosedObject(item, seen))
    );
  };
  const collectInlineTargets = (value: unknown, name: string, path: string[]): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const schema = value as Record<string, unknown>;
    if (typeof schema.$ref === 'string') return;
    if (schema.additionalProperties === false) addTarget(name, path);
    if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === 'object' &&
      containsClosedObject(schema.additionalProperties)
    ) {
      throw new Error(
        `reporting-file-manifest source has an unsupported closed catchall at ${name}.${path.join('.') || '<root>'}.`
      );
    }
    if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
      for (const [property, child] of Object.entries(schema.properties as Record<string, unknown>)) {
        collectInlineTargets(child, name, [...path, property]);
      }
    }
    for (const [key, child] of Object.entries(schema)) {
      if (JSON_SCHEMA_STRUCTURAL_KEYS.has(key) || key === 'properties' || key === '$ref') continue;
      if (containsClosedObject(child)) {
        throw new Error(
          `reporting-file-manifest source has an unsupported closed boundary at ${name}.${[...path, key].join('.')}.`
        );
      }
    }
  };
  const visitedDocuments = new Set<string>();
  const visitDocument = (value: unknown, label: string): void => {
    const schema = object(value, label);
    if (Array.isArray(schema.oneOf)) {
      for (const [index, variant] of schema.oneOf.entries()) {
        const variantSchema = object(variant, `${label}.oneOf[${index}]`);
        collectInlineTargets(variantSchema, schemaName(variantSchema, `${label}.oneOf[${index}]`), []);
      }
    } else {
      collectInlineTargets(schema, schemaName(schema, label), []);
    }

    const visitReferences = (candidate: unknown): void => {
      if (!candidate || typeof candidate !== 'object') return;
      if (Array.isArray(candidate)) {
        candidate.forEach(visitReferences);
        return;
      }
      const node = candidate as Record<string, unknown>;
      if (typeof node.$ref === 'string') {
        const referenced = documentsById[node.$ref];
        if (!referenced) {
          throw new Error(`reporting-file-manifest source cannot resolve referenced schema ${node.$ref}.`);
        }
        if (!visitedDocuments.has(node.$ref)) {
          visitedDocuments.add(node.$ref);
          visitDocument(referenced, node.$ref);
        }
      }
      Object.values(node).forEach(visitReferences);
    };
    visitReferences(schema);
  };

  visitDocument(manifestSource, 'manifest');
  return { strictTargets: [...targets.values()] };
}

function zodObjectBase(expression: ts.Expression): ts.CallExpression | undefined {
  if (isZodObjectCall(expression)) return expression;
  if (
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    expression.expression.expression
  ) {
    return zodObjectBase(expression.expression.expression);
  }
  if (ts.isParenthesizedExpression(expression)) return zodObjectBase(expression.expression);
  return undefined;
}

/** Restore only the exact source-closed Zod objects, leaving adjacent inline extension objects loose. */
function postProcessReportingFileManifestStrictness(
  content: string,
  closedStructures: ReportingFileManifestClosedStructures
): string {
  const sourceFile = ts.createSourceFile(
    'adcp-generated-zod.ts',
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const replacements = new Map<number, { end: number; text: string }>();

  for (const { schemaName, path } of closedStructures.strictTargets) {
    const schema = findSchemaVariable(sourceFile, `${schemaName}Schema`);
    if (!schema) {
      throw new Error(`postProcessReportingFileManifestStrictness: ${schemaName}Schema was not generated.`);
    }
    const candidates = (path.length === 0 ? [schema] : collectObjectPropertyValues(schema, path))
      .map(zodObjectBase)
      .filter((candidate): candidate is ts.CallExpression => candidate !== undefined);
    if (candidates.length !== 1) {
      throw new Error(
        `postProcessReportingFileManifestStrictness: expected one Zod object at ${schemaName}Schema.${path.join('.') || '<root>'}.`
      );
    }
    const objectCall = candidates[0];
    const access = objectCall.parent;
    const call = access?.parent;
    if (
      ts.isPropertyAccessExpression(access) &&
      access.expression === objectCall &&
      ts.isCallExpression(call) &&
      call.expression === access
    ) {
      if (access.name.text === 'strict') continue;
      if (access.name.text === 'passthrough') {
        replacements.set(objectCall.end, { end: call.end, text: '.strict()' });
        continue;
      }
    }
    throw new Error(
      `postProcessReportingFileManifestStrictness: ${schemaName}Schema.${path.join('.') || '<root>'} is not a strict or passthrough Zod object.`
    );
  }

  return [...replacements.entries()]
    .sort(([left], [right]) => right - left)
    .reduce(
      (result, [start, replacement]) => result.slice(0, start) + replacement.text + result.slice(replacement.end),
      content
    );
}

/**
 * The generated response composes the root object with the loose view union
 * using `and()`. Zod's intersection does not retain the nested strict-object
 * failures through that composition, so revalidate just the source-closed
 * reporting evidence paths at the response boundary.
 */
function postProcessGetReportingStatusEvidenceStrictness(
  content: string,
  closedStructures: ReportingStatusClosedStructures
): string {
  const target = findSchemaExportExpressions(content).find(entry => entry.name === 'GetReportingStatusResponseSchema');
  if (!target) throw new Error('postProcessGetReportingStatusEvidenceStrictness: response schema was not generated.');
  const expression = content.slice(target.expressionStart, target.expressionEnd);
  if (expression.includes('// reporting evidence strictness')) return content;

  // Unknown keys are rejected only on the structures the source closes. While
  // every one is closed the emitted check is the original closed-only form.
  const everyStructureClosed = [
    closedStructures.scope,
    closedStructures.deliveryConfigGeneration,
    closedStructures.obligationCounts,
    closedStructures.pagination,
  ].every(structure => structure.allowedFields !== undefined);
  const objectLabel = everyStructureClosed
    ? 'source-closed get_reporting_status object'
    : 'get_reporting_status object';
  const allowedFieldsType = everyStructureClosed
    ? 'allowedFields: readonly string[]'
    : 'allowedFields?: readonly string[]';
  const unexpectedFieldGuard = everyStructureClosed
    ? '!structure.allowedFields.includes(field)'
    : 'structure.allowedFields !== undefined && !structure.allowedFields.includes(field)';

  const refinement = `.superRefine((value, ctx) => {
        // reporting evidence strictness
        const closedStructures = ${JSON.stringify(closedStructures)} as const;
        const addIssues = (schema: z.ZodType, candidate: unknown, path: Array<string | number>) => {
            const parsed = schema.safeParse(candidate);
            if (parsed.success) return;
            for (const issue of parsed.error.issues) {
                ctx.addIssue({ code: "custom", path: [...path, ...issue.path], message: issue.message });
            }
        };
        const addClosedObjectIssues = (
            candidate: unknown,
            path: Array<string | number>,
            structure: { ${allowedFieldsType}; requiredFields: readonly string[] }
        ) => {
            if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
                ctx.addIssue({ code: "custom", path, message: "Expected ${objectLabel}" });
                return;
            }
            const object = candidate as Record<string, unknown>;
            for (const field of Object.keys(object)) {
                if (${unexpectedFieldGuard}) {
                    ctx.addIssue({ code: "custom", path: [...path, field], message: "Unexpected field in ${objectLabel}" });
                }
            }
            for (const field of structure.requiredFields) {
                if (object[field] === undefined) {
                    ctx.addIssue({ code: "custom", path: [...path, field], message: "Required by ${objectLabel}" });
                }
            }
        };
        const response = value as Record<string, unknown>;
        if (response.coverage !== undefined) addIssues(ReportingCoverageSchema, response.coverage, ["coverage"]);
        if (Array.isArray(response.issues)) {
            response.issues.forEach((issue, index) => addIssues(ReportingStatusIssueSchema, issue, ["issues", index]));
        }
        if (response.scope !== undefined) {
            addClosedObjectIssues(response.scope, ["scope"], closedStructures.scope);
            if (response.scope && typeof response.scope === "object" && !Array.isArray(response.scope)) {
                const generations = (response.scope as Record<string, unknown>).delivery_config_generations;
                if (Array.isArray(generations)) {
                    generations.forEach((generation, index) =>
                        addClosedObjectIssues(generation, ["scope", "delivery_config_generations", index], closedStructures.deliveryConfigGeneration)
                    );
                }
            }
        }
        if (response.health === "complete") {
            const scope = response.scope;
            if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
                ctx.addIssue({ code: "custom", path: ["scope"], message: "Complete reporting health requires a closed, complete scope" });
            } else {
                const completeScope = scope as Record<string, unknown>;
                if (completeScope.scope_closed !== true) {
                    ctx.addIssue({ code: "custom", path: ["scope", "scope_closed"], message: "Complete reporting health requires scope_closed=true" });
                }
                if (completeScope.coverage_complete !== true) {
                    ctx.addIssue({ code: "custom", path: ["scope", "coverage_complete"], message: "Complete reporting health requires coverage_complete=true" });
                }
            }
            if (response.view === "periods" && response.next_expected_at !== undefined) {
                ctx.addIssue({ code: "custom", path: ["next_expected_at"], message: "Complete periods views cannot carry next_expected_at" });
            }
        }
        if (response.obligation_counts !== undefined) {
            addClosedObjectIssues(response.obligation_counts, ["obligation_counts"], closedStructures.obligationCounts);
        }
        if (response.pagination !== undefined) {
            const view = response.view;
            const requiredFields =
                view === "periods" || view === "revision"
                    ? closedStructures.paginationRequiredByView[view]
                    : closedStructures.pagination.requiredFields;
            addClosedObjectIssues(response.pagination, ["pagination"], { ...closedStructures.pagination, requiredFields });
        }
        const arrays: Array<[string, z.ZodType]> = [
            ["periods", ReportingObligationSchema],
            ["revisions", ReportingRevisionSchema],
            ["materializations", ReportingMaterializationSchema],
            ["receipts", ReportingReceiptSchema],
        ];
        for (const [field, schema] of arrays) {
            const entries = response[field];
            if (!Array.isArray(entries)) continue;
            entries.forEach((entry, index) => addIssues(schema, entry, [field, index]));
        }
        if (response.revision !== undefined) addIssues(ReportingRevisionSchema, response.revision, ["revision"]);
    })`;
  return content.slice(0, target.expressionStart) + expression + refinement + content.slice(target.expressionEnd);
}

/** Preserve JSON-Schema-only creative constraints lost in TS projection. */
function postProcessCreativeRuntimeConstraints(content: string): string {
  const schemaBlock = (schemaName: string): { start: number; end: number; block: string } => {
    const start = content.indexOf(`export const ${schemaName} = `);
    const end = content.indexOf('\n\nexport const ', start + 1);
    if (start === -1 || end === -1) {
      throw new Error(`Unable to locate generated ${schemaName} boundary.`);
    }
    return { start, end, block: content.slice(start, end) };
  };

  const identityRefinement = `.superRefine((value, ctx) => {
    const hasFormatId = value.format_id !== undefined;
    const hasFormatKind = value.format_kind !== undefined;
    if (hasFormatId === hasFormatKind) {
        ctx.addIssue({
            code: "custom",
            path: [],
            message: "creative identity requires exactly one of format_id or format_kind"
        });
    }
    if ("capability_id" in value || "capability_ref" in value) {
        ctx.addIssue({
            code: "custom",
            path: [],
            message: "creative identity does not allow capability_id or capability_ref"
        });
    }
})`;

  const preserveCreativeConstraints = (schemaName: 'CreativeAssetSchema' | 'CreativeManifestSchema'): void => {
    const schema = schemaBlock(schemaName);
    const constrainedAssets = schema.block
      // `patternProperties` is lost when json-schema-to-typescript combines it
      // with `additionalProperties: true`. Preserve validation for canonical
      // slot keys while continuing to allow forward-compatible extension keys.
      // AssetVariantSchema is declared later in the generated module, so defer
      // resolving it until parse time to avoid a top-level TDZ reference.
      .replace(
        /assets: z\.record\(z\.string\(\), (?:z\.unknown\(\)|z\.union\(\[AssetVariantSchema, z\.array\(AssetVariantSchema\)\]\))\)/,
        'assets: CreativeAssetsRuntimeSchema'
      );
    if (constrainedAssets === schema.block) {
      throw new Error(`Unable to preserve creative asset constraints on ${schemaName}.`);
    }

    const withoutLossyIdentityIntersection = constrainedAssets
      // The required/not-only identity branches project to `Record<string,
      // unknown>` aliases, making this intersection both ineffective and, when
      // a string format normalizes its output, capable of throwing Zod's
      // "Unmergable intersection" error. The refinement below preserves the
      // normative XOR directly.
      .replace(
        /\.and\(z\.union\(\[(?:V1CreativeNamedFormatReferenceSchema, V2CreativeCanonicalFormatKindSchema|NamedFormatManifestSchema, CanonicalFormatManifestSchema)\]\)\)/,
        ''
      );
    // Fully normalized named types already project as a single object and do
    // not carry this lossy intersection. Older generated inputs still do, so
    // retain the removal for compatibility without requiring it to exist.

    const strictSchema = withoutLossyIdentityIntersection.replace(/;\s*$/, `${identityRefinement};`);
    if (strictSchema === withoutLossyIdentityIntersection) {
      throw new Error(`Unable to preserve creative identity XOR on ${schemaName}.`);
    }
    content = content.slice(0, schema.start) + strictSchema + content.slice(schema.end);
  };

  preserveCreativeConstraints('CreativeAssetSchema');
  preserveCreativeConstraints('CreativeManifestSchema');

  const creativeManifest = schemaBlock('CreativeManifestSchema');
  // Keep this runtime validator distinct from the public CreativeAssetsSchema
  // that newer protocol bundles generate for the named TypeScript interface.
  const assetValueSchema = `const CreativeAssetValueSchema: z.ZodType = z.unknown().superRefine((value, ctx) => {
    const variants = Array.isArray(value) ? value : [value];
    if (variants.length === 0 || variants.some(variant => !AssetVariantSchema.safeParse(variant).success)) {
        ctx.addIssue({
            code: "custom",
            message: "creative slot must contain an asset or non-empty array of assets"
        });
    }
});

const CreativeAssetsRuntimeSchema: z.ZodType<Record<string, unknown>> = z.record(z.string(), z.unknown()).superRefine((assets, ctx) => {
    for (const [slotKey, assetValue] of Object.entries(assets)) {
        if (/^[a-z0-9_]+$/.test(slotKey) && !CreativeAssetValueSchema.safeParse(assetValue).success) {
            ctx.addIssue({
                code: "custom",
                path: [slotKey],
                message: "creative slot must contain an asset or non-empty array of assets"
            });
        }
    }
});

`;
  content = content.slice(0, creativeManifest.start) + assetValueSchema + content.slice(creativeManifest.start);

  const formatReference = schemaBlock('FormatReferenceStructuredObjectSchema');
  const strictFormatReference = formatReference.block.replace(
    'agent_url: z.string()',
    'agent_url: z.string().regex(/^[\\x21-\\x7E]+$/).regex(/^(?:[^%]|%[0-9A-Fa-f]{2})*$/).refine(adcpJsonSchemaUri, "Invalid URI")'
  );
  if (strictFormatReference === formatReference.block) {
    throw new Error('Unable to apply URI validation to FormatReferenceStructuredObjectSchema.agent_url.');
  }
  return content.slice(0, formatReference.start) + strictFormatReference + content.slice(formatReference.end);
}

/**
 * Preserve closed, declarative presentation-document constraints that cannot
 * survive the JSON Schema -> TypeScript -> Zod projection. Unlike ordinary
 * protocol payloads, placement-presentation documents deliberately forbid
 * extensions because HTML, scripts, CSS, and arbitrary style properties are
 * outside the non-executable rendering contract. Each object is strict while
 * core/placement-presentation.json closes it.
 */
function postProcessPlacementPresentationRuntimeConstraints(
  content: string,
  readSource: SourceSchemaReader = sourceSchemaAt
): string {
  const policy = (pointer: string) => sourceUnknownKeyPolicy(readSource('core/placement-presentation.json', pointer));
  const replaceSchema = (schemaName: string, replacement: string): void => {
    const start = content.indexOf(`export const ${schemaName} = `);
    const end = content.indexOf('\n\nexport const ', start + 1);
    if (start === -1 || end === -1) {
      throw new Error(`Unable to locate generated ${schemaName} boundary.`);
    }
    content = content.slice(0, start) + replacement.trim() + content.slice(end);
  };

  replaceSchema(
    'RectangleSchema',
    `export const RectangleSchema = z.object({
    x: z.number().int().min(0).max(8192),
    y: z.number().int().min(0).max(8192),
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192)
})${policy('/definitions/rectangle')};`
  );

  replaceSchema(
    'TextDecorationSchema',
    `export const TextDecorationSchema = z.object({
    kind: z.literal("text"),
    layer: LayerSchema,
    bounds: RectangleSchema,
    text: z.string().max(4096),
    text_color: ColorSchema,
    font_size: z.number().int().min(6).max(256)
})${policy('/definitions/text_decoration')};`
  );

  replaceSchema(
    'ImageDecorationSchema',
    `export const ImageDecorationSchema = z.object({
    kind: z.literal("image"),
    layer: LayerSchema,
    bounds: RectangleSchema,
    image_ref: z.object({
        uri: z.string().regex(/^https:\\/\\//).url(),
        digest: z.string().regex(/^sha256:[a-f0-9]{64}$/)
    })${policy('/definitions/image_decoration/properties/image_ref')},
    fit: z.union([z.literal("contain"), z.literal("cover"), z.literal("stretch")])
})${policy('/definitions/image_decoration')};`
  );

  replaceSchema(
    'BoxDecorationSchema',
    `export const BoxDecorationSchema = z.object({
    kind: z.literal("box"),
    layer: LayerSchema,
    bounds: RectangleSchema,
    fill_color: ColorSchema
})${policy('/definitions/box_decoration')};`
  );

  replaceSchema(
    'PlacementPresentationDocumentSchema',
    `export const PlacementPresentationDocumentSchema = z.object({
    schema_version: z.literal("1.0"),
    canvas: z.object({
        width: z.number().int().min(1).max(8192),
        height: z.number().int().min(1).max(8192),
        background_color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional()
    })${policy('/properties/canvas')},
    creative_slot: z.object({
        x: z.number().int().min(0).max(8192),
        y: z.number().int().min(0).max(8192),
        width: z.number().int().min(1).max(8192),
        height: z.number().int().min(1).max(8192),
        fit: z.union([z.literal("contain"), z.literal("cover"), z.literal("stretch")]),
        clip: z.literal(true)
    })${policy('/properties/creative_slot')},
    decorations: z.array(z.union([BoxDecorationSchema, TextDecorationSchema, ImageDecorationSchema])).max(100).optional()
})${policy('')}.superRefine((value, ctx) => {
    const fitsCanvas = (rectangle: { x: number; y: number; width: number; height: number }): boolean =>
        rectangle.x + rectangle.width <= value.canvas.width && rectangle.y + rectangle.height <= value.canvas.height;
    if (!fitsCanvas(value.creative_slot)) {
        ctx.addIssue({ code: "custom", path: ["creative_slot"], message: "creative_slot must fit within canvas" });
    }
    value.decorations?.forEach((decoration, index) => {
        if (!fitsCanvas(decoration.bounds)) {
            ctx.addIssue({ code: "custom", path: ["decorations", index, "bounds"], message: "decoration bounds must fit within canvas" });
        }
    });
});`
  );

  const constrainField = (schemaName: string, before: string, after: string): void => {
    const start = content.indexOf(`export const ${schemaName} = `);
    const end = content.indexOf('\n\nexport const ', start + 1);
    if (start === -1 || end === -1) throw new Error(`Unable to locate generated ${schemaName} boundary.`);
    const block = content.slice(start, end);
    if (block.includes(after) || block.includes(after.replace('z.number().int()', 'z.int()'))) return;
    const constrained = block.replace(before, after);
    if (constrained === block) throw new Error(`Unable to preserve numeric constraints on ${schemaName}.`);
    content = content.slice(0, start) + constrained + content.slice(end);
  };

  constrainField(
    'ImageAssetSchema',
    'file_size_bytes: z.number().optional()',
    'file_size_bytes: z.number().int().min(1).optional()'
  );
  constrainField(
    'CanonicalFormatHostedVideoSchema',
    'max_file_size_mb: z.number().min(1).optional()',
    'max_file_size_mb: z.number().int().min(1).optional()'
  );
  constrainField(
    'CanonicalFormatHostedAudioSchema',
    'max_file_size_mb: z.number().optional()',
    'max_file_size_mb: z.number().gt(0).optional()'
  );

  return content;
}

/**
 * Restore constraints from authoritative shared schemas whose JSDoc is lost
 * when ts-to-zod encounters aliases, union members, or a duplicate transitive
 * declaration before the canonical definition. Each rewrite is guarded so a
 * future schema/codegen change fails generation instead of silently weakening
 * the public validator again.
 */
function postProcessCanonicalSharedConstraints(content: string): string {
  const domainPattern = '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$';
  const signalIdPattern = '^[a-zA-Z0-9_-]+$';

  const rewrite = (schemaName: string, before: string, after: string, expectedCount = 1): void => {
    const start = content.indexOf(`export const ${schemaName} = `);
    const end = content.indexOf('\n\nexport const ', start + 1);
    if (start === -1 || end === -1) throw new Error(`Unable to locate generated ${schemaName} boundary.`);
    const block = content.slice(start, end);
    const actualCount = block.split(before).length - 1;
    if (actualCount !== expectedCount) {
      throw new Error(
        `Unable to restore canonical constraints on ${schemaName}: expected ${expectedCount} occurrence(s), found ${actualCount}.`
      );
    }
    content = content.slice(0, start) + block.split(before).join(after) + content.slice(end);
  };

  rewrite('PropertyIDSchema', 'z.string();', 'z.string().regex(/^[a-z0-9_]+$/);');
  rewrite('SignalRefSchema', 'signal_id: z.string()', `signal_id: z.string().regex(/${signalIdPattern}/)`, 3);
  rewrite(
    'SignalRefSchema',
    'data_provider_domain: z.string()',
    `data_provider_domain: z.string().regex(/${domainPattern}/)`
  );
  rewrite(
    'SignalRefSchema',
    'signal_source_url: z.string()',
    'signal_source_url: z.string().refine(adcpJsonSchemaUri, "Invalid URI")'
  );
  rewrite(
    'PaginationRequestSchema',
    'max_results: z.number().optional()',
    'max_results: z.number().int().min(1).max(100).optional()'
  );
  rewrite(
    'DeliveryForecastSchema',
    'measurement_source: z.string().optional()',
    'measurement_source: z.string().max(64).regex(/^[a-z0-9_]+$/).optional()'
  );
  rewrite(
    'DeliveryForecastSchema',
    'generated_at: z.string().optional()',
    'generated_at: z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time").optional()'
  );
  rewrite(
    'DeliveryForecastSchema',
    'valid_until: z.string().optional()',
    'valid_until: z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time").optional()'
  );

  for (const [schemaName, optional] of [
    ['PlacementReferenceSchema', true],
    ['IndicatorScopeSchema', false],
    ['CollectionSelectorSchema', false],
    ['PropertyReferenceSchema', false],
  ] as const) {
    const suffix = optional ? '.optional()' : '';
    rewrite(
      schemaName,
      `publisher_domain: z.string()${suffix}`,
      `publisher_domain: z.string().regex(/${domainPattern}/)${suffix}`
    );
  }

  return content;
}

/** Zod calls that hold other schemas, and what each adds to the path of what it holds. */
const ZOD_CHILD_PATH: Readonly<Record<string, string>> = {
  object: '',
  extend: '',
  merge: '',
  and: '',
  or: '',
  union: '',
  intersection: '',
  array: '/[]',
  nonemptyArray: '/[]',
  record: '/*',
  catchall: '/*',
};

/** The call a Zod method chain starts from: `string` for `z.string().min(1).optional()`. */
function zodBase(expression: ts.Expression): { method?: string; call?: ts.CallExpression } {
  let node = expression;
  while (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isParenthesizedExpression(node)) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'z'
    ) {
      return { method: node.expression.name.text, call: node };
    }
    node = node.expression;
  }
  return {};
}

type CanonicalPrimitiveConstraints = {
  integer?: true;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  dateTime?: true;
  uri?: true;
};

/**
 * Reconcile primitive constraints from the canonical JSON Schema documents
 * after every structural Zod rewrite has run. The TypeScript intermediary can
 * lose JSDoc when a transitive occurrence wins first-definition ownership;
 * this pass makes the canonical document authoritative without relying on a
 * growing allowlist of field names. Titled nested schemas are reconciled
 * against their own generated blocks rather than only against the root
 * document's block. Array cardinality is reconciled separately by
 * `postProcessArrayMaxItems`.
 *
 * Constraints are applied by property name when every occurrence of that name
 * inside the canonical document has the same constraint set, and by the path of
 * the property when the document uses the name for more than one thing. A path
 * whose union arms disagree is left alone rather than given a constraint one arm
 * doesn't have. Defaults are not materialized, and array cardinality is handled
 * by the dedicated source-aware pass.
 */
export function postProcessCanonicalPrimitiveConstraints(content: string): string {
  const cacheRoot = path.join(__dirname, '../schemas/cache/latest');
  const schemaFiles: string[] = [];
  const excludedSchemaDirectories = new Set(['bundled', 'mcp', 'tmp']);
  const visitDirectory = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      // Bundled documents and transport projections repeat canonical titles
      // after dereferencing or adapting them. Treating those copies as
      // additional authorities can add transport-only constraints to the
      // modular public schema that owns the generated Zod block.
      if (entry.isDirectory() && excludedSchemaDirectories.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visitDirectory(absolute);
      else if (entry.isFile() && entry.name.endsWith('.json')) schemaFiles.push(absolute);
    }
  };
  visitDirectory(cacheRoot);

  const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const constraintsFor = (source: Record<string, unknown>): CanonicalPrimitiveConstraints => {
    const schema = inlineSharedScalarRefs(source) as Record<string, unknown>;
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const includes = (type: string): boolean => types.includes(type);
    const constraints: CanonicalPrimitiveConstraints = {};
    if (includes('integer')) constraints.integer = true;
    if (includes('integer') || includes('number')) {
      for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'] as const) {
        if (typeof schema[key] === 'number' && Number.isFinite(schema[key])) constraints[key] = schema[key];
      }
    }
    if (includes('string')) {
      if (typeof schema.minLength === 'number' && Number.isInteger(schema.minLength)) {
        constraints.minLength = schema.minLength;
      }
      if (typeof schema.maxLength === 'number' && Number.isInteger(schema.maxLength)) {
        constraints.maxLength = schema.maxLength;
      }
      if (typeof schema.pattern === 'string') constraints.pattern = schema.pattern;
      if (schema.format === 'date-time') constraints.dateTime = true;
      if (schema.format === 'uri') constraints.uri = true;
    }
    return constraints;
  };
  const envelopeProperties = (file: string): Record<string, Record<string, unknown>> => {
    const schema = JSON.parse(readFileSync(path.join(cacheRoot, 'core', file), 'utf8')) as Record<string, unknown>;
    if (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
      throw new Error(`Canonical ${file} properties are unavailable`);
    }
    return schema.properties as Record<string, Record<string, unknown>>;
  };
  const versionEnvelopeProperties = envelopeProperties('version-envelope.json');
  const protocolEnvelopeProperties = envelopeProperties('protocol-envelope.json');
  // AdCP 3.3.0-beta.3 (adcp#8547) names shared primitives in their own core files
  // (`task_id` is core/task-id.json) and composes envelopes inside envelopes (the
  // protocol envelope composes the version envelope; task-submitted carries
  // `task_id`). Follow a `$ref` to a core document so its constraints still apply.
  const coreDocuments = new Map<string, Record<string, unknown> | null>();
  const coreDocument = (ref: unknown): Record<string, unknown> | null => {
    if (typeof ref !== 'string') return null;
    const match = /\/core\/([a-z0-9-]+\.json)$/.exec(ref);
    if (!match) return null;
    const file = match[1]!;
    if (!coreDocuments.has(file)) {
      const absolute = path.join(cacheRoot, 'core', file);
      coreDocuments.set(
        file,
        existsSync(absolute) ? (JSON.parse(readFileSync(absolute, 'utf8')) as Record<string, unknown>) : null
      );
    }
    return coreDocuments.get(file) ?? null;
  };
  const primitive = (schema: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    if (!schema || typeof schema.$ref !== 'string') return schema;
    const target = coreDocument(schema.$ref);
    return target && (target.type === 'string' || target.type === 'number' || target.type === 'integer')
      ? target
      : schema;
  };
  const taskSubmittedProperties = (() => {
    const target = coreDocument('/core/task-submitted.json');
    return (target?.properties ?? {}) as Record<string, Record<string, unknown>>;
  })();

  const constrainExpression = (expression: string, constraints: CanonicalPrimitiveConstraints): string => {
    let result = expression;
    if (result.includes('z.number()')) {
      let suffix = '';
      if (constraints.integer && !/z\.(?:number\(\)\.int|int)\(\)/.test(result)) suffix += '.int()';
      if (
        constraints.minimum !== undefined &&
        !result.includes(`.min(${constraints.minimum})`) &&
        !result.includes(`.gte(${constraints.minimum})`)
      ) {
        suffix += `.gte(${constraints.minimum})`;
      }
      if (
        constraints.maximum !== undefined &&
        !result.includes(`.max(${constraints.maximum})`) &&
        !result.includes(`.lte(${constraints.maximum})`)
      ) {
        suffix += `.lte(${constraints.maximum})`;
      }
      if (constraints.exclusiveMinimum !== undefined && !result.includes(`.gt(${constraints.exclusiveMinimum})`)) {
        suffix += `.gt(${constraints.exclusiveMinimum})`;
      }
      if (constraints.exclusiveMaximum !== undefined && !result.includes(`.lt(${constraints.exclusiveMaximum})`)) {
        suffix += `.lt(${constraints.exclusiveMaximum})`;
      }
      if (constraints.multipleOf !== undefined && !result.includes(`.multipleOf(${constraints.multipleOf})`)) {
        suffix += `.multipleOf(${constraints.multipleOf})`;
      }
      if (suffix) result = result.replace('z.number()', `z.number()${suffix}`);
    }
    if (result.includes('z.string()')) {
      let suffix = '';
      if (constraints.minLength !== undefined && !result.includes(`.min(${constraints.minLength})`)) {
        suffix += `.min(${constraints.minLength})`;
      }
      if (constraints.maxLength !== undefined && !result.includes(`.max(${constraints.maxLength})`)) {
        suffix += `.max(${constraints.maxLength})`;
      }
      if (constraints.pattern !== undefined && !result.includes('.regex(')) {
        suffix += `.regex(new RegExp(${JSON.stringify(constraints.pattern)}))`;
      }
      if (constraints.dateTime && !result.includes('adcpJsonSchemaDateTime')) {
        suffix += '.refine(adcpJsonSchemaDateTime, "Invalid date-time")';
      }
      if (constraints.uri && !result.includes('adcpJsonSchemaUri')) {
        suffix += '.refine(adcpJsonSchemaUri, "Invalid URI")';
      }
      if (suffix) result = result.replace('z.string()', `z.string()${suffix}`);
    }
    return result;
  };

  /**
   * The constraints of every property called one of `names`, by its path from
   * the root of `schema`: `/colors/primary`, with `[]` for a list item and `*`
   * for a key the schema doesn't name.
   *
   * What the schema always declares at a path holds, whatever a conditional or
   * a union arm adds there. A path declared only in arms is left out when they
   * disagree, and so is one on which two copies of a titled schema disagree.
   */
  const constraintsByPath = (
    schema: unknown,
    names: ReadonlySet<string>
  ): Map<string, CanonicalPrimitiveConstraints> => {
    const agreed = new Map<string, CanonicalPrimitiveConstraints | null>();
    const agree = (
      into: Map<string, CanonicalPrimitiveConstraints | null>,
      path: string,
      constraints: CanonicalPrimitiveConstraints | null
    ): void => {
      const known = into.get(path);
      into.set(path, known === undefined || isDeepStrictEqual(known, constraints) ? constraints : null);
    };
    for (const copy of Array.isArray(schema) ? schema : [schema]) {
      const always = new Map<string, CanonicalPrimitiveConstraints>();
      const inArms = new Map<string, CanonicalPrimitiveConstraints | null>();
      const visit = (value: unknown, at: string, inArm: boolean, open: readonly string[]): void => {
        if (Array.isArray(value)) {
          for (const member of value) visit(member, at, inArm, open);
          return;
        }
        if (!value || typeof value !== 'object') return;
        const node = value as Record<string, unknown>;
        // The TypeScript hop writes out a document's own definitions where they are used.
        const local = typeof node.$ref === 'string' ? /^#\/(\$defs|definitions)\/([^/]+)$/.exec(node.$ref) : null;
        if (local && !open.includes(node.$ref as string)) {
          const definitions = (copy as Record<string, Record<string, unknown> | undefined>)[local[1]!];
          visit(definitions?.[local[2]!], at, inArm, [...open, node.$ref as string]);
        }
        for (const [name, property] of Object.entries((node.properties ?? {}) as Record<string, unknown>)) {
          if (!property || typeof property !== 'object' || Array.isArray(property)) continue;
          const path = `${at}/${name}`;
          if (names.has(name)) {
            const constraints = constraintsFor(primitive(property as Record<string, unknown>)!);
            if (inArm) agree(inArms, path, constraints);
            else always.set(path, { ...always.get(path), ...constraints });
          }
          visit(property, path, inArm, open);
        }
        visit(node.items, `${at}/[]`, inArm, open);
        visit(node.additionalProperties, `${at}/*`, inArm, open);
        visit(Object.values((node.patternProperties ?? {}) as Record<string, unknown>), `${at}/*`, inArm, open);
        visit(node.allOf, at, inArm, open);
        for (const keyword of ['anyOf', 'oneOf', 'then', 'else']) visit(node[keyword], at, true, open);
      };
      visit(copy, '', false, []);
      for (const path of new Set([...always.keys(), ...inArms.keys()])) {
        agree(agreed, path, always.get(path) ?? inArms.get(path) ?? null);
      }
    }
    return new Map([...agreed].filter((entry): entry is [string, CanonicalPrimitiveConstraints] => entry[1] !== null));
  };

  /** Apply `byPath` to the properties called one of `names` in one generated schema. */
  const constrainPropertiesByPath = (
    block: string,
    names: ReadonlySet<string>,
    byPath: ReadonlyMap<string, CanonicalPrimitiveConstraints>
  ): string => {
    const source = ts.createSourceFile('block.ts', block, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const edits: Array<{ start: number; end: number; text: string }> = [];
    const constrain = (value: ts.Expression, constraints: CanonicalPrimitiveConstraints): void => {
      const { method, call } = zodBase(value);
      if (method === 'union') {
        // `type: ['string', 'null']` and a number with named values are unions of one constrained type.
        const members = call?.arguments[0];
        if (members && ts.isArrayLiteralExpression(members)) {
          for (const member of members.elements) constrain(member, constraints);
        }
        return;
      }
      if (method !== 'string' && method !== 'number') return;
      const text = value.getText(source);
      const constrained = constrainExpression(text, constraints);
      if (constrained !== text) edits.push({ start: value.getStart(source), end: value.getEnd(), text: constrained });
    };
    const visit = (expression: ts.Expression, at: string): void => {
      for (let node: ts.Expression = expression; ; ) {
        if (ts.isParenthesizedExpression(node)) node = node.expression;
        else if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(source);
          const child = ZOD_CHILD_PATH[method];
          if (child !== undefined) {
            const members = method === 'record' ? node.arguments.slice(1) : node.arguments.slice(0, 1);
            for (const member of members) {
              if (ts.isArrayLiteralExpression(member)) member.elements.forEach(element => visit(element, at + child));
              else if (!ts.isObjectLiteralExpression(member)) visit(member, at + child);
              else {
                for (const property of member.properties) {
                  if (!ts.isPropertyAssignment(property)) continue;
                  const name = propertyNameText(property.name);
                  if (name === undefined) continue;
                  const path = `${at}/${name}`;
                  const constraints = names.has(name) ? byPath.get(path) : undefined;
                  if (constraints) constrain(property.initializer, constraints);
                  visit(property.initializer, path);
                }
              }
            }
          }
          if (!ts.isPropertyAccessExpression(callee)) return;
          node = callee.expression;
        } else if (ts.isPropertyAccessExpression(node)) node = node.expression;
        else return;
      }
    };
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const { initializer } of statement.declarationList.declarations) if (initializer) visit(initializer, '');
    }
    for (const { start, end, text } of edits.sort((left, right) => right.start - left.start)) {
      block = block.slice(0, start) + text + block.slice(end);
    }
    return block;
  };

  const generatedSchemaNames = new Set([...content.matchAll(/^export const (\w+)Schema\b/gm)].map(match => match[1]));
  const generatedSchemaName = (schema: Record<string, unknown>): string | undefined => {
    const rawSchemaName = typeof schema.title === 'string' ? schema.title.replace(/[^A-Za-z0-9]/g, '') : '';
    return [rawSchemaName, rawSchemaName && rawSchemaName[0].toUpperCase() + rawSchemaName.slice(1)].find(
      candidate => candidate && generatedSchemaNames.has(candidate)
    );
  };

  const titledSchemas = (value: unknown): Array<{ schemaName: string; schema: Record<string, unknown> }> => {
    const result: Array<{ schemaName: string; schema: Record<string, unknown> }> = [];
    const visit = (candidate: unknown): void => {
      if (Array.isArray(candidate)) {
        for (const member of candidate) visit(member);
        return;
      }
      if (!candidate || typeof candidate !== 'object') return;
      const schema = candidate as Record<string, unknown>;
      const schemaName = generatedSchemaName(schema);
      if (schemaName) result.push({ schemaName, schema });
      for (const child of Object.values(schema)) visit(child);
    };
    visit(value);
    return result;
  };

  const reconcileSchema = (schemaName: string, schema: unknown): void => {
    const exportStart = content.indexOf(`export const ${schemaName}Schema`);
    if (exportStart < 0) return;
    const exportEndCandidate = content.indexOf('\n\nexport const ', exportStart + 1);
    const exportEnd = exportEndCandidate < 0 ? content.length : exportEndCandidate;
    let block = content.slice(exportStart, exportEnd);

    const rootConstraintsBySignature = new Map<string, CanonicalPrimitiveConstraints>();
    for (const candidate of Array.isArray(schema) ? schema : [schema]) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
      const constraints = constraintsFor(candidate as Record<string, unknown>);
      rootConstraintsBySignature.set(JSON.stringify(constraints), constraints);
    }
    const rootConstraints =
      rootConstraintsBySignature.size === 1
        ? (rootConstraintsBySignature.values().next().value as CanonicalPrimitiveConstraints)
        : undefined;
    if (rootConstraints && Object.keys(rootConstraints).length > 0) {
      const rootExpression = new RegExp(`^(export const ${schemaName}Schema(?:[^=]*)= )([^;\\n]+);$`, 'm');
      block = block.replace(rootExpression, (_line, prefix: string, expression: string) => {
        return `${prefix}${constrainExpression(expression, rootConstraints)};`;
      });
    }

    const occurrences = new Map<string, Map<string, CanonicalPrimitiveConstraints>>();
    const references = new Set<string>();
    const visitSchema = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const member of value) visitSchema(member);
        return;
      }
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (typeof node.$ref === 'string') references.add(node.$ref);
      if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
        for (const [propertyName, propertySchema] of Object.entries(node.properties)) {
          if (!propertySchema || typeof propertySchema !== 'object' || Array.isArray(propertySchema)) continue;
          const constraints = constraintsFor(primitive(propertySchema as Record<string, unknown>)!);
          const signature = JSON.stringify(constraints);
          const bySignature = occurrences.get(propertyName) ?? new Map<string, CanonicalPrimitiveConstraints>();
          bySignature.set(signature, constraints);
          occurrences.set(propertyName, bySignature);
          visitSchema(propertySchema);
        }
      }
      for (const [key, child] of Object.entries(node)) {
        if (key !== 'properties') visitSchema(child);
      }
    };
    visitSchema(schema);

    const constrainProperty = (
      propertyName: string,
      constraints: CanonicalPrimitiveConstraints,
      options: { topLevel?: boolean } = {}
    ): void => {
      if (Object.keys(constraints).length === 0) return;
      const escapedName = escapeRegExp(propertyName);
      // topLevel: only the block's own root properties (four-space indent), never a nested
      // field that reuses the name with its own contract.
      const indent = options.topLevel ? '( {4})' : '(\\s*)';
      const propertyLine = new RegExp(`^${indent}(?:${escapedName}|${JSON.stringify(propertyName)}): ([^\\n]+)$`, 'gm');
      block = block.replace(propertyLine, (line, indent: string, expression: string) => {
        return `${indent}${line.slice(indent.length, line.length - expression.length)}${constrainExpression(expression, constraints)}`;
      });
    };

    const reusedNames = new Set<string>();
    for (const [propertyName, bySignature] of occurrences) {
      if (bySignature.size === 1) {
        constrainProperty(propertyName, bySignature.values().next().value as CanonicalPrimitiveConstraints);
      } else {
        reusedNames.add(propertyName);
      }
    }
    // A name alone does not say which constraints apply when the schema declares
    // it in several places with different ones: `colors.primary` is a hex string
    // and `fonts.primary` a font. Those properties are matched by their path.
    if (reusedNames.size > 0) {
      block = constrainPropertiesByPath(block, reusedNames, constraintsByPath(schema, reusedNames));
    }
    // allOf/$ref inheritance disappears in the JSON Schema -> TypeScript
    // intermediary. Restore only the fields from the exact canonical envelope
    // a titled schema references; this avoids globally constraining unrelated
    // properties that happen to reuse names such as `adcp_version`.
    // Envelopes compose envelopes, so follow each referenced core document's own
    // allOf references (protocol envelope -> version envelope).
    const pending = [...references];
    while (pending.length > 0) {
      const target = coreDocument(pending.pop());
      for (const member of Array.isArray(target?.allOf) ? (target!.allOf as Array<Record<string, unknown>>) : []) {
        if (typeof member?.$ref === 'string' && !references.has(member.$ref)) {
          references.add(member.$ref);
          pending.push(member.$ref);
        }
      }
    }
    const inherits = (file: string): boolean => [...references].some(ref => ref.endsWith(`/core/${file}`));
    if (inherits('version-envelope.json')) {
      for (const propertyName of ['adcp_version', 'adcp_major_version']) {
        constrainProperty(propertyName, constraintsFor(versionEnvelopeProperties[propertyName]!));
      }
    }
    if (inherits('protocol-envelope.json')) {
      for (const propertyName of ['timestamp', 'governance_context']) {
        constrainProperty(propertyName, constraintsFor(protocolEnvelopeProperties[propertyName]!));
      }
      for (const propertyName of ['task_id', 'message']) {
        const property = primitive(protocolEnvelopeProperties[propertyName]);
        if (property) constrainProperty(propertyName, constraintsFor(property), { topLevel: true });
      }
    }
    if (inherits('task-submitted.json')) {
      const property = primitive(taskSubmittedProperties.task_id);
      if (property) constrainProperty('task_id', constraintsFor(property), { topLevel: true });
    }

    content = content.slice(0, exportStart) + block + content.slice(exportEnd);
  };

  const schemasByName = new Map<string, unknown[]>();
  for (const schemaFile of schemaFiles.sort()) {
    const schema = JSON.parse(readFileSync(schemaFile, 'utf8')) as Record<string, unknown>;
    for (const titled of titledSchemas(schema)) {
      const schemas = schemasByName.get(titled.schemaName) ?? [];
      schemas.push(titled.schema);
      schemasByName.set(titled.schemaName, schemas);
    }
  }
  // Reconcile each generated block exactly once. Applying repeated titled
  // copies sequentially lets a later, less-constrained transport projection
  // erase constraints restored from the canonical owner. Combining every
  // occurrence first makes the existing unanimity rule conservative: only a
  // constraint shared by all copies can alter the generated block.
  for (const [schemaName, schemas] of [...schemasByName].sort(([left], [right]) => left.localeCompare(right))) {
    reconcileSchema(schemaName, schemas);
  }
  return content;
}

/** Restore goal target bounds from the owning schema. Other titled copies of
 * these goals omit the bound, so the general unanimity pass leaves it out. */
function postProcessOptimizationGoalTargetBounds(content: string): string {
  for (const [file, schemaName] of [
    ['optimization-goal.json', 'OptimizationGoal'],
    ['canonical-optimization-goal.json', 'CanonicalOptimizationGoal'],
  ] as const) {
    const source = JSON.parse(
      readFileSync(path.join(__dirname, '../schemas/cache/latest/core', file), 'utf8')
    ) as Record<string, unknown>;
    const arms = source.oneOf;
    if (!Array.isArray(arms)) throw new Error(`${file}: expected oneOf goal arms`);
    let boundedTargets = 0;
    for (const arm of arms) {
      const target = arm?.properties?.target;
      if (!target) continue;
      for (const variant of Array.isArray(target.oneOf) ? target.oneOf : [target]) {
        const value = variant?.properties?.value;
        if (!value) continue;
        if (value.type !== 'number' || value.exclusiveMinimum !== 0) {
          throw new Error(`${file}: unsupported target.value bound`);
        }
        boundedTargets++;
      }
    }
    const start = content.indexOf(`export const ${schemaName}Schema`);
    if (start < 0) throw new Error(`${schemaName}Schema is missing`);
    const next = content.indexOf('\n\nexport const ', start + 1);
    const end = next < 0 ? content.length : next;
    const block = content.slice(start, end);
    const occurrences = [...block.matchAll(/\bvalue: z\.number\(\)(?:\.gt\(0\))?/g)].length;
    if (occurrences !== boundedTargets) {
      throw new Error(`${schemaName}Schema has ${occurrences} target values; expected ${boundedTargets}`);
    }
    const bounded = block.replace(/\bvalue: z\.number\(\)(?!\.gt\(0\))/g, 'value: z.number().gt(0)');
    content = content.slice(0, start) + bounded + content.slice(end);
  }
  return content;
}

/** Draft-07 goal conditionals disappear in the TypeScript intermediary. */
function postProcessOptimizationGoalConditionals(content: string): string {
  for (const [file, schemaName] of [
    ['optimization-goal.json', 'OptimizationGoal'],
    ['canonical-optimization-goal.json', 'CanonicalOptimizationGoal'],
  ] as const) {
    const source = JSON.parse(
      readFileSync(path.join(__dirname, '../schemas/cache/latest/core', file), 'utf8')
    ) as Record<string, any>;
    const metricArm = source.oneOf?.find((arm: any) => arm.properties?.kind?.const === 'metric');
    const targetProperties: Record<string, unknown> = { value: { maximum: 1 } };
    if (schemaName === 'OptimizationGoal') targetProperties.kind = { const: 'threshold_rate' };
    const expected = [
      {
        if: { properties: { metric: { const: 'viewable_rate' } }, required: ['metric'] },
        then: { required: ['standard'], properties: { target: { properties: targetProperties } } },
      },
      {
        if: { properties: { metric: { enum: ['viewable_rate', 'viewed_seconds'] } }, required: ['metric'] },
        else: { not: { anyOf: [{ required: ['standard'] }, { required: ['vendor'] }] } },
      },
    ];
    if (!metricArm || !isDeepStrictEqual(metricArm.allOf, expected)) {
      throw new Error(`${file}: unsupported metric goal conditionals`);
    }
    const start = content.indexOf(`export const ${schemaName}Schema`);
    const next = content.indexOf('\n\nexport const ', start + 1);
    if (start < 0 || next < 0) throw new Error(`${schemaName}Schema block is missing`);
    const block = content.slice(start, next);
    if (!block.endsWith(';') || block.includes('.superRefine(')) {
      throw new Error(`${schemaName}Schema has an unexpected generated shape`);
    }
    const refinement = `.superRefine((goal, ctx) => {
    if (goal.kind !== "metric") return;
    if (goal.metric === "viewable_rate") {
        if (goal.standard == null) ctx.addIssue({ code: "custom", path: ["standard"], message: "viewable_rate requires standard" });
        if (goal.target != null) {
            if (goal.target.kind !== "threshold_rate") ctx.addIssue({ code: "custom", path: ["target", "kind"], message: "viewable_rate requires threshold_rate target" });
            if (goal.target.value > 1) ctx.addIssue({ code: "custom", path: ["target", "value"], message: "viewable_rate target must be at most 1" });
        }
    } else if (goal.metric !== "viewed_seconds") {
        if (goal.standard !== undefined) ctx.addIssue({ code: "custom", path: ["standard"], message: "standard is only allowed for viewability metrics" });
        if (goal.vendor !== undefined) ctx.addIssue({ code: "custom", path: ["vendor"], message: "vendor is only allowed for viewability metrics" });
    }
})`;
    content = content.slice(0, start) + block.slice(0, -1) + refinement + ';' + content.slice(next);
  }
  return content;
}

/**
 * Preserve the audio-VAST constraints that cannot survive the JSON Schema ->
 * TypeScript intermediary. The source schema uses a root `not.anyOf` for the
 * singular/plural VAST-version XOR and audio-only MediaFile requirements, while
 * the duration bounds live on the array's item schema. Guard the authoritative
 * shape before refining the generated validator so a protocol change cannot be
 * silently accepted under stale hand-written assumptions.
 */
function postProcessCanonicalVastAudioConstraints(content: string): string {
  const source = JSON.parse(
    readFileSync(path.join(__dirname, '../schemas/cache/latest/formats/canonical/audio_vast.json'), 'utf8')
  ) as Record<string, unknown>;
  const requireRecord = (value: unknown, label: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`postProcessCanonicalVastAudioConstraints: canonical ${label} is missing.`);
    }
    return value as Record<string, unknown>;
  };
  const requireExact = (actual: unknown, expected: unknown, label: string): void => {
    if (!isDeepStrictEqual(actual, expected)) {
      throw new Error(`postProcessCanonicalVastAudioConstraints: canonical ${label} changed.`);
    }
  };

  const properties = requireRecord(source.properties, 'properties');
  const durationRange = requireRecord(properties.duration_ms_range, 'duration_ms_range');
  requireExact(
    {
      type: durationRange.type,
      items: durationRange.items,
      minItems: durationRange.minItems,
      maxItems: durationRange.maxItems,
    },
    {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
      minItems: 2,
      maxItems: 2,
    },
    'duration_ms_range constraints'
  );
  requireExact(
    requireRecord(source.not, 'not').anyOf,
    [
      { required: ['vast_version', 'vast_versions'] },
      {
        properties: {
          media_file_requirements: {
            properties: {
              mime_types: {
                contains: { not: { pattern: '^[Aa][Uu][Dd][Ii][Oo]/' } },
              },
            },
            required: ['mime_types'],
          },
        },
        required: ['media_file_requirements'],
      },
      {
        properties: {
          media_file_requirements: {
            anyOf: [
              { required: ['min_width'] },
              { required: ['max_width'] },
              { required: ['min_height'] },
              { required: ['max_height'] },
            ],
          },
        },
        required: ['media_file_requirements'],
      },
    ],
    'not.anyOf exclusions'
  );

  const schemaName = 'CanonicalFormatVASTAudioSchema';
  const start = content.indexOf(`export const ${schemaName} = `);
  if (start < 0) throw new Error(`postProcessCanonicalVastAudioConstraints: ${schemaName} not found.`);
  const endCandidate = content.indexOf('\n\nexport const ', start + 1);
  const end = endCandidate < 0 ? content.length : endCandidate;
  let block = content.slice(start, end);
  const unconstrainedDuration = 'duration_ms_range: z.array(z.number()).optional()';
  const maxConstrainedDuration = 'duration_ms_range: z.array(z.number()).max(2).optional()';
  const constrainedDuration = 'duration_ms_range: z.array(z.number().int().min(0)).length(2).optional()';
  if (!block.includes(constrainedDuration)) {
    const occurrences =
      block.split(unconstrainedDuration).length - 1 + (block.split(maxConstrainedDuration).length - 1);
    if (occurrences !== 1) {
      throw new Error(
        `postProcessCanonicalVastAudioConstraints: expected one unconstrained duration_ms_range, found ${occurrences}.`
      );
    }
    block = block
      .replace(unconstrainedDuration, constrainedDuration)
      .replace(maxConstrainedDuration, constrainedDuration);
  }

  const refinementMarker = 'audio VAST declarations cannot combine vast_version and vast_versions';
  if (!block.includes(refinementMarker)) {
    const refinement = `.superRefine((value, ctx) => {
    if (value.vast_version !== undefined && value.vast_versions !== undefined) {
        ctx.addIssue({
            code: "custom",
            path: [],
            message: "${refinementMarker}"
        });
    }
    const requirements = value.media_file_requirements;
    requirements?.mime_types?.forEach((mimeType, index) => {
        if (!/^audio\\//i.test(mimeType)) {
            ctx.addIssue({
                code: "custom",
                path: ["media_file_requirements", "mime_types", index],
                message: "audio VAST media MIME types must use the audio/* family"
            });
        }
    });
    for (const dimension of ["min_width", "max_width", "min_height", "max_height"] as const) {
        if (requirements?.[dimension] !== undefined) {
            ctx.addIssue({
                code: "custom",
                path: ["media_file_requirements", dimension],
                message: "audio VAST media requirements cannot declare visual dimensions"
            });
        }
    }
})`;
    const refined = block.replace(/;\s*$/, `${refinement};`);
    if (refined === block) {
      throw new Error(`postProcessCanonicalVastAudioConstraints: unable to append ${schemaName} refinement.`);
    }
    block = refined;
  }

  return content.slice(0, start) + block + content.slice(end);
}

/**
 * Preserve constraints that live inside pricing union branches or a titled
 * nested definition. Those locations are not visible to the generic
 * property reconciliation above, so guard the exact canonical constraints
 * before applying the corresponding generated Zod refinements.
 */
function postProcessPricingOptionConstraints(content: string): string {
  const readCanonical = (fileName: string): Record<string, unknown> =>
    JSON.parse(
      readFileSync(path.join(__dirname, `../schemas/cache/latest/pricing-options/${fileName}`), 'utf8')
    ) as Record<string, unknown>;
  const requireRecord = (value: unknown, label: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`postProcessPricingOptionConstraints: canonical ${label} is missing.`);
    }
    return value as Record<string, unknown>;
  };
  const requireConstraint = (
    schema: Record<string, unknown>,
    label: string,
    expected: Record<string, string | number>
  ): void => {
    for (const [key, value] of Object.entries(expected)) {
      if (schema[key] !== value) {
        throw new Error(
          `postProcessPricingOptionConstraints: canonical ${label}.${key} changed; expected ${JSON.stringify(value)}.`
        );
      }
    }
  };
  const replaceInSchema = (schemaName: string, before: string, after: string): void => {
    const start = content.indexOf(`export const ${schemaName}Schema = `);
    if (start < 0) throw new Error(`postProcessPricingOptionConstraints: ${schemaName}Schema not found.`);
    const endCandidate = content.indexOf('\n\nexport const ', start + 1);
    const end = endCandidate < 0 ? content.length : endCandidate;
    const block = content.slice(start, end);
    const alreadyConstrained = block.indexOf(after);
    if (alreadyConstrained >= 0) {
      if (block.indexOf(after, alreadyConstrained + after.length) >= 0) {
        throw new Error(
          `postProcessPricingOptionConstraints: expected exactly one ${JSON.stringify(after)} in ${schemaName}Schema.`
        );
      }
      return;
    }
    const first = block.indexOf(before);
    if (first < 0) {
      // zod-from-ts may already project a canonical numeric constraint with
      // a different fluent spelling/order (for example `.min(1).int()`).
      // The canonical guard above remains authoritative; accept one native
      // projection instead of coupling this compatibility pass to its text.
      const property = before.slice(0, before.indexOf(':') + 1);
      const propertyMatches = block.split(property).length - 1;
      if (propertyMatches === 1) return;
    }
    if (first < 0 || block.indexOf(before, first + before.length) >= 0) {
      throw new Error(
        `postProcessPricingOptionConstraints: expected exactly one ${JSON.stringify(before)} in ${schemaName}Schema.`
      );
    }
    content = content.slice(0, start) + block.replace(before, after) + content.slice(end);
  };

  const cpv = readCanonical('cpv-option.json');
  const cpvProperties = requireRecord(cpv.properties, 'CPV properties');
  const parameters = requireRecord(cpvProperties.parameters, 'CPV parameters');
  const parameterProperties = requireRecord(parameters.properties, 'CPV parameter properties');
  const viewThreshold = requireRecord(parameterProperties.view_threshold, 'CPV view_threshold');
  const thresholdBranches = viewThreshold.oneOf;
  if (!Array.isArray(thresholdBranches) || thresholdBranches.length !== 2) {
    throw new Error('postProcessPricingOptionConstraints: canonical CPV view_threshold branches changed.');
  }
  const numericThreshold = requireRecord(thresholdBranches[0], 'CPV numeric view_threshold');
  requireConstraint(numericThreshold, 'CPV numeric view_threshold', { type: 'number', minimum: 0, maximum: 1 });
  const durationBranch = requireRecord(thresholdBranches[1], 'CPV duration view_threshold');
  const durationProperties = requireRecord(durationBranch.properties, 'CPV duration properties');
  const durationSeconds = requireRecord(durationProperties.duration_seconds, 'CPV duration_seconds');
  requireConstraint(durationSeconds, 'CPV duration_seconds', { type: 'integer', minimum: 1 });
  replaceInSchema(
    'CPVPricingOption',
    'view_threshold: z.union([z.number(),',
    'view_threshold: z.union([z.number().gte(0).lte(1),'
  );
  replaceInSchema('CPVPricingOption', 'duration_seconds: z.number()', 'duration_seconds: z.number().int().gte(1)');

  const flatRate = readCanonical('flat-rate-option.json');
  let doohParameters: Record<string, unknown> | undefined;
  const findDoohParameters = (value: unknown): void => {
    if (doohParameters || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(findDoohParameters);
      return;
    }
    const node = value as Record<string, unknown>;
    if (node.title === 'DoohParameters') {
      doohParameters = node;
      return;
    }
    Object.values(node).forEach(findDoohParameters);
  };
  findDoohParameters(flatRate);
  const doohProperties = requireRecord(requireRecord(doohParameters, 'DoohParameters').properties, 'DOOH properties');
  const doohConstraints: Array<[string, Record<string, string | number>, string]> = [
    ['sov_percentage', { type: 'number', minimum: 0, maximum: 100 }, '.gte(0).lte(100)'],
    ['loop_duration_seconds', { type: 'integer', minimum: 1 }, '.int().gte(1)'],
    ['min_plays_per_hour', { type: 'integer', minimum: 1 }, '.int().gte(1)'],
    ['duration_hours', { type: 'number', minimum: 0 }, '.gte(0)'],
    ['estimated_impressions', { type: 'integer', minimum: 0 }, '.int().gte(0)'],
  ];
  for (const [propertyName, expected, suffix] of doohConstraints) {
    requireConstraint(
      requireRecord(doohProperties[propertyName], `DOOH ${propertyName}`),
      `DOOH ${propertyName}`,
      expected
    );
    replaceInSchema('DoohParameters', `${propertyName}: z.number()`, `${propertyName}: z.number()${suffix}`);
  }

  return content;
}

/**
 * Zod's WHATWG URL validators are not equivalent to JSON Schema draft-07's
 * RFC 3986 `format: uri`. Normalize every URI projection to the same
 * ajv-formats predicate used by the SDK's authoritative Ajv validation path,
 * including one-line dereferenced schemas that property reconciliation cannot
 * address individually.
 */
function postProcessJsonSchemaUriFormats(content: string): string {
  return content
    .replaceAll('z.url()', 'z.string().refine(adcpJsonSchemaUri, "Invalid URI")')
    .replaceAll('.url()', '.refine(adcpJsonSchemaUri, "Invalid URI")');
}

/**
 * JSON Schema's RFC 3339 date-time format accepts numeric UTC offsets.
 * Normalize both Zod projections globally to the authoritative ajv-formats
 * predicate after structural rewrites and before primitive reconciliation.
 */
function postProcessJsonSchemaDateTimeFormats(content: string): string {
  return content
    .replaceAll('z.iso.datetime({ offset: true })', 'z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time")')
    .replaceAll('z.iso.datetime()', 'z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time")');
}

function postProcessTrustedMatchResponseSchemas(
  content: string,
  readSource: SourceSchemaReader = sourceSchemaAt
): string {
  const policy = (file: string, pointer = '') => sourceUnknownKeyPolicy(readSource(`trusted-match/${file}`, pointer));
  const replaceSchema = (schemaName: string, _nextSchemaName: string, replacement: string): void => {
    const start = content.indexOf(`export const ${schemaName} = `);
    if (start === -1) {
      const identitySchemas = [...content.matchAll(/export const (IdentityMatch\w+Schema) = /g)].map(match => match[1]);
      throw new Error(
        `Unable to locate generated ${schemaName}. Available identity schemas: ${identitySchemas.join(', ') || 'none'}.`
      );
    }
    // Core/tool ownership changes can reorder declarations. The generated
    // schema itself still ends at the next top-level schema export; do not
    // couple this compatibility rewrite to one historical neighbor.
    const end = content.indexOf('\n\nexport const ', start + `export const ${schemaName} = `.length);
    if (end === -1) throw new Error(`Unable to locate schema boundary after ${schemaName}.`);
    content = content.slice(0, start) + replacement.trim() + content.slice(end);
  };

  replaceSchema(
    'TMPXChunkSchema',
    'IdentityMatchResponseProviderRouterSchema',
    `export const TMPXChunkSchema = z.object({
    slot_id: z.string().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
    value: z.string().min(1).max(1024)
})${policy('tmpx-chunk.json')};`
  );

  replaceSchema(
    'IdentityMatchResponseProviderRouterSchema',
    'TMPProviderRegistrationSchema',
    `export const IdentityMatchResponseProviderRouterSchema = z.object({
    context_id: z.string().optional(),
    task_id: z.string().optional(),
    status: TaskStatusSchema,
    message: z.string().optional(),
    timestamp: z.string().optional(),
    replayed: z.boolean().optional(),
    adcp_error: ErrorSchema.optional(),
    push_notification_config: PushNotificationConfigSchema.optional(),
    governance_context: z.string().optional(),
    payload: z.object({}).passthrough().optional(),
    adcp_version: z.string().optional(),
    adcp_major_version: z.number().optional(),
    type: z.literal("identity_match_response"),
    request_id: z.string(),
    eligible_package_ids: z.array(z.string()),
    serve_window_sec: z.number().int().min(1).max(300),
    tmpx_chunks: z.array(TMPXChunkSchema).min(1).max(2).optional()
}).passthrough().superRefine((value, ctx) => {
    for (const field of ["tmpx_providers", "tmpx", "tmpx_values", "tmpx_macros", "context", "ext"]) {
        if (!(field in value)) continue;
        ctx.addIssue({ code: "custom", path: [field], message: field + " is forbidden on provider-to-router responses" });
    }
});`
  );

  replaceSchema(
    'TMPProviderRegistrationSchema',
    'PublisherTMPXMacroMappingSchema',
    `export const TMPProviderRegistrationSchema = z.object({
    provider_id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_]+$/),
    endpoint: z.url(),
    context_match: z.boolean().optional(),
    identity_match: z.boolean().optional(),
    countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).optional(),
    uid_types: z.array(UIDTypeSchema).min(1).optional(),
    properties: z.array(z.uuid()).min(1).optional(),
    timeout_ms: z.number().int().min(5).max(5000).optional(),
    priority: z.number().int().min(0).optional(),
    tmpx_slots: z.array(z.string().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)).min(1).max(2).optional(),
    status: z.union([z.literal("active"), z.literal("inactive"), z.literal("draining")]).optional()
})${policy('provider-registration.json')}.superRefine((value, ctx) => {
    if (value.context_match !== true && value.identity_match !== true) {
        ctx.addIssue({ code: "custom", path: [], message: "at least one provider capability must be true" });
    }
    if (value.identity_match === true) {
        if (value.countries === undefined) ctx.addIssue({ code: "custom", path: ["countries"], message: "countries is required for identity_match providers" });
        if (value.uid_types === undefined) ctx.addIssue({ code: "custom", path: ["uid_types"], message: "uid_types is required for identity_match providers" });
    }
    if (value.tmpx_slots !== undefined && new Set(value.tmpx_slots).size !== value.tmpx_slots.length) {
        ctx.addIssue({ code: "custom", path: ["tmpx_slots"], message: "tmpx_slots must contain unique slot IDs" });
    }
});`
  );

  replaceSchema(
    'PublisherTMPXMacroMappingSchema',
    'GroupImageAssetSchema',
    `export const PublisherTMPXMacroMappingSchema = z.object({
    tmpx_macro_mapping: z.record(
        z.string().min(1).max(64).regex(/^[A-Za-z0-9_]+$/),
        z.record(
            z.string().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/),
            z.string().min(1).max(128)
        ).refine(value => Object.keys(value).length >= 1 && Object.keys(value).length <= 2, {
            message: "each provider mapping must contain one or two TMPX slots"
        })
    )
})${policy('publisher-tmpx-config.json')};`
  );

  const routerPublisherSchema = `export const IdentityMatchResponseRouterPublisherSchema = z.object({
    context_id: z.string().optional(),
    task_id: z.string().optional(),
    status: TaskStatusSchema,
    message: z.string().optional(),
    timestamp: z.string().optional(),
    replayed: z.boolean().optional(),
    adcp_error: ErrorSchema.optional(),
    push_notification_config: PushNotificationConfigSchema.optional(),
    governance_context: z.string().optional(),
    payload: z.object({}).passthrough().optional(),
    adcp_version: z.string().optional(),
    adcp_major_version: z.number().optional(),
    type: z.literal("identity_match_response"),
    request_id: z.string(),
    eligible_package_ids: z.array(z.string()),
    serve_window_sec: z.number().int().min(1).max(300),
    tmpx: z.string().optional(),
    tmpx_providers: z.record(
        z.string().min(1).max(64).regex(/^[A-Za-z0-9_]+$/),
        z.object({ chunks: z.array(TMPXChunkSchema).min(1).max(2) })${policy('identity-match-response.json', '/properties/tmpx_providers/additionalProperties')}
    ).optional()
}).passthrough().superRefine((value, ctx) => {
    for (const field of ["tmpx_chunks", "tmpx_values", "tmpx_macros", "context", "ext"]) {
        if (!(field in value)) continue;
        ctx.addIssue({ code: "custom", path: [field], message: field + " is forbidden on router-to-publisher responses" });
    }
});`;

  // Older generated graphs only expose the deprecated alias; newer graphs
  // contain both names. Keep one canonical declaration in either case, and
  // preserve the old export as an alias without creating duplicate consts.
  if (content.includes('export const IdentityMatchResponseRouterPublisherSchema = ')) {
    replaceSchema('IdentityMatchResponseRouterPublisherSchema', 'IdentityMatchResponseSchema', routerPublisherSchema);
    replaceSchema(
      'IdentityMatchResponseSchema',
      'GetProductsResponseSchema',
      `/** @deprecated AdCP 3.1.10 renamed the publisher-facing response to distinguish it from the provider hop. */
export const IdentityMatchResponseSchema = IdentityMatchResponseRouterPublisherSchema;`
    );
  } else {
    replaceSchema('IdentityMatchResponseSchema', 'GetProductsResponseSchema', routerPublisherSchema);
  }

  // Both context-match responses define the targeting key-value item; it is
  // closed while their sources close it.
  const targetingKvsPolicies = new Set(
    ['context-match-response.json', 'provider-context-match-response.json'].map(file =>
      policy(file, '/definitions/targeting_kvs/items')
    )
  );
  if (targetingKvsPolicies.size !== 1) {
    throw new Error('postProcessTrustedMatchResponseSchemas: the context-match responses disagree on targeting_kvs.');
  }
  const targetingKvs = findSchemaExportExpressions(content).find(entry => entry.name === 'TargetingKvsSchema');
  if (!targetingKvs) throw new Error('postProcessTrustedMatchResponseSchemas: TargetingKvsSchema was not generated.');
  const targetingKvsExpression = content.slice(targetingKvs.expressionStart, targetingKvs.expressionEnd);
  // The list may carry its own `minItems`/`maxItems` bounds, emitted as
  // trailing `.min(N)`/`.max(N)`/`.length(N)` on the array. Close the item
  // and keep those bounds (adcp's deferred 3.3.x `targeting_kvs` maxItems).
  const targetingKvsItemEnd = /\.passthrough\(\)\)((?:\.(?:min|max|length)\(\d+\))*)$/;
  if (!targetingKvsItemEnd.test(targetingKvsExpression)) {
    throw new Error('postProcessTrustedMatchResponseSchemas: TargetingKvsSchema is no longer an array of objects.');
  }
  content =
    content.slice(0, targetingKvs.expressionStart) +
    targetingKvsExpression.replace(targetingKvsItemEnd, (_match, bounds: string) => {
      return `${[...targetingKvsPolicies][0]})${bounds}`;
    }) +
    content.slice(targetingKvs.expressionEnd);

  return content;
}

/**
 * Replace `z.record(...).and(CONTENT)` with an object-shaped equivalent.
 *
 * TypeScript types like `{ [k: string]: unknown } & { typed_fields }` produce
 * z.record().and(z.object()) in Zod. Since z.object().passthrough() already
 * preserves unknown keys, the z.record() wrapper is redundant.
 *
 * Typed string records like `Record<string, boolean> & { typed_fields }` are not
 * redundant. Rewrite those to `z.object(...).catchall(z.boolean())` so JavaScript
 * callers keep ZodObject helpers without losing the additional-property value
 * constraint.
 *
 * Uses balanced-parenthesis scanning to handle nested schemas correctly.
 */
function unwrapRecordIntersections(content: string): string {
  const MARKER = 'z.record(';
  let result = '';
  let i = 0;

  while (i < content.length) {
    if (content.startsWith(MARKER, i)) {
      const recordStart = i;
      i += MARKER.length;

      // Scan balanced parens to find end of z.record(...)
      let depth = 1;
      const recordBodyStart = i;
      while (i < content.length && depth > 0) {
        if (content[i] === '"' || content[i] === "'") {
          const quote = content[i];
          i++;
          while (i < content.length && content[i] !== quote) {
            if (content[i] === '\\') i++;
            i++;
          }
          if (i < content.length) i++; // closing quote
          continue;
        }
        if (content[i] === '(') depth++;
        else if (content[i] === ')') depth--;
        i++;
      }
      const recordEnd = i;
      const recordBody = content.substring(recordBodyStart, recordEnd - 1);
      const recordArgs = splitTopLevelCommaList(recordBody);
      const keySchema = recordArgs[0] ? normalizeSchemaExpression(recordArgs[0]) : undefined;
      const valueSchema = recordArgs[1]?.trim();
      const normalizedValueSchema = valueSchema ? normalizeSchemaExpression(valueSchema) : undefined;
      const isStringKeyRecord = recordArgs.length === 2 && keySchema === 'z.string()';
      const isRedundantRecord = isStringKeyRecord && normalizedValueSchema === 'z.unknown()';
      const isTypedStringRecord = isStringKeyRecord && normalizedValueSchema !== 'z.unknown()';

      // Check if followed by .and(
      if ((isRedundantRecord || isTypedStringRecord) && content.startsWith('.and(', recordEnd)) {
        i = recordEnd + '.and('.length;

        // Scan balanced parens to extract .and() content
        depth = 1;
        let andContent = '';
        while (i < content.length && depth > 0) {
          if (content[i] === '"' || content[i] === "'") {
            const quote = content[i];
            andContent += content[i];
            i++;
            while (i < content.length && content[i] !== quote) {
              if (content[i] === '\\') {
                andContent += content[i];
                i++;
              }
              andContent += content[i];
              i++;
            }
            if (i < content.length) {
              andContent += content[i];
              i++;
            }
            continue;
          }
          if (content[i] === '(') depth++;
          else if (content[i] === ')') {
            depth--;
            if (depth === 0) {
              i++; // skip closing )
              break;
            }
          }
          andContent += content[i];
          i++;
        }

        if (isRedundantRecord) {
          // Replace z.record(z.string(), z.unknown()).and(CONTENT) with just CONTENT.
          result += andContent;
        } else if (andContent.trimStart().startsWith('z.object(')) {
          // Preserve typed additional-property validation in object-shaped form.
          result += `${andContent}.catchall(${valueSchema})`;
        } else {
          result += content.substring(recordStart, i);
        }
      } else {
        // z.record(...) not followed by .and( — keep as-is
        result += content.substring(recordStart, recordEnd);
      }
    } else {
      result += content[i];
      i++;
    }
  }

  return result;
}

function readBalancedBody(
  content: string,
  start: number,
  openChar: '[' | '(',
  closeChar: ']' | ')'
): { body: string; end: number } | undefined {
  let i = start;
  let depth = 1;
  let body = '';

  while (i < content.length && depth > 0) {
    if (content[i] === '"' || content[i] === "'") {
      const quote = content[i];
      body += content[i];
      i++;
      while (i < content.length && content[i] !== quote) {
        if (content[i] === '\\') {
          body += content[i];
          i++;
        }
        body += content[i];
        i++;
      }
      if (i < content.length) {
        body += content[i];
        i++;
      }
      continue;
    }

    if (content[i] === openChar) depth++;
    else if (content[i] === closeChar) {
      depth--;
      if (depth === 0) {
        return { body, end: i + 1 };
      }
    }

    body += content[i];
    i++;
  }

  return undefined;
}

function splitTopLevelCommaList(content: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let i = 0;

  while (i < content.length) {
    if (content[i] === '"' || content[i] === "'") {
      const quote = content[i];
      current += content[i];
      i++;
      while (i < content.length && content[i] !== quote) {
        if (content[i] === '\\') {
          current += content[i];
          i++;
        }
        current += content[i];
        i++;
      }
      if (i < content.length) {
        current += content[i];
        i++;
      }
      continue;
    }

    if (content[i] === '(' || content[i] === '[' || content[i] === '{') depth++;
    else if (content[i] === ')' || content[i] === ']' || content[i] === '}') depth--;
    else if (content[i] === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      i++;
      continue;
    }

    current += content[i];
    i++;
  }

  const finalPart = current.trim();
  if (finalPart) parts.push(finalPart);
  return parts;
}

function collectRedundantRecordSchemaNames(content: string): Set<string> {
  const names = new Set<string>();
  const recordSchemaPattern =
    /(?:export\s+)?const\s+(\w+)\s*=\s*z\.record\(\s*z\.string\(\),\s*z\.unknown\(\)\s*\)\s*;?/g;
  for (const match of content.matchAll(recordSchemaPattern)) {
    names.add(match[1]!);
  }
  return names;
}

function isRedundantRecordMember(
  member: string,
  recordSchemaNames: Set<string>,
  unionSchemaNames: Set<string> = new Set()
): boolean {
  const trimmed = member.trim();
  if (
    trimmed === 'z.record(z.string(), z.unknown())' ||
    recordSchemaNames.has(trimmed) ||
    unionSchemaNames.has(trimmed)
  ) {
    return true;
  }

  const unionMembers = unionArmsForExpression(trimmed);
  return (
    unionMembers !== undefined &&
    unionMembers.length > 0 &&
    unionMembers.every(nestedMember => isRedundantRecordMember(nestedMember, recordSchemaNames, unionSchemaNames))
  );
}

function collectRedundantRecordUnionSchemaNames(content: string, recordSchemaNames: Set<string>): Set<string> {
  const names = new Set<string>();
  const unionMembersByName = new Map<string, string[]>();

  for (const { name, expression } of findSchemaExportExpressions(content)) {
    const members = unionArmsForExpression(expression);
    if (members) unionMembersByName.set(name, members);
  }

  function isRedundantMember(member: string, visiting: Set<string>): boolean {
    const trimmed = member.trim();
    if (isRedundantRecordMember(trimmed, recordSchemaNames, names)) return true;

    const namedMembers = unionMembersByName.get(trimmed);
    if (namedMembers) {
      return isRedundantUnion(trimmed, namedMembers, visiting);
    }

    const inlineMembers = unionArmsForExpression(trimmed);
    return (
      inlineMembers !== undefined &&
      inlineMembers.length > 0 &&
      inlineMembers.every(nestedMember => isRedundantMember(nestedMember, visiting))
    );
  }

  function isRedundantUnion(name: string, members: string[], visiting: Set<string>): boolean {
    if (names.has(name)) return true;
    if (visiting.has(name)) return false;

    visiting.add(name);
    const result = members.length > 0 && members.every(member => isRedundantMember(member, visiting));
    visiting.delete(name);

    if (result) names.add(name);
    return result;
  }

  for (const [name, members] of unionMembersByName) {
    isRedundantUnion(name, members, new Set());
  }

  return names;
}

/**
 * Replace `z.union([RecordUnknownA, RecordUnknownB]).and(CONTENT)` with CONTENT,
 * but only when CONTENT begins with `z.object(`. Non-object right-hand sides are
 * preserved byte-for-byte so richer constraints survive.
 *
 * Some schema variants are intentionally opaque because TypeScript represents
 * sibling-field constraints as `Record<string, unknown>` marker arms. Intersecting
 * a union of those arms with the real object shape only removes ZodObject methods;
 * the later `.passthrough()` object already accepts the same unknown keys.
 */
function unwrapRecordUnionIntersections(content: string): string {
  const MARKER = 'z.union([';
  const recordSchemaNames = collectRedundantRecordSchemaNames(content);
  const unionSchemaNames = collectRedundantRecordUnionSchemaNames(content, recordSchemaNames);
  let result = '';
  let i = 0;

  while (i < content.length) {
    if (content.startsWith(MARKER, i)) {
      const unionStart = i;
      const unionBodyStart = i + MARKER.length;
      const unionBody = readBalancedBody(content, unionBodyStart, '[', ']');

      if (!unionBody || content[unionBody.end] !== ')') {
        result += content[i];
        i++;
        continue;
      }

      const unionEnd = unionBody.end + 1;
      const members = splitTopLevelCommaList(unionBody.body);
      const isRedundantUnion =
        members.length > 0 &&
        members.every(member => isRedundantRecordMember(member, recordSchemaNames, unionSchemaNames));

      if (isRedundantUnion && content.startsWith('.and(', unionEnd)) {
        const andBodyStart = unionEnd + '.and('.length;
        const andBody = readBalancedBody(content, andBodyStart, '(', ')');
        if (andBody && andBody.body.trimStart().startsWith('z.object(')) {
          result += andBody.body;
          i = andBody.end;
          continue;
        }
      }

      result += content.substring(unionStart, unionEnd);
      i = unionEnd;
    } else {
      result += content[i];
      i++;
    }
  }

  return result;
}

/**
 * Replace `NamedRecordUnion.and(z.object({...}))` with just the object side,
 * but only when the right-hand side begins with `z.object(`. Non-object right-hand
 * sides are preserved byte-for-byte so richer constraints survive.
 *
 * This is the named-schema counterpart to `unwrapRecordUnionIntersections`.
 * It intentionally applies only during the marker-only era, where the named
 * union is composed exclusively of `Record<string, unknown>` marker arms. If a
 * future spec version adds real fields to those variants, they will no longer
 * be collected here and the generated schema will correctly remain a
 * ZodIntersection until the richer constraints are modeled another way.
 */
function unwrapNamedRecordUnionIntersections(content: string): string {
  const recordSchemaNames = collectRedundantRecordSchemaNames(content);
  const unionSchemaNames = collectRedundantRecordUnionSchemaNames(content, recordSchemaNames);
  let result = '';
  let i = 0;

  while (i < content.length) {
    let matchedName: string | undefined;
    for (const name of unionSchemaNames) {
      if (!content.startsWith(`${name}.and(`, i)) continue;
      // Left identifier boundary: don't match `FooSizeModeMutexSchema` as `SizeModeMutexSchema`.
      if (i > 0 && /[A-Za-z0-9_$]/.test(content[i - 1])) continue;
      matchedName = name;
      break;
    }

    if (!matchedName) {
      result += content[i];
      i++;
      continue;
    }

    const andBodyStart = i + `${matchedName}.and(`.length;
    const andBody = readBalancedBody(content, andBodyStart, '(', ')');
    if (!andBody) {
      // A collected union name followed by `.and(` with no balanced body means
      // the ts-to-zod output is malformed. Crash rather than silently corrupt.
      throw new Error(
        `unwrapNamedRecordUnionIntersections: unbalanced \`.and(\` at offset ${andBodyStart} for ${matchedName}`
      );
    }
    if (andBody.body.trimStart().startsWith('z.object(')) {
      result += andBody.body;
      i = andBody.end;
      continue;
    }

    // Right-hand side isn't a plain `z.object(...)` — preserve the original
    // intersection byte-for-byte so any non-marker constraints survive.
    result += content.substring(i, andBody.end);
    i = andBody.end;
  }

  return result;
}

/**
 * Strip `.and(z.union([...]))` where the union body contains z.never().
 *
 * TypeScript discriminated unions like:
 *   { base_fields } & ({ buying_mode: 'brief'; refine?: never } | ...)
 * produce .and(z.union([z.object({ buying_mode: ..., refine: z.never() })])) in Zod.
 *
 * These constraints are useful for runtime validation but break .shape access.
 * The base z.object() already contains all fields with correct types; the union
 * only adds conditional field presence rules better communicated in tool descriptions.
 */
function stripNeverUnionIntersections(content: string): string {
  const MARKER = '.and(z.union([';
  let result = '';
  let i = 0;

  while (i < content.length) {
    if (content.startsWith(MARKER, i)) {
      const andStart = i;
      i += '.and('.length; // position at z.union([

      // Scan balanced parens to find end of .and(...)
      let depth = 1;
      let andContent = '';
      while (i < content.length && depth > 0) {
        if (content[i] === '"' || content[i] === "'") {
          const quote = content[i];
          andContent += content[i];
          i++;
          while (i < content.length && content[i] !== quote) {
            if (content[i] === '\\') {
              andContent += content[i];
              i++;
            }
            andContent += content[i];
            i++;
          }
          if (i < content.length) {
            andContent += content[i];
            i++;
          }
          continue;
        }
        if (content[i] === '(') depth++;
        else if (content[i] === ')') {
          depth--;
          if (depth === 0) {
            i++; // skip closing )
            break;
          }
        }
        andContent += content[i];
        i++;
      }

      // Only strip if the union contains z.never() (discriminated constraints).
      // A named base (`ProtocolEnvelopeSchema.and(z.union([...]))`, the shape
      // the composed task-response envelope produces) is not a redundant
      // constraint: the union carries the whole response body, so keep it.
      const namedBase = /[A-Za-z0-9_]Schema$/.test(result);
      if (andContent.includes('z.never()') && !namedBase) {
        // Strip entire .and(z.union([...]))
      } else {
        // Keep it — not a discriminated union constraint
        result += content.substring(andStart, i);
      }
    } else {
      result += content[i];
      i++;
    }
  }

  return result;
}

type ObjectShape = Map<string, string>;
type UnknownKeyPolicy = 'passthrough' | 'strict' | 'strip';
/** Unknown-key policy of each parsed shape; `.merge()` takes the right operand's. */
const objectShapePolicies = new WeakMap<ObjectShape, UnknownKeyPolicy>();

function unknownKeyPolicyOfTail(tail: string): UnknownKeyPolicy {
  const methods = tail.match(/\.(passthrough|strict|strip)\(\)/g) ?? [];
  const last = methods[methods.length - 1];
  return last === '.passthrough()' ? 'passthrough' : last === '.strict()' ? 'strict' : 'strip';
}

function normalizeSchemaExpression(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function skipQuotedOrRegexLiteral(content: string, start: number): number | undefined {
  const ch = content[start];
  if (ch === '"' || ch === "'" || ch === '`') {
    const quote = ch;
    let i = start + 1;
    while (i < content.length) {
      if (content[i] === '\\') {
        i += 2;
        continue;
      }
      if (content[i] === quote) return i + 1;
      i++;
    }
    return content.length;
  }

  if (ch !== '/') return undefined;

  let previous = start - 1;
  while (previous >= 0 && /\s/.test(content[previous])) previous--;
  if (previous >= 0 && !'([{,:='.includes(content[previous])) return undefined;

  let i = start + 1;
  let inCharacterClass = false;
  while (i < content.length) {
    if (content[i] === '\\') {
      i += 2;
      continue;
    }
    if (content[i] === '[') inCharacterClass = true;
    else if (content[i] === ']') inCharacterClass = false;
    else if (content[i] === '/' && !inCharacterClass) {
      i++;
      while (i < content.length && /[a-z]/i.test(content[i])) i++;
      return i;
    }
    i++;
  }

  return undefined;
}

function scanBalanced(
  content: string,
  start: number,
  openChar: '(' | '{' | '[' = '(',
  closeChar: ')' | '}' | ']' = ')'
): { body: string; end: number } | undefined {
  if (content[start] !== openChar) return undefined;

  let depth = 1;
  let i = start + 1;
  let body = '';

  while (i < content.length && depth > 0) {
    const ch = content[i];
    const literalEnd = skipQuotedOrRegexLiteral(content, i);
    if (literalEnd !== undefined) {
      body += content.slice(i, literalEnd);
      i = literalEnd;
      continue;
    }

    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        i++;
        break;
      }
    }

    if (depth > 0) body += ch;
    i++;
  }

  return depth === 0 ? { body, end: i } : undefined;
}

function extractObjectLiteralBody(zObjectExpression: string): string | undefined {
  const trimmed = zObjectExpression.trim();
  if (!trimmed.startsWith('z.object(')) return undefined;

  const call = scanBalanced(trimmed, 'z.object'.length);
  if (!call) return undefined;

  if (!isPlainZodObjectTail(trimmed.slice(call.end))) return undefined;

  const arg = call.body.trim();
  if (!arg.startsWith('{')) return undefined;

  const objectLiteral = scanBalanced(arg, 0, '{', '}');
  return objectLiteral?.body;
}

// Watch: ts-to-zod emits .catchall(z.unknown()) on some schemas; add it here if the generator ever produces it.
function isPlainZodObjectTail(tail: string): boolean {
  let remaining = tail.trim();
  const objectPreservingMethods = ['.passthrough()', '.strict()', '.strip()'];

  while (remaining) {
    const method = objectPreservingMethods.find(value => remaining.startsWith(value));
    if (!method) return false;
    remaining = remaining.slice(method.length).trim();
  }

  return true;
}

function readPropertyKey(part: string): string | undefined {
  const trimmed = part.trim();
  if (!trimmed) return undefined;

  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const quote = trimmed[0];
    let i = 1;
    let key = '';
    while (i < trimmed.length) {
      if (trimmed[i] === '\\') {
        key += trimmed[i];
        i++;
        if (i < trimmed.length) key += trimmed[i];
        i++;
        continue;
      }
      if (trimmed[i] === quote) break;
      key += trimmed[i];
      i++;
    }
    return key;
  }

  const match = trimmed.match(/^([A-Za-z_$][A-Za-z0-9_$-]*)\s*:/);
  return match?.[1];
}

function parseObjectShape(body: string): ObjectShape | undefined {
  const shape: ObjectShape = new Map();
  let depth = 0;
  let partStart = 0;

  const readPart = (end: number) => {
    const part = body.slice(partStart, end);
    const key = readPropertyKey(part);
    if (!key) return;

    let colonIndex = -1;
    let localDepth = 0;
    for (let i = 0; i < part.length; i++) {
      const ch = part[i];
      const literalEnd = skipQuotedOrRegexLiteral(part, i);
      if (literalEnd !== undefined) {
        i = literalEnd - 1;
        continue;
      }
      if (ch === '(' || ch === '{' || ch === '[') localDepth++;
      else if (ch === ')' || ch === '}' || ch === ']') localDepth--;
      else if (ch === ':' && localDepth === 0) {
        colonIndex = i;
        break;
      }
    }

    if (colonIndex >= 0) {
      shape.set(key, normalizeSchemaExpression(part.slice(colonIndex + 1)));
    }
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const literalEnd = skipQuotedOrRegexLiteral(body, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      readPart(i);
      partStart = i + 1;
    }
  }

  readPart(body.length);
  return shape;
}

function mergeShapes(left: ObjectShape, right: ObjectShape): ObjectShape {
  const merged = new Map(left);
  for (const [key, value] of right) {
    merged.set(key, value);
  }
  const policy = objectShapePolicies.get(right);
  if (policy) objectShapePolicies.set(merged, policy);
  return merged;
}

/**
 * True when `A.merge(B)` validates exactly what `A.and(B)` validates. `.merge()`
 * keeps B's declaration for a shared key, so every shared key's B declaration
 * must accept a subset of what A's accepts (see `declarationNarrows`).
 */
function canSafelyMerge(
  left: ObjectShape,
  right: ObjectShape,
  schemaExpressions?: ReadonlyMap<string, string>
): boolean {
  // `.merge()` keeps only the right operand's unknown-key policy, while an
  // intersection applies both. Only equal non-strict policies are provably
  // the same; anything involving `.strict()` keeps the intersection.
  const leftPolicy = objectShapePolicies.get(left);
  const rightPolicy = objectShapePolicies.get(right);
  if (leftPolicy === 'strict' || rightPolicy === 'strict') return false;
  if (leftPolicy && rightPolicy && leftPolicy !== rightPolicy) return false;
  for (const [key, rightValue] of right) {
    const leftValue = left.get(key);
    if (leftValue === undefined || leftValue === rightValue) continue;
    if (leftValue === `${rightValue}.optional()` || leftValue === `${rightValue}.nullish()`) continue;
    if (schemaExpressions && declarationNarrows(leftValue, rightValue, schemaExpressions)) continue;
    return false;
  }
  return true;
}

/**
 * Whether the property declaration `narrow` accepts only values `broad` also
 * accepts, judged from the generated Zod source alone. Recognizes three
 * structural cases, so it follows the schema as composed rather than any one
 * schema's layout:
 *   - optionality: a required declaration narrows the same declaration made optional;
 *   - literals: `z.literal(v)` narrows a union of literals that includes `v`;
 *   - string refinements: `z.string()` plus refinements narrows `z.string()` with
 *     a subset of those refinements.
 * Named schemas are resolved to their expressions. Anything else is not
 * provably a narrowing and keeps the intersection.
 */
function declarationNarrows(broad: string, narrow: string, schemaExpressions: ReadonlyMap<string, string>): boolean {
  const split = (value: string): { base: string; optional: boolean } => {
    const trimmed = normalizeSchemaExpression(value);
    if (trimmed.endsWith('.optional()')) return { base: trimmed.slice(0, -'.optional()'.length), optional: true };
    return { base: trimmed, optional: false };
  };
  const resolve = (value: string, seen = new Set<string>()): string => {
    const named = value.match(/^(\w+Schema)$/)?.[1];
    if (!named || seen.has(named)) return value;
    const expression = schemaExpressions.get(named);
    if (expression === undefined) return value;
    seen.add(named);
    return resolve(normalizeSchemaExpression(expression), seen);
  };
  const b = split(broad);
  const n = split(narrow);
  if (n.optional && !b.optional) return false;
  const broadBase = resolve(b.base);
  const narrowBase = resolve(n.base);
  if (broadBase === narrowBase) return true;

  const literal = /^z\.literal\(("(?:[^"\\]|\\.)*")\)$/;
  const narrowLiteral = narrowBase.match(literal)?.[1];
  if (narrowLiteral !== undefined) {
    if (broadBase.match(literal)?.[1] === narrowLiteral) return true;
    const arms = unionArmsForExpression(broadBase);
    if (arms?.some(arm => resolve(normalizeSchemaExpression(arm)).match(literal)?.[1] === narrowLiteral)) return true;
    return false;
  }

  const refinements = (value: string): string[] | undefined => {
    if (!value.startsWith('z.string()')) return undefined;
    const calls: string[] = [];
    let i = 'z.string()'.length;
    while (i < value.length) {
      const method = value.slice(i).match(/^\.(min|max|length|regex|email|url|uuid|datetime)\(/);
      if (!method) return undefined;
      const call = scanBalanced(value, i + method[0].length - 1);
      if (!call) return undefined;
      calls.push(value.slice(i, call.end));
      i = call.end;
    }
    return calls;
  };
  const broadRefinements = refinements(broadBase);
  const narrowRefinements = refinements(narrowBase);
  if (broadRefinements && narrowRefinements) {
    return broadRefinements.every(call => narrowRefinements.includes(call));
  }
  return false;
}

type SchemaExportExpression = {
  name: string;
  expression: string;
  expressionStart: number;
  expressionEnd: number;
};

function skipWhitespace(content: string, start: number): number {
  let i = start;
  while (i < content.length && /\s/.test(content[i])) i++;
  return i;
}

function findSchemaAssignmentStart(content: string, start: number): number | undefined {
  let i = skipWhitespace(content, start);

  if (content[i] === ':') {
    i++;
    let depth = 0;
    let angleDepth = 0;

    while (i < content.length) {
      const ch = content[i];
      const literalEnd = skipQuotedOrRegexLiteral(content, i);
      if (literalEnd !== undefined) {
        i = literalEnd;
        continue;
      }

      if (ch === '(' || ch === '{' || ch === '[') depth++;
      else if (ch === ')' || ch === '}' || ch === ']') depth--;
      else if (ch === '<') angleDepth++;
      else if (ch === '>' && angleDepth > 0) angleDepth--;
      else if (ch === '=' && content[i + 1] === '>') i++;
      else if (ch === '=' && depth === 0 && angleDepth === 0) return skipWhitespace(content, i + 1);

      i++;
    }

    return undefined;
  }

  if (content[i] !== '=') return undefined;
  return skipWhitespace(content, i + 1);
}

function findExpressionEnd(content: string, expressionStart: number): number | undefined {
  let depth = 0;
  let i = expressionStart;

  while (i < content.length) {
    const ch = content[i];
    const literalEnd = skipQuotedOrRegexLiteral(content, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
    } else if (ch === '(' || ch === '{' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      depth--;
    } else if (ch === ';' && depth === 0) {
      return i;
    }
    i++;
  }

  return undefined;
}

function findSchemaExportExpressions(content: string): SchemaExportExpression[] {
  const exports: SchemaExportExpression[] = [];
  const exportRegex = /export\s+const\s+(\w+Schema)\b/g;
  let match: RegExpExecArray | null;

  while ((match = exportRegex.exec(content))) {
    const name = match[1]!;
    const expressionStart = findSchemaAssignmentStart(content, exportRegex.lastIndex);
    if (expressionStart === undefined) continue;

    const expressionEnd = findExpressionEnd(content, expressionStart);
    if (expressionEnd === undefined) continue;

    exports.push({
      name,
      expression: content.slice(expressionStart, expressionEnd),
      expressionStart,
      expressionEnd,
    });

    exportRegex.lastIndex = expressionEnd + 1;
  }

  return exports;
}

function extractSchemaExports(content: string): Map<string, string> {
  const schemas = new Map<string, string>();
  for (const { name, expression } of findSchemaExportExpressions(content)) {
    schemas.set(name, expression);
  }

  return schemas;
}

function schemaShapeForExpression(
  expression: string,
  schemaExpressions: Map<string, string>,
  cache: Map<string, ObjectShape | undefined>,
  visiting = new Set<string>()
): ObjectShape | undefined {
  const trimmed = expression.trim();

  const inlineBody = extractObjectLiteralBody(trimmed);
  if (inlineBody !== undefined) {
    const shape = parseObjectShape(inlineBody);
    if (shape) {
      const call = scanBalanced(trimmed, 'z.object'.length);
      objectShapePolicies.set(shape, unknownKeyPolicyOfTail(call ? trimmed.slice(call.end) : ''));
    }
    return shape;
  }

  const named = trimmed.match(/^(\w+Schema)$/)?.[1];
  if (named) {
    if (cache.has(named)) return cache.get(named);
    if (visiting.has(named)) return undefined;

    const namedExpression = schemaExpressions.get(named);
    if (!namedExpression) return undefined;

    visiting.add(named);
    const shape = schemaShapeForExpression(namedExpression, schemaExpressions, cache, visiting);
    visiting.delete(named);
    cache.set(named, shape);
    return shape;
  }

  return undefined;
}

/**
 * Split `A.merge(B).merge(C)` into `[A, B, C]` when the expression is nothing
 * but a merge chain; undefined otherwise. The merged shape is then each part's
 * shape with later parts overriding earlier ones, as `.merge()` does.
 */
function splitTopLevelMergeChain(expression: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let partStart = 0;
  for (let i = 0; i < expression.length; i++) {
    const literalEnd = skipQuotedOrRegexLiteral(expression, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }
    const ch = expression[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (depth === 0 && expression.startsWith('.merge(', i)) {
      const arg = scanBalanced(expression, i + '.merge'.length);
      if (!arg) return undefined;
      if (!parts.length) parts.push(expression.slice(partStart, i).trim());
      parts.push(arg.body.trim());
      i = arg.end - 1;
      partStart = arg.end;
      if (expression.slice(arg.end).trim() && !expression.slice(arg.end).trimStart().startsWith('.merge('))
        return undefined;
    }
  }
  return parts.length ? parts : undefined;
}

/**
 * Shape of the left operand of an intersection being rewritten. Unlike
 * `schemaShapeForExpression`, this also reads a merge chain such as
 * `AdCPVersionEnvelopeSchema.merge(ProtocolEnvelopeSchema)`, the form the
 * generator emits for a schema that composes several envelopes. Named schemas
 * inside it still resolve only to plain objects, or to shapes this pass derived.
 */
function baseShapeForExpression(
  expression: string,
  schemaExpressions: Map<string, string>,
  cache: Map<string, ObjectShape | undefined>
): ObjectShape | undefined {
  const parts = splitTopLevelMergeChain(expression.trim());
  if (!parts) return schemaShapeForExpression(expression, schemaExpressions, cache);
  let shape: ObjectShape | undefined;
  for (const part of parts) {
    const partShape = schemaShapeForExpression(part, schemaExpressions, cache);
    if (!partShape) return undefined;
    shape = shape ? mergeShapes(shape, partShape) : partShape;
  }
  return shape;
}

function splitTopLevelList(body: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let partStart = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const literalEnd = skipQuotedOrRegexLiteral(body, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }

    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      const part = body.slice(partStart, i).trim();
      if (!part) return undefined;
      parts.push(part);
      partStart = i + 1;
    }
  }

  const last = body.slice(partStart).trim();
  if (!last) return undefined;
  parts.push(last);
  return parts;
}

function unionArmsForExpression(expression: string): string[] | undefined {
  const trimmed = expression.trim();
  if (!trimmed.startsWith('z.union(')) return undefined;

  const call = scanBalanced(trimmed, 'z.union'.length);
  if (!call || trimmed.slice(call.end).trim()) return undefined;

  const arg = call.body.trim();
  if (!arg.startsWith('[')) return undefined;

  const array = scanBalanced(arg, 0, '[', ']');
  if (!array || arg.slice(array.end).trim()) return undefined;

  return splitTopLevelList(array.body);
}

function isOpaqueRecordMarkerExpression(
  expression: string,
  schemaExpressions: Map<string, string>,
  cache: Map<string, boolean>,
  visiting = new Set<string>()
): boolean {
  const trimmed = normalizeSchemaExpression(expression);
  if (trimmed === 'z.record(z.string(), z.unknown())' || trimmed === 'z.object({}).passthrough()') return true;

  const arms = unionArmsForExpression(trimmed);
  if (arms) {
    return (
      arms.length > 0 && arms.every(arm => isOpaqueRecordMarkerExpression(arm, schemaExpressions, cache, visiting))
    );
  }

  const named = trimmed.match(/^(\w+Schema)$/)?.[1];
  if (!named) return false;
  if (cache.has(named)) return cache.get(named) ?? false;
  if (visiting.has(named)) return false;

  const namedExpression = schemaExpressions.get(named);
  if (!namedExpression) return false;

  visiting.add(named);
  const result = isOpaqueRecordMarkerExpression(namedExpression, schemaExpressions, cache, visiting);
  visiting.delete(named);
  cache.set(named, result);
  return result;
}

function isOpaqueMarkerUnion(
  expression: string,
  schemaExpressions: Map<string, string>,
  markerCache: Map<string, boolean>,
  visiting = new Set<string>()
): boolean {
  const trimmed = normalizeSchemaExpression(expression);
  const named = trimmed.match(/^(\w+Schema)$/)?.[1];
  if (named) {
    if (visiting.has(named)) return false;
    const namedExpression = schemaExpressions.get(named);
    if (!namedExpression) return false;

    visiting.add(named);
    const result = isOpaqueMarkerUnion(namedExpression, schemaExpressions, markerCache, visiting);
    visiting.delete(named);
    return result;
  }

  const arms = unionArmsForExpression(trimmed);
  return (
    arms !== undefined &&
    arms.length > 0 &&
    arms.every(arm => isOpaqueRecordMarkerExpression(arm, schemaExpressions, markerCache))
  );
}

function rewriteLeadingMarkerUnionObjectAnd(
  expression: string,
  schemaExpressions: Map<string, string>,
  shapeCache: Map<string, ObjectShape | undefined>,
  markerCache: Map<string, boolean>
): string {
  let depth = 0;

  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    const literalEnd = skipQuotedOrRegexLiteral(expression, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }

    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (depth === 0 && expression.startsWith('.and(', i)) {
      const base = expression.slice(0, i);
      const arg = scanBalanced(expression, i + '.and'.length);
      if (!arg) return expression;

      if (
        isOpaqueRecordMarkerExpression(base, schemaExpressions, markerCache) &&
        isOpaqueMarkerUnion(arg.body, schemaExpressions, markerCache)
      ) {
        const remainder = expression.slice(arg.end);
        if (remainder.startsWith('.and(')) {
          const objectArg = scanBalanced(remainder, '.and'.length);
          const objectShape = objectArg
            ? schemaShapeForExpression(objectArg.body, schemaExpressions, shapeCache)
            : undefined;
          if (objectArg && objectShape) return objectArg.body + remainder.slice(objectArg.end);
        }
      }

      if (isOpaqueMarkerUnion(base, schemaExpressions, markerCache)) {
        const argShape = schemaShapeForExpression(arg.body, schemaExpressions, shapeCache);
        if (argShape) return arg.body + expression.slice(arg.end);
      }

      return expression;
    }
  }

  return expression;
}

function postProcessMarkerUnionObjectIntersections(content: string): string {
  const schemaExpressions = extractSchemaExports(content);
  const shapeCache = new Map<string, ObjectShape | undefined>();
  const markerCache = new Map<string, boolean>();
  let result = '';
  let lastIndex = 0;

  for (const { name, expressionStart, expressionEnd } of findSchemaExportExpressions(content)) {
    const expression = schemaExpressions.get(name);
    if (!expression) continue;

    const rewritten = rewriteLeadingMarkerUnionObjectAnd(expression, schemaExpressions, shapeCache, markerCache);

    result += content.slice(lastIndex, expressionStart) + rewritten;
    lastIndex = expressionEnd;
  }

  result += content.slice(lastIndex);
  return result;
}

function topLevelAndOperands(expression: string): string[] | undefined {
  let depth = 0;
  let firstAnd = -1;
  for (let i = 0; i < expression.length; i++) {
    const literalEnd = skipQuotedOrRegexLiteral(expression, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }
    const ch = expression[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (depth === 0 && expression.startsWith('.and(', i)) {
      firstAnd = i;
      break;
    }
  }
  if (firstAnd < 0) return [expression.trim()];

  const operands = [expression.slice(0, firstAnd).trim()];
  let cursor = firstAnd;
  while (cursor < expression.length) {
    cursor = skipWhitespace(expression, cursor);
    if (!expression.startsWith('.and(', cursor)) return undefined;
    const argument = scanBalanced(expression, cursor + '.and'.length);
    if (!argument) return undefined;
    operands.push(argument.body.trim());
    cursor = argument.end;
  }
  return operands;
}

/**
 * Collapse repeated Product format/placement and published-post asset
 * intersection operands introduced when json-schema-to-typescript follows the
 * same dereferenced allOf layers through compatibility aliases. Re-validating
 * an identical pure object or union adds no semantics, but zod-openapi expands
 * every copy recursively, and each copy deepens `z.infer`: the published-post
 * asset's nine copies made inferring Collection, ListProducts and RegistryFeed
 * schemas exceed TypeScript's instantiation depth (TS2589, #3472).
 */
function postProcessRepeatedProductIntersections(content: string): string {
  let result = content;

  for (const schemaName of ['ProductFormatDeclarationSchema', 'PlacementSchema', 'PublishedPostAssetSchema']) {
    const target = findSchemaExportExpressions(result).find(entry => entry.name === schemaName);
    if (!target) throw new Error(`postProcessRepeatedProductIntersections: ${schemaName} export not found.`);
    const operands = topLevelAndOperands(target.expression);
    if (!operands) throw new Error(`postProcessRepeatedProductIntersections: could not parse ${schemaName}.`);

    const seen = new Set<string>();
    const unique = operands.filter(operand => {
      const exact = operand.trim();
      if (seen.has(exact)) return false;
      seen.add(exact);
      return true;
    });

    if (schemaName === 'ProductFormatDeclarationSchema' && unique.length === 3 && unique.length < operands.length) {
      const exactOperands = operands.map(operand => operand.trim());
      const [commonA, formatUnion, commonB] = unique;
      const expected = [commonA, formatUnion, commonB, formatUnion, commonB, formatUnion, commonB, formatUnion];
      if (
        exactOperands.length !== expected.length ||
        exactOperands.some((operand, index) => operand !== expected[index]) ||
        !commonA?.endsWith(`.merge(${commonB})`)
      ) {
        const classes: string[] = [];
        const classByOperand = new Map<string, string>();
        for (const operand of exactOperands) {
          const label = classByOperand.get(operand) ?? String.fromCharCode(65 + classByOperand.size);
          classByOperand.set(operand, label);
          classes.push(label);
        }
        throw new Error(
          `postProcessRepeatedProductIntersections: ProductFormatDeclaration no longer matches the verified repeated allOf projection (${classes.join('')}).`
        );
      }
      unique.pop();
      // Zod 4.6 distributes an unannotated object/union intersection across
      // every union arm, duplicating these shared constraints in OpenAPI.
      // Describe the common operand so the two allOf members stay distinct.
      unique[0] = `${commonA}.describe("Common constraints for every product format.")`;
    }

    if (unique.length === operands.length) continue;
    const rewritten = unique.slice(1).reduce((chain, operand) => `${chain}.and(${operand})`, unique[0]!);
    result = result.slice(0, target.expressionStart) + rewritten + result.slice(target.expressionEnd);
  }

  return result;
}

const UNION_INTERSECTION_OPERAND_DESCRIPTION = 'Must also satisfy at least one of these alternatives.';

/**
 * Keep `A.and(z.union([X, Y]))` rendering as one JSON Schema `allOf`.
 *
 * Zod 4.6's `toJSONSchema` folds an intersection whose members are plain
 * objects, and distributes it over a union operand: `A & (X | Y)` is emitted
 * as `(A & X) | (A & Y)`. The two forms validate the same values, but the
 * distributed form copies `A` into every union branch, so the Product format
 * declaration (base object x 16 format kinds) more than doubles every
 * OpenAPI/JSON Schema document that reaches it. Zod skips the fold when the
 * union carries an annotation, so every inline union used as an intersection
 * operand gets a description. Validation is unchanged; earlier Zod versions
 * already render the `allOf` and only gain the description.
 */
function postProcessUnionIntersectionOperands(content: string): string {
  const describe = `.describe(${JSON.stringify(UNION_INTERSECTION_OPERAND_DESCRIPTION)})`;
  let result = '';
  let lastIndex = 0;

  for (const { expression, expressionStart, expressionEnd } of findSchemaExportExpressions(content)) {
    const insertions: number[] = [];
    for (let i = 0; i < expression.length; i++) {
      const literalEnd = skipQuotedOrRegexLiteral(expression, i);
      if (literalEnd !== undefined) {
        i = literalEnd - 1;
        continue;
      }
      if (!expression.startsWith('z.union(', i) || /[\w$.]/.test(expression[i - 1] ?? '')) continue;

      const call = scanBalanced(expression, i + 'z.union'.length);
      if (!call) continue;
      const after = skipWhitespace(expression, call.end);
      if (expression.startsWith('.describe(', after) || expression.startsWith('.meta(', after)) continue;

      const isLeftOperand = expression.startsWith('.and(', after);
      let before = i - 1;
      while (before >= 0 && /\s/.test(expression[before]!)) before--;
      const isRightOperand = expression.slice(0, before + 1).endsWith('.and(') && expression[after] === ')';
      if (isLeftOperand || isRightOperand) insertions.push(call.end);
    }

    let rewritten = expression;
    for (const position of insertions.sort((a, b) => b - a)) {
      rewritten = rewritten.slice(0, position) + describe + rewritten.slice(position);
    }
    result += content.slice(lastIndex, expressionStart) + rewritten;
    lastIndex = expressionEnd;
  }

  result += content.slice(lastIndex);
  return result;
}

/**
 * Rewrite `A.and(B)` to `A.merge(B)` wherever both operands are object shapes
 * and the merge validates exactly what the intersection does (`canSafelyMerge`),
 * so public object schemas keep `.shape`, `.extend()`, `.pick()` and `.omit()`.
 *
 * With `propagate`, iterate to a fixpoint: when the pass turns a schema's whole
 * intersection into a merge chain it records the merged shape, so a schema that
 * composes that one (a submitted body composing the protocol envelope, which
 * composes the version envelope) is rewritten on the next iteration. Only use
 * it once later passes no longer add refinements to object schemas, because
 * Zod refuses `.merge()` on a refined object.
 */
function postProcessObjectIntersections(content: string, options: { propagate?: boolean } = {}): string {
  const derivedShapes = new Map<string, ObjectShape>();
  // Without propagation, derived shapes are neither recorded nor consulted.
  const recorded = options.propagate ? derivedShapes : new Map<string, ObjectShape>();
  let rewritten = content;
  while (true) {
    const next = rewriteNamedObjectAndsToFixpoint(
      rewriteTopLevelObjectAndsInExports(rewritten, recorded),
      derivedShapes
    );
    if (!options.propagate || next === rewritten) return next;
    rewritten = next;
  }
}

function rewriteTopLevelObjectAndsInExports(content: string, derivedShapes: Map<string, ObjectShape>): string {
  const schemaExpressions = extractSchemaExports(content);
  const shapeCache = new Map<string, ObjectShape | undefined>(derivedShapes);
  let result = '';
  let lastIndex = 0;

  for (const { name, expressionStart, expressionEnd } of findSchemaExportExpressions(content)) {
    const expression = schemaExpressions.get(name);
    if (!expression) continue;

    const rewritten = rewriteTopLevelObjectAnds(expression, schemaExpressions, shapeCache, shape =>
      derivedShapes.set(name, shape)
    );
    // A schema that is already a plain merge chain (merged by an earlier pass)
    // also has a known shape. `derivedShapes` is only consulted when propagating.
    if (rewritten === expression && !derivedShapes.has(name)) {
      const shape = baseShapeForExpression(expression, schemaExpressions, shapeCache);
      if (shape && splitTopLevelMergeChain(expression.trim())) derivedShapes.set(name, shape);
    }

    result += content.slice(lastIndex, expressionStart) + rewritten;
    lastIndex = expressionEnd;
  }

  result += content.slice(lastIndex);
  return result;
}

function rewriteNamedObjectAndsToFixpoint(content: string, derivedShapes: ReadonlyMap<string, ObjectShape>): string {
  let rewritten = content;
  while (true) {
    const next = rewriteNamedObjectAnds(rewritten, derivedShapes);
    if (next === rewritten) return rewritten;
    rewritten = next;
  }
}

/**
 * Keep the beta.6 image-format motion narrowing object-shaped.
 *
 * The source type intersects a narrow image-only motion_level with the shared
 * canonical-format object, whose motion_level enum is broader. A normal Zod
 * merge would let the broader property overwrite the narrowing, while `.and()`
 * loses the public ZodObject composition helpers. Remove the broad property
 * before merging the narrow object so runtime validation and object helpers are
 * both preserved.
 */
function postProcessCanonicalImageMotionNarrowing(content: string): string {
  const target = findSchemaExportExpressions(content).find(entry => entry.name === 'CanonicalFormatImageSchema');
  if (!target) throw new Error('postProcessCanonicalImageMotionNarrowing: schema export not found.');
  const expression = content.slice(target.expressionStart, target.expressionEnd);
  let depth = 0;

  for (let i = 0; i < expression.length; i++) {
    const literalEnd = skipQuotedOrRegexLiteral(expression, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }
    const ch = expression[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (depth === 0 && expression.startsWith('.and(', i)) {
      const broad = scanBalanced(expression, i + '.and'.length);
      if (!broad || expression.slice(broad.end).trim()) break;
      const narrow = expression.slice(0, i);
      const rewritten = `${broad.body}.omit({ motion_level: true }).merge(${narrow})`;
      return content.slice(0, target.expressionStart) + rewritten + content.slice(target.expressionEnd);
    }
  }

  throw new Error('postProcessCanonicalImageMotionNarrowing: expected a top-level object intersection.');
}

/** Restore beta.6 reporting constraints that the general compatibility loosening intentionally drops. */
function postProcessBeta6ReportingConstraints(
  content: string,
  readSource: SourceSchemaReader = sourceSchemaAt
): string {
  let result = content;

  const requestedMetrics = 'requested_metrics: z.array(AvailableMetricSchema).optional(),';
  if (!result.includes(requestedMetrics)) {
    throw new Error('postProcessBeta6ReportingConstraints: requested_metrics projection not found.');
  }
  result = result.replace(
    requestedMetrics,
    `requested_metrics: z.array(AvailableMetricSchema).min(1).refine(
        values => new Set(values).size === values.length,
        { message: "requested_metrics must contain unique metrics" }
    ).optional(),`
  );

  const delivery = findSchemaExportExpressions(result).find(entry => entry.name === 'DeliveryMetricsSchema');
  if (!delivery) throw new Error('postProcessBeta6ReportingConstraints: DeliveryMetricsSchema not found.');
  const deliveryExpression = result.slice(delivery.expressionStart, delivery.expressionEnd);
  const threshold = 'threshold_seconds: z.number(),';
  if (!deliveryExpression.includes(threshold)) {
    throw new Error('postProcessBeta6ReportingConstraints: time-based view threshold not found.');
  }
  result =
    result.slice(0, delivery.expressionStart) +
    deliveryExpression.replace(threshold, 'threshold_seconds: z.number().gt(0),') +
    result.slice(delivery.expressionEnd);

  const qualifier = findSchemaExportExpressions(result).find(entry => entry.name === 'CanonicalMetricQualifierSchema');
  if (!qualifier) throw new Error('postProcessBeta6ReportingConstraints: CanonicalMetricQualifierSchema not found.');
  const qualifierExpression = result.slice(qualifier.expressionStart, qualifier.expressionEnd);
  if (!qualifierExpression.endsWith('.passthrough()')) {
    throw new Error('postProcessBeta6ReportingConstraints: qualifier is no longer a passthrough object.');
  }
  // The qualifier is a closed join key while its source keeps it closed.
  result =
    result.slice(0, qualifier.expressionStart) +
    qualifierExpression.replace(
      /\.passthrough\(\)$/,
      sourceUnknownKeyPolicy(readSource('core/canonical-metric-qualifier.json'))
    ) +
    result.slice(qualifier.expressionEnd);

  const canonicalQualifierBody = `z.object({
        viewability_standard: ViewabilityStandardSchema.optional(),
        completion_source: CompletionSourceSchema.optional(),
        attribution_methodology: AttributionMethodologySchema.optional(),
        attribution_window: DurationSchema.optional(),
        lift_dimension: LiftDimensionSchema.optional()
    }).passthrough()`;
  const qualifierEnd = findSchemaExportExpressions(result).find(
    entry => entry.name === 'CanonicalMetricQualifierSchema'
  )!.expressionEnd;
  const tail = result.slice(qualifierEnd).replaceAll(canonicalQualifierBody, 'CanonicalMetricQualifierSchema');
  result = result.slice(0, qualifierEnd) + tail;

  const vendorMetric = findSchemaExportExpressions(result).find(entry => entry.name === 'VendorMetricValueSchema');
  if (
    !vendorMetric ||
    !result
      .slice(vendorMetric.expressionStart, vendorMetric.expressionEnd)
      .includes('qualifier: CanonicalMetricQualifierSchema.optional()')
  ) {
    throw new Error('postProcessBeta6ReportingConstraints: VendorMetricValue qualifier was not canonicalized.');
  }

  const deliveryAggregate = findSchemaExportExpressions(result).find(
    entry => entry.name === 'DeliveryMetricAggregateSchema'
  );
  if (!deliveryAggregate) {
    throw new Error('postProcessBeta6ReportingConstraints: DeliveryMetricAggregateSchema not found.');
  }
  let aggregateExpression = result.slice(deliveryAggregate.expressionStart, deliveryAggregate.expressionEnd);
  const inlineQualifier = `z.object({
            viewability_standard: ViewabilityStandardSchema.optional(),
            completion_source: CompletionSourceSchema.optional(),
            attribution_methodology: AttributionMethodologySchema.optional(),
            attribution_window: DurationSchema.optional(),
            lift_dimension: LiftDimensionSchema.optional()
        }).passthrough()`;
  const inlineQualifierCount = aggregateExpression.split(inlineQualifier).length - 1;
  if (inlineQualifierCount !== 2) {
    throw new Error(
      `postProcessBeta6ReportingConstraints: expected two aggregate qualifier projections, found ${inlineQualifierCount}.`
    );
  }
  aggregateExpression = aggregateExpression.replaceAll(inlineQualifier, 'CanonicalMetricQualifierSchema');
  aggregateExpression += `.superRefine((row, ctx) => {
    if (row.scope !== "standard") return;
    const requiredComponents: Record<string, string[]> = {
        viewable_rate: ["measurable_impressions", "viewable_impressions"],
        completion_rate: ["impressions", "completed_views"],
        cost_per_acquisition: ["spend", "conversions"],
        roas: ["spend", "conversion_value"]
    };
    for (const field of requiredComponents[row.metric_id] ?? []) {
        if ((row as unknown as Record<string, unknown>)[field] === undefined) {
            ctx.addIssue({ code: "custom", path: [field], message: \`\${field} is required for \${row.metric_id}\` });
        }
    }
})`;
  result =
    result.slice(0, deliveryAggregate.expressionStart) +
    aggregateExpression +
    result.slice(deliveryAggregate.expressionEnd);

  return result;
}

/** Keep compact product format options aligned with the beta.6 canonical-kind vocabulary. */
function postProcessBeta6CanonicalFormatOptionKinds(content: string): string {
  const target = findSchemaExportExpressions(content).find(entry => entry.name === 'CanonicalFormatOptionSchema');
  if (!target) throw new Error('postProcessBeta6CanonicalFormatOptionKinds: schema export not found.');
  let expression = content.slice(target.expressionStart, target.expressionEnd);
  if (expression.includes('z.literal("seller_rendered_stateful_display")')) return content;

  const finalOldKind = 'z.literal("agent_placement"), z.literal("custom")';
  const occurrences = expression.split(finalOldKind).length - 1;
  if (occurrences < 1) {
    throw new Error('postProcessBeta6CanonicalFormatOptionKinds: canonical format-kind union not found.');
  }
  expression = expression.replaceAll(
    finalOldKind,
    'z.literal("agent_placement"), z.literal("seller_rendered_stateful_display"), z.literal("coordinated_placements"), z.literal("custom")'
  );
  return content.slice(0, target.expressionStart) + expression + content.slice(target.expressionEnd);
}

function postProcessObjectUnionIntersections(content: string): string {
  const schemaExpressions = extractSchemaExports(content);
  const shapeCache = new Map<string, ObjectShape | undefined>();
  let result = '';
  let lastIndex = 0;

  for (const { name, expressionStart, expressionEnd } of findSchemaExportExpressions(content)) {
    const expression = schemaExpressions.get(name);
    if (!expression) continue;

    const rewritten = name.endsWith('RequestSchema')
      ? rewriteObjectUnionIntersection(expression, schemaExpressions, shapeCache)
      : expression;

    result += content.slice(lastIndex, expressionStart) + rewritten;
    lastIndex = expressionEnd;
  }

  result += content.slice(lastIndex);
  return result;
}

function rewriteObjectUnionIntersection(
  expression: string,
  schemaExpressions: Map<string, string>,
  shapeCache: Map<string, ObjectShape | undefined>
): string {
  let depth = 0;

  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    const literalEnd = skipQuotedOrRegexLiteral(expression, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
      continue;
    }

    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (depth === 0 && expression.startsWith('.and(', i)) {
      const base = expression.slice(0, i);
      const arg = scanBalanced(expression, i + '.and'.length);
      if (!arg) return expression;

      const trailing = expression.slice(arg.end).trim();
      if (trailing) return expression;

      const baseShape = schemaShapeForExpression(base, schemaExpressions, shapeCache);
      const arms = unionArmsForExpression(arg.body);
      if (!baseShape || !arms?.length) return expression;

      const mergedArms: string[] = [];
      for (const arm of arms) {
        const armShape = schemaShapeForExpression(arm, schemaExpressions, shapeCache);
        if (!armShape || !canSafelyMerge(baseShape, armShape, schemaExpressions)) return expression;
        mergedArms.push(`${base}.merge(${arm})`);
      }

      return `z.union([${mergedArms.join(', ')}])`;
    }
  }

  return expression;
}

function rewriteTopLevelObjectAnds(
  expression: string,
  schemaExpressions: Map<string, string>,
  shapeCache: Map<string, ObjectShape | undefined>,
  onFullyMerged?: (shape: ObjectShape) => void
): string {
  let result = '';
  let depth = 0;
  let i = 0;
  let currentShape: ObjectShape | undefined;
  let baseStart = 0;

  while (i < expression.length) {
    const ch = expression[i];
    const literalEnd = skipQuotedOrRegexLiteral(expression, i);
    if (literalEnd !== undefined) {
      i = literalEnd - 1;
    } else if (ch === '(' || ch === '{' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      depth--;
    } else if (depth === 0 && expression.startsWith('.and(', i)) {
      if (!result) {
        const base = expression.slice(baseStart, i);
        result = base;
        currentShape = baseShapeForExpression(base, schemaExpressions, shapeCache);
      }

      const arg = scanBalanced(expression, i + '.and'.length);
      if (!arg) break;

      const argShape = schemaShapeForExpression(arg.body, schemaExpressions, shapeCache);
      if (currentShape && argShape && canSafelyMerge(currentShape, argShape, schemaExpressions)) {
        result += `.merge(${arg.body})`;
        currentShape = mergeShapes(currentShape, argShape);
      } else {
        result += `.and(${arg.body})`;
        currentShape = undefined;
      }
      i = arg.end;
      baseStart = i;
      continue;
    }
    i++;
  }

  if (!result) return expression;
  const tail = expression.slice(baseStart);
  if (currentShape && !tail.trim()) onFullyMerged?.(currentShape);
  result += tail;
  return result;
}

function rewriteNamedObjectAnds(content: string, derivedShapes?: ReadonlyMap<string, ObjectShape>): string {
  const schemaExpressions = extractSchemaExports(content);
  const shapeCache = new Map<string, ObjectShape | undefined>(derivedShapes ?? []);
  const namedAndRegex = /\b(\w+Schema)\.and\(/g;
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = namedAndRegex.exec(content))) {
    const schemaName = match[1];
    const openIndex = match.index + `${schemaName}.and`.length;
    const arg = scanBalanced(content, openIndex);
    if (!arg) continue;

    const leftShape = schemaShapeForExpression(schemaName, schemaExpressions, shapeCache);
    const rightShape = schemaShapeForExpression(arg.body, schemaExpressions, shapeCache);

    result += content.slice(lastIndex, match.index);
    if (leftShape && rightShape && canSafelyMerge(leftShape, rightShape, schemaExpressions)) {
      result += `${schemaName}.merge(${arg.body})`;
    } else {
      result += content.slice(match.index, arg.end);
    }

    lastIndex = arg.end;
    namedAndRegex.lastIndex = arg.end;
  }

  result += content.slice(lastIndex);
  return result;
}

// Write file only if content differs (excluding timestamp)
function writeFileIfChanged(filePath: string, newContent: string): boolean {
  const contentWithoutTimestamp = (content: string) => {
    return content.replace(/\/\/ Generated at: .*?\n/, '// Generated at: [TIMESTAMP]\n');
  };

  let hasChanged = true;
  if (existsSync(filePath)) {
    const existingContent = readFileSync(filePath, 'utf8');
    const existingWithoutTimestamp = contentWithoutTimestamp(existingContent);
    const newWithoutTimestamp = contentWithoutTimestamp(newContent);

    if (existingWithoutTimestamp === newWithoutTimestamp) {
      hasChanged = false;
    }
  }

  if (hasChanged) {
    writeFileSync(filePath, newContent);
  }

  return hasChanged;
}

const BACKWARD_COMPAT_SCHEMA_ALIASES: Array<{
  oldName: string;
  newName: string;
  reason: string;
}> = [
  ...Array.from({ length: 12 }, (_, index) => ({
    oldName: `BrandReference${index + 1}`,
    newName: 'BrandReference',
    reason: 'SDK 14 beta exported this numbered codegen compatibility alias.',
  })),
  ...(
    [
      ['BusinessEntity1', 'BusinessEntity'],
      ['MeasurementTerms1', 'MeasurementTerms'],
      ['None1', 'None'],
      ['None2', 'None'],
      ['PlatformExtensionReference1', 'PlatformExtensionReference'],
      ['Product1', 'Product'],
      ['Property1', 'Property'],
    ] as const
  ).map(([oldName, newName]) => ({
    oldName,
    newName,
    reason: 'SDK 14 beta exported this numbered codegen compatibility alias.',
  })),
  {
    oldName: 'SignalCatalogType',
    newName: 'SignalAvailabilityType',
    reason: 'AdCP 3.1 renamed SignalCatalogType to SignalAvailabilityType.',
  },
  {
    oldName: 'IdentityMatchResponse',
    newName: 'IdentityMatchResponseRouterPublisher',
    reason: 'AdCP 3.1.10 renamed the publisher-facing response to distinguish it from the provider hop.',
  },
  {
    oldName: 'ContextMatchResponse',
    newName: 'ContextMatchResponseRouterPublisher',
    reason: 'AdCP 3.2 names the publisher-facing context-match response by hop.',
  },
  {
    oldName: 'OutcomeMeasurementDeprecated',
    newName: 'OutcomeMeasurement',
    reason: 'SDK 13 exported the 3.1 compatibility name.',
  },
  ...['CreateMediaBuy', 'UpdateMediaBuy', 'SyncCatalogs', 'BuildCreative', 'SyncCreatives'].map(baseName => ({
    oldName: `${baseName}AsyncSubmitted`,
    newName: `${baseName}Submitted`,
    reason: 'AdCP 3.2 shortened submitted response type names.',
  })),
];

function addBackwardCompatSchemaAliases(content: string): string {
  let output = content;
  for (const { oldName, newName, reason } of BACKWARD_COMPAT_SCHEMA_ALIASES) {
    const oldSchema = `${oldName}Schema`;
    const newSchema = `${newName}Schema`;
    if (new RegExp(`^export const ${oldSchema}\\b`, 'm').test(output)) continue;
    const declarationStart = output.search(new RegExp(`^export const ${newSchema} =`, 'm'));
    if (declarationStart === -1) continue;
    const declarationEnd = output.indexOf('\n\nexport const ', declarationStart);
    if (declarationEnd === -1) continue;
    const alias = `/** @deprecated ${reason} */\nexport const ${oldSchema} = ${newSchema};\n`;
    output = `${output.slice(0, declarationEnd)}\n\n${alias}${output.slice(declarationEnd + 2)}`;
  }
  return output;
}

function postProcessPostalAreaSupportCatchall(content: string): string {
  return content.replace(
    /(export const PostalAreaSupportSchema = z\.object\(\{[\s\S]*?\}\)\.passthrough\(\)\.catchall\()[\s\S]*?(\);\n\nexport const \w+Schema)/m,
    `$1z.array(z.union([z.literal("postal_code"), z.literal("custom")]))).superRefine((value, ctx) => {
    const legacyPostalSystems = new Set([
        "us_zip",
        "us_zip_plus_four",
        "gb_outward",
        "gb_full",
        "ca_fsa",
        "ca_full",
        "de_plz",
        "fr_code_postal",
        "au_postcode",
        "ch_plz",
        "at_plz"
    ]);
    for (const key of Object.keys(value)) {
        if (/^[A-Z]{2}$/.test(key) || legacyPostalSystems.has(key)) continue;
        ctx.addIssue({
            code: "custom",
            path: [key],
            message: "PostalAreaSupport keys must be ISO 3166-1 alpha-2 country codes or deprecated legacy postal-system aliases"
        });
    }
}$2`
  );
}

async function generateZodSchemas() {
  console.log('🔄 Generating Zod v4 schemas from TypeScript types...');
  console.log(`📥 Core source: ${CORE_SOURCE_FILE}`);
  console.log(`📥 Tools source: ${TOOLS_SOURCE_FILE}`);
  console.log(`📤 Output: ${OUTPUT_FILE}`);

  if (!existsSync(CORE_SOURCE_FILE)) {
    console.error(`❌ Core source file not found: ${CORE_SOURCE_FILE}`);
    console.error('   Please run "npm run generate-types" first.');
    process.exit(1);
  }

  if (!existsSync(TOOLS_SOURCE_FILE)) {
    console.error(`❌ Tools source file not found: ${TOOLS_SOURCE_FILE}`);
    console.error('   Please run "npm run generate-types" first.');
    process.exit(1);
  }

  try {
    // Read the TypeScript sources
    const coreContent = readFileSync(CORE_SOURCE_FILE, 'utf8');
    const toolsContent = readFileSync(TOOLS_SOURCE_FILE, 'utf8');

    // tools.generated.ts imports a handful of *AssetRequirements types from
    // core.generated.ts (injected by scripts/generate-types.ts so the standalone
    // file typechecks) and may re-export core-owned compatibility aliases. Since
    // we concatenate both sources for ts-to-zod, those cross-file statements are
    // redundant — worse, ts-to-zod treats imported names as external and emits
    // `z.any()` stubs even when the actual interfaces are present in the combined
    // source. Strip cross-file imports/re-exports before merging.
    const toolsWithoutCrossImports = toolsContent.replace(
      /^(?:import type|export type) \{[^}]*\} from ['"]\.\/core\.generated['"]; ?\n+/gm,
      ''
    );
    // Defensive: if the injector in scripts/generate-types.ts ever changes shape
    // (different specifier, single-line form, etc.), the strip would silently
    // no-op and we'd regress back to z.any() stubs. Fail loudly instead.
    if (toolsWithoutCrossImports.includes("from './core.generated'")) {
      throw new Error(
        "generate-zod-from-ts: cross-file `import type { ... } from './core.generated'` " +
          'survived the strip. Update the regex in this file or the injector in ' +
          'scripts/generate-types.ts — letting it through degrades the matching schemas to z.any().'
      );
    }

    // Merge both sources so cross-file type dependencies can be resolved
    const combinedSource = relaxArrayCardinalityTypes(
      `${coreContent}\n\n// ====== TOOL TYPES ======\n\n${toolsWithoutCrossImports}`
    );

    console.log('📦 Generating Zod schemas for all types...');

    // Generate schemas for ALL types - no filter needed
    // This ensures all dependencies are available and avoids missing schema bugs
    const result = generate({
      sourceText: combinedSource,
      skipParseJSDoc: false,
      getSchemaName: name => `${name}Schema`,
    });

    // Check for generation errors and log warnings
    // Note: Some complex discriminated unions may fail Zod generation but still have valid TypeScript types
    // This is acceptable - TypeScript provides compile-time validation, Zod provides runtime validation
    if (result.errors.length > 0) {
      console.warn('⚠️  Some schemas could not be generated (this is non-fatal):');
      result.errors.forEach(error => console.warn(`   ${error}`));
      console.warn('\n💡 These schemas use complex discriminated unions not supported by ts-to-zod.');
      console.warn('   TypeScript types are still enforced at compile-time.');
      console.warn('   Runtime validation will fall back to TypeScript type checking.\n');
    }

    // Get the generated Zod schemas
    let zodSchemas = result.getZodSchemasFile();

    // Post-process: Convert .optional() to .nullish() for PackageSchema fields
    // This is needed because real-world API responses (e.g., Yahoo webhook) send explicit
    // null values for optional fields, but ts-to-zod generates .optional() which only
    // accepts undefined, not null. Using .nullish() accepts both undefined and null.
    // Note: we intentionally keep .optional() (NOT .nullish()) so Zod schemas match
    // TypeScript types. Callers that need to accept null from external APIs should use
    // .nullish() at the call site, not globally in every schema.

    // Post-process: Fix broken imports from "undefined" (recursive types with z.lazy())
    zodSchemas = postProcessUndefinedImports(zodSchemas);

    // Some nested array constraints lose their JSDoc provenance in the
    // JSON-Schema-to-TypeScript projection. Normalize the remaining exact
    // homogeneous tuple/rest representation without touching fixed tuples.
    zodSchemas = postProcessTupleRestArrays(zodSchemas);

    // ts-to-zod does not natively support @maxItems JSDoc. Recover the
    // retained JSON Schema provenance from the generated TS source and apply
    // the bound to the corresponding ZodArray validators.
    zodSchemas = postProcessArrayMaxItems(zodSchemas, combinedSource);
    zodSchemas = postProcessArrayMaxItems(zodSchemas, combinedSource, 'min');

    // Post-process: Replace z.union([z.unknown(), z.undefined()]) with z.unknown().
    // ts-to-zod generates the union for Record<string, unknown> types, but z.undefined()
    // has no JSON Schema representation, breaking MCP SDK's toJSONSchema() conversion.
    zodSchemas = postProcessUndefinedUnions(zodSchemas);

    // Post-process: Drop unsupported `.max()`/`.min()`/`.length()` calls on
    // z.record() emitted from object property-count JSDoc.
    zodSchemas = postProcessRecordSizeConstraints(zodSchemas);

    // Post-process: Strip .and(z.record(z.string(), z.unknown())) from object schemas.
    // These intersections come from TypeScript index signatures and are redundant with
    // .passthrough(). They also create ZodIntersection types that lose .shape access.
    // Must run after postProcessUndefinedUnions (which normalizes the record value type).
    zodSchemas = postProcessRecordIntersections(zodSchemas);
    zodSchemas = postProcessPrimitiveIntersections(zodSchemas);

    // Post-process: Add .passthrough() to all z.object() schemas so unknown keys are preserved.
    // Agents may return extra/platform-specific fields not in the schema. Without passthrough,
    // Zod strips those fields, causing data loss for consumers who need them.
    zodSchemas = postProcessForPassthrough(zodSchemas);

    // Preserve arbitrary JSON transformer values after ts-to-zod narrows
    // nested `unknown` properties to open objects.
    zodSchemas = postProcessTransformerParamJsonValues(zodSchemas);

    // String-only JSON Schema constraints on object|string unions must stay
    // attached to the string arm; applying them to z.union() crashes Zod.
    // Run after passthrough normalization so the object arm has its final form.
    zodSchemas = postProcessUnionStringLengthConstraints(zodSchemas);
    zodSchemas = postProcessForecastRangeConstraint(zodSchemas);
    zodSchemas = postProcessPriceBreakdownConstraints(zodSchemas);
    zodSchemas = postProcessBeta4OfferAndOutcomeConstraints(zodSchemas);
    zodSchemas = postProcessCanonicalSharedConstraints(zodSchemas);
    zodSchemas = postProcessSignalTargetingExpressionConstraints(zodSchemas);
    zodSchemas = postProcessPreviewCreativeRequestConstraints(zodSchemas);

    // Placement presentation is a closed, non-executable document boundary.
    // Restore strictness, integer/cardinality rules, and canvas geometry lost
    // in the TypeScript projection, plus adjacent asset-size constraints.
    zodSchemas = postProcessPlacementPresentationRuntimeConstraints(zodSchemas);

    // Trusted Match request schemas are closed privacy-boundary contracts.
    // Unlike ordinary AdCP tool payloads, accepting unknown root/nested fields
    // can mix context and identity signals across separated paths.
    zodSchemas = postProcessTrustedMatchPrivacyBoundaryStrictness(zodSchemas);

    // Trusted Match 3.1.10 splits provider→router and router→publisher
    // responses. Preserve the source JSON Schema's hop exclusions, cardinality,
    // property-name constraints, and provider-registration conditionals.
    zodSchemas = postProcessTrustedMatchResponseSchemas(zodSchemas);

    // Post-process: Collapse marker-only union/object intersections.
    // ProductSchema currently intersects opaque V1/V2 marker records with its real object shape.
    // While those marker schemas are just z.record(z.string(), z.unknown()), the union adds no
    // validation beyond passthrough object semantics and only removes .extend/.omit/.pick helpers.
    // When the marker schemas gain real fields, this pass stops firing and preserves the richer
    // intersection for maintainers to handle deliberately.
    zodSchemas = postProcessMarkerUnionObjectIntersections(zodSchemas);
    zodSchemas = postProcessCanonicalFormatMarkerIntersections(zodSchemas);
    zodSchemas = postProcessCanonicalFormatSlots(zodSchemas);
    zodSchemas = postProcessCreativeBriefRequiredDisclosures(zodSchemas);
    zodSchemas = postProcessPostalCountrySystemSchema(zodSchemas);
    zodSchemas = postProcessPostalAreaValues(zodSchemas);
    zodSchemas = postProcessCompatibilityPurchaseCoordinatorInput(zodSchemas);
    zodSchemas = postProcessLegacyPurchaseContinuationResponse(
      zodSchemas,
      Object.hasOwn(sourceSchemaAt('media-buy/request-proposals-response.json', '/properties'), 'purchase_continuation')
    );
    const reportingStatusResponseSource = JSON.parse(
      readFileSync(
        path.join(__dirname, '../schemas/cache/latest/bundled/media-buy/get-reporting-status-response.json'),
        'utf8'
      )
    );
    const reportingStatusRequiredByView = reportingStatusViewRequiredFields(reportingStatusResponseSource);
    const reportingStatusClosedStructuresBySource = reportingStatusClosedStructures(reportingStatusResponseSource);
    const reportingFileManifestClosedStructuresBySource = reportingFileManifestClosedStructures(
      JSON.parse(
        readFileSync(path.join(__dirname, '../schemas/cache/latest/core/reporting-file-manifest.json'), 'utf8')
      ),
      sourceSchemaDocumentsById(path.join(__dirname, '../schemas/cache/latest'))
    );
    const refineResponseSource = JSON.parse(
      readFileSync(
        path.join(__dirname, '../schemas/cache/latest/bundled/media-buy/refine-proposals-response.json'),
        'utf8'
      )
    );
    const verifiedCacheRoot = path.join(__dirname, '../schemas/cache/latest');
    const dereferencedRefineResponse = (await dereferenceFromVerifiedSchemaCache(
      refineResponseSource,
      verifiedCacheRoot
    )) as any;
    const canonicalProposalSource = dereferencedRefineResponse?.properties?.results?.items?.properties?.proposal;
    if (!canonicalProposalSource) {
      throw new Error('Unable to locate the bundled canonical proposal used by refine_proposals.');
    }
    // `discriminator` is an optimization hint, not a validation constraint.
    // json-schema-to-zod otherwise emits z.discriminatedUnion for arms that
    // also contain allOf intersections, which Zod 4 correctly refuses to type
    // as discriminable. Plain unions retain identical acceptance semantics.
    const seenCanonicalNodes = new WeakSet<object>();
    const removeDiscriminatorHints = (value: unknown): void => {
      if (!value || typeof value !== 'object' || seenCanonicalNodes.has(value)) return;
      seenCanonicalNodes.add(value);
      Object.values(value).forEach(removeDiscriminatorHints);
      if (Array.isArray(value)) return;
      const node = value as Record<string, any>;
      delete node.discriminator;
      // Canonical proposals and targeting state are digest-bound snapshots.
      // Parsing must not materialize annotation defaults (AdCP 3.3 added
      // `clock: "elapsed"` to SLA windows), or a parsed proposal changes bytes
      // and gains fields that older releases reject. A property schema that is
      // itself named `default` is an object, so only primitive defaults go.
      if (node.default === null || (node.default !== undefined && typeof node.default !== 'object')) {
        delete node.default;
      }
      if (node.properties && node.type === undefined) node.type = 'object';
      // json-schema-to-zod does not project draft-07 if/then/else. Rewrite
      // the logically equivalent boolean schema using the supported
      // anyOf/allOf/not vocabulary before conversion:
      //   (if AND then) OR (NOT if AND else)
      if (node.if !== undefined && node.then !== undefined) {
        const conditional =
          node.else === undefined
            ? { anyOf: [{ not: node.if }, { allOf: [node.if, node.then] }] }
            : {
                anyOf: [{ allOf: [node.if, node.then] }, { allOf: [{ not: node.if }, node.else] }],
              };
        node.allOf = [...(Array.isArray(node.allOf) ? node.allOf : []), conditional];
        delete node.if;
        delete node.then;
        delete node.else;
      }
      if (node.dependencies && typeof node.dependencies === 'object') {
        const dependencyGuards = Object.entries(node.dependencies).map(([property, dependency]) => ({
          anyOf: [
            { not: { required: [property] } },
            Array.isArray(dependency)
              ? { required: [property, ...dependency] }
              : { allOf: [{ required: [property] }, dependency] },
          ],
        }));
        node.allOf = [...(Array.isArray(node.allOf) ? node.allOf : []), ...dependencyGuards];
        delete node.dependencies;
      }
      if (node.contains !== undefined) {
        if (node.minContains !== undefined || node.maxContains !== undefined) {
          throw new Error('Canonical proposal contains minContains/maxContains; extend the Zod normalization.');
        }
        // Draft-07 `contains` means at least one item matches. Its boolean
        // equivalent uses only vocabulary supported by json-schema-to-zod:
        // NOT(array whose every item does NOT match contains).
        node.allOf = [
          ...(Array.isArray(node.allOf) ? node.allOf : []),
          { not: { type: 'array', items: { not: node.contains } } },
        ];
        delete node.contains;
      }
    };
    removeDiscriminatorHints(canonicalProposalSource);
    const canonicalRootConstraints = canonicalProposalSource.allOf;
    delete canonicalProposalSource.allOf;
    const converterOptions: { parserOverride: (schema: any) => string | void } = {
      parserOverride: (schema: any): string | void => {
        if (schema.type === 'string' && schema.format === 'date-time') {
          return 'z.string().refine(adcpJsonSchemaDateTime, "Invalid date-time")';
        }
        if (Number.isInteger(schema.minProperties) && schema.minProperties >= 0) {
          const minimum = schema.minProperties;
          const schemaWithoutMinimum = { ...schema };
          delete schemaWithoutMinimum.minProperties;
          const underlying = jsonSchemaToZod(schemaWithoutMinimum, converterOptions);
          return `${underlying}.refine((value) => Object.keys(value).length >= ${minimum}, "Object must contain at least ${minimum} propert${minimum === 1 ? 'y' : 'ies'}")`;
        }
        if (!schema.properties && Array.isArray(schema.required) && schema.required.length > 0) {
          // Keep this presence-only guard constant-time with respect to the
          // supplied value. Recursive validators such as `z.json()` can
          // overflow on deeply nested untrusted payloads, while `z.unknown()`
          // alone treats a missing key as valid on the supported Zod floor.
          const fields = schema.required
            .map(field => `${JSON.stringify(field)}: z.any().refine((value) => value !== undefined, "Required")`)
            .join(', ');
          return `z.object({ ${fields} }).passthrough()`;
        }
      },
    };
    const canonicalProposalObject = jsonSchemaToZod(canonicalProposalSource, converterOptions);
    const canonicalProposalConstraints = jsonSchemaToZod(
      { allOf: Array.isArray(canonicalRootConstraints) ? canonicalRootConstraints : [] },
      converterOptions
    );
    const exactCanonicalProposal = `(() => {
      const objectSchema = ${canonicalProposalObject};
      const exactSchema = objectSchema.superRefine((value, ctx) => {
      const checked = ${canonicalProposalConstraints}.safeParse(value);
      if (!checked.success) {
        for (const issue of checked.error.issues) {
          ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
        }
      }
      });
      return Object.assign(exactSchema, {
        pick: objectSchema.pick.bind(objectSchema),
        omit: objectSchema.omit.bind(objectSchema),
        extend: objectSchema.extend.bind(objectSchema),
      });
    })()`;
    zodSchemas = postProcessCanonicalProposalRuntimeConstraints(zodSchemas, exactCanonicalProposal);

    // Targeting state and targeting commands intentionally differ only in
    // whether a dimension may be null. Their TypeScript projections cannot
    // retain wire-only constraints such as minItems and string patterns, so
    // replace both public Zod schemas from the authoritative JSON Schemas.
    for (const [schemaName, schemaFile] of [
      ['TargetingOverlaySchema', 'targeting.json'],
      ['TargetingOverlayInputSchema', 'targeting-input.json'],
    ] as const) {
      const source = JSON.parse(readFileSync(path.join(__dirname, '../schemas/cache/latest/core', schemaFile), 'utf8'));
      const dereferenced = (await dereferenceFromVerifiedSchemaCache(source, verifiedCacheRoot)) as any;
      removeDiscriminatorHints(dereferenced);
      const rootConstraints = dereferenced.allOf;
      delete dereferenced.allOf;
      const objectSchema = jsonSchemaToZod(dereferenced, converterOptions).replaceAll(
        '.url()',
        '.refine(adcpJsonSchemaUri, "Invalid URI")'
      );
      const constraintSchema = jsonSchemaToZod(
        { allOf: Array.isArray(rootConstraints) ? rootConstraints : [] },
        converterOptions
      ).replaceAll('.url()', '.refine(adcpJsonSchemaUri, "Invalid URI")');
      const exact = `(() => {
        const objectSchema = ${objectSchema};
        const exactSchema = objectSchema.superRefine((value, ctx) => {
          const checked = ${constraintSchema}.safeParse(value);
          if (!checked.success) {
            for (const issue of checked.error.issues) {
              ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
            }
          }
        });
        return Object.assign(exactSchema, {
          pick: objectSchema.pick.bind(objectSchema),
          omit: objectSchema.omit.bind(objectSchema),
          extend: objectSchema.extend.bind(objectSchema),
        });
      })()`;
      zodSchemas = postProcessExactSchema(zodSchemas, schemaName, exact);
    }

    // Webhook results must retain strict canonical row requirements such as
    // by_package, independently of tolerant polling response projections.
    const deliverySource = JSON.parse(
      readFileSync(path.join(verifiedCacheRoot, 'media-buy/media-buy-delivery-webhook-result.json'), 'utf8')
    );
    const deliveryResult = (await dereferenceFromVerifiedSchemaCache(deliverySource, verifiedCacheRoot)) as any;
    removeDiscriminatorHints(deliveryResult);
    zodSchemas = postProcessExactSchema(
      zodSchemas,
      'MediaBuyDeliveryWebhookResultSchema',
      jsonSchemaToZod(deliveryResult, converterOptions).replaceAll(
        '.url()',
        '.refine(adcpJsonSchemaUri, "Invalid URI")'
      )
    );

    // TypeScript cannot retain JSON Schema `format: uri` or root oneOf
    // exclusivity. Restore both for legacy/canonical creative identity. This
    // runs after replacing CanonicalProposalSchema because generated export
    // ordering can place CreativeManifestSchema immediately after it.
    zodSchemas = postProcessCreativeRuntimeConstraints(zodSchemas);

    // These promoted beta.6 canonical formats contain nested required-only
    // unions, conditionals, and `contains` constraints that TypeScript cannot
    // faithfully carry through ts-to-zod. Project their dereferenced wire
    // schemas directly so public Zod validation fails closed.
    for (const [schemaName, schemaFile] of [
      ['CanonicalFormatSellerRenderedStatefulDisplaySchema', 'seller_rendered_stateful_display.json'],
      ['CanonicalFormatCoordinatedPlacementsSchema', 'coordinated_placements.json'],
    ] as const) {
      const source = JSON.parse(
        readFileSync(path.join(__dirname, '../schemas/cache/latest/formats/canonical', schemaFile), 'utf8')
      );
      const dereferenced = (await dereferenceFromVerifiedSchemaCache(source, verifiedCacheRoot)) as any;
      removeDiscriminatorHints(dereferenced);
      // Both promoted formats extend exactly one plain object base. Flatten
      // that structural allOf before Zod projection so the public export stays
      // a real ZodObject (and therefore keeps shape/pick/omit/extend) while
      // local property overrides replace their base declarations cleanly.
      const baseSchemas = Array.isArray(dereferenced.allOf) ? dereferenced.allOf : [];
      if (
        baseSchemas.length !== 1 ||
        baseSchemas[0]?.type !== 'object' ||
        typeof baseSchemas[0]?.properties !== 'object'
      ) {
        throw new Error(`${schemaFile}: expected one dereferenced object base in allOf.`);
      }
      const baseSchema = baseSchemas[0] as Record<string, any>;
      const localProperties = dereferenced.properties as Record<string, unknown>;
      dereferenced.type = 'object';
      dereferenced.properties = { ...baseSchema.properties };
      for (const [propertyName, localProperty] of Object.entries(localProperties ?? {})) {
        const baseProperty = baseSchema.properties[propertyName];
        dereferenced.properties[propertyName] =
          baseProperty && typeof baseProperty === 'object' && localProperty && typeof localProperty === 'object'
            ? { ...baseProperty, ...(localProperty as Record<string, unknown>) }
            : localProperty;
      }
      dereferenced.required = [...new Set([...(baseSchema.required ?? []), ...(dereferenced.required ?? [])])];
      delete dereferenced.allOf;
      // Defaults in overlapping allOf branches can produce different parsed
      // values for the same key, which Zod intersections cannot merge. Wire
      // validation should not mutate caller input, so discard annotation-only
      // defaults before projecting the authoritative constraints.
      const seenDefaults = new WeakSet<object>();
      const removeDefaults = (value: unknown): void => {
        if (!value || typeof value !== 'object' || seenDefaults.has(value)) return;
        seenDefaults.add(value);
        if (!Array.isArray(value)) delete (value as Record<string, unknown>).default;
        Object.values(value).forEach(removeDefaults);
      };
      removeDefaults(dereferenced);
      let exact = jsonSchemaToZod(dereferenced, converterOptions).replaceAll('.strict()', '.passthrough()');
      if (schemaName === 'CanonicalFormatSellerRenderedStatefulDisplaySchema') {
        exact = refineGeneratedObjectProperty(
          exact,
          'breakpoints',
          `(breakpoints, ctx) => {
            breakpoints.forEach((breakpoint, index) => {
              const widthKeys = ["width", "width_range", "width_mode"].filter(key => breakpoint[key] !== undefined);
              const heightKeys = ["height", "height_range", "viewport_height_percent"].filter(key => breakpoint[key] !== undefined);
              if (widthKeys.length !== 1) ctx.addIssue({ code: "custom", path: [index], message: "breakpoint requires exactly one width mode" });
              if (heightKeys.length !== 1) ctx.addIssue({ code: "custom", path: [index], message: "breakpoint requires exactly one height mode" });
            });
          }`
        );
        exact = refineGeneratedObjectProperty(
          exact,
          'transitions',
          `(transitions, ctx) => {
            if (transitions === undefined) return;
            const rules: Record<string, { required: string[]; forbidden: string[]; modes: string[] }> = {
              timer: { required: ["delay_ms"], forbidden: ["input", "media_event", "scroll_reference", "scroll_threshold_percent", "scroll_start_percent", "scroll_end_percent"], modes: ["instant", "animated"] },
              in_view_timer: { required: ["delay_ms"], forbidden: ["input", "media_event", "scroll_reference", "scroll_threshold_percent", "scroll_start_percent", "scroll_end_percent"], modes: ["instant", "animated"] },
              scroll_threshold: { required: ["input", "scroll_reference", "scroll_threshold_percent"], forbidden: ["delay_ms", "media_event", "scroll_start_percent", "scroll_end_percent"], modes: ["instant", "animated"] },
              scroll_progress: { required: ["input", "scroll_reference", "scroll_start_percent", "scroll_end_percent"], forbidden: ["delay_ms", "media_event", "scroll_threshold_percent", "direction"], modes: ["scroll_linked"] },
              user_action: { required: ["input"], forbidden: ["delay_ms", "media_event", "scroll_reference", "scroll_threshold_percent", "scroll_start_percent", "scroll_end_percent", "direction"], modes: ["instant", "animated"] },
              media_event: { required: ["media_event"], forbidden: ["input", "delay_ms", "scroll_reference", "scroll_threshold_percent", "scroll_start_percent", "scroll_end_percent", "direction"], modes: ["instant", "animated"] }
            };
            transitions.forEach((transition, index) => {
              const rule = rules[transition.trigger];
              if (!rule) return;
              rule.required.forEach((key: string) => {
                if (transition[key] === undefined) ctx.addIssue({ code: "custom", path: [index, key], message: "transition field is required for this trigger" });
              });
              rule.forbidden.forEach((key: string) => {
                if (transition[key] !== undefined) ctx.addIssue({ code: "custom", path: [index, key], message: "transition field is forbidden for this trigger" });
              });
              if (!rule.modes.includes(transition.transition_mode)) ctx.addIssue({ code: "custom", path: [index, "transition_mode"], message: "invalid transition_mode for this trigger" });
              if ((transition.trigger === "scroll_threshold" || transition.trigger === "scroll_progress") && transition.input !== "scroll") {
                ctx.addIssue({ code: "custom", path: [index, "input"], message: "scroll transitions require input=scroll" });
              }
            });
          }`
        );
        exact = refineGeneratedObjectProperty(
          exact,
          'duration_ms_range',
          `(range, ctx) => {
            if (range !== undefined && !range.some(value => value !== null)) {
              ctx.addIssue({ code: "custom", path: [], message: "duration_ms_range requires at least one finite bound" });
            }
          }`
        );
      }
      if (schemaName === 'CanonicalFormatCoordinatedPlacementsSchema') {
        exact = refineGeneratedObjectProperty(
          exact,
          'components',
          `(components, ctx) => {
            if (!components.some(component => component.required === true)) {
              ctx.addIssue({ code: "custom", path: [], message: "At least one component must be required" });
            }
            components.forEach((component, index) => {
              const referenced = component.format_option_ref !== undefined;
              const hasKind = component.format_kind !== undefined;
              const hasParams = component.params !== undefined;
              if (referenced === (hasKind || hasParams) || (!referenced && (!hasKind || !hasParams))) {
                ctx.addIssue({ code: "custom", path: [index], message: "Each component must select exactly one referenced or inline format" });
                return;
              }
              if (!referenced) {
                const formatKind = component.format_kind;
                if (typeof formatKind !== "string") {
                  ctx.addIssue({ code: "custom", path: [index, "format_kind"], message: "Unsupported coordinated placement format_kind" });
                  return;
                }
                const paramsSchema = CoordinatedPlacementInlineParamsRuntimeSchemas[
                  formatKind as keyof typeof CoordinatedPlacementInlineParamsRuntimeSchemas
                ];
                if (!paramsSchema) {
                  ctx.addIssue({ code: "custom", path: [index, "format_kind"], message: "Unsupported coordinated placement format_kind" });
                } else if (!paramsSchema.safeParse(component.params).success) {
                  ctx.addIssue({ code: "custom", path: [index, "params"], message: "params do not match format_kind" });
                }
              }
            });
          }`
        );
      }
      zodSchemas = postProcessExactSchema(zodSchemas, schemaName, exact);
      if (schemaName === 'CanonicalFormatCoordinatedPlacementsSchema') {
        const exportMarker = `export const ${schemaName}`;
        const exportStart = zodSchemas.indexOf(exportMarker);
        if (exportStart < 0) throw new Error(`${schemaFile}: unable to locate coordinated schema export.`);
        const inlineParamsSchemas = `const CoordinatedPlacementInlineParamsRuntimeSchemas: Record<string, z.ZodType> = {
    image: CanonicalFormatImageSchema,
    html5: CanonicalFormatHTML5BannerSchema,
    display_tag: CanonicalFormatDisplayTagSchema,
    image_carousel: CanonicalFormatImageCarouselSchema,
    video_hosted: CanonicalFormatHostedVideoSchema,
    video_vast: CanonicalFormatVASTVideoSchema,
    audio_hosted: CanonicalFormatHostedAudioSchema,
    audio_daast: CanonicalFormatDAASTAudioSchema,
    sponsored_placement: CanonicalFormatSponsoredPlacementRetailMediaCatalogDrivenSchema,
    native_in_feed: CanonicalFormatNativeInFeedSchema,
    responsive_creative: CanonicalFormatResponsiveCreativeSchema,
    agent_placement: CanonicalFormatAgentPlacementAISurfaceSponsoredPlacementSchema,
    seller_rendered_stateful_display: CanonicalFormatSellerRenderedStatefulDisplaySchema
};

`;
        zodSchemas = zodSchemas.slice(0, exportStart) + inlineParamsSchemas + zodSchemas.slice(exportStart);
      }
    }
    zodSchemas = postProcessRefineProposalsRuntimeConstraints(zodSchemas);

    // Post-process: Distribute object-envelope intersections over union object arms.
    // A schema like `Envelope.and(z.union([VariantA, VariantB]))` is equivalent to
    // `z.union([Envelope.merge(VariantA), Envelope.merge(VariantB)])` when the
    // envelope and every arm are merge-safe ZodObjects. The distributed form
    // preserves discriminated-union inference for custom tool handlers.
    zodSchemas = postProcessObjectUnionIntersections(zodSchemas);

    // Post-process: Turn safe object/object intersections into ZodObject merges.
    // ts-to-zod emits `.and()` for TypeScript object intersections, but ZodIntersection
    // does not expose object helpers like .shape/.extend/.omit/.pick. This keeps the
    // intersected object validation when fields are disjoint or identical, and leaves
    // richer/conflicting intersections alone so future schema changes do not weaken checks.
    zodSchemas = postProcessObjectIntersections(zodSchemas);

    zodSchemas = postProcessInstallmentDeliveryMetrics(zodSchemas);

    // The reporting-status response composes a shared result object with a
    // view-specific allOf arm. Recover the arm required fields from the signed
    // bundle, then restore the audit-evidence boundaries the source closes,
    // which the global extension passthrough policy intentionally does not cover.
    zodSchemas = postProcessGetReportingStatusViewRequiredFields(zodSchemas, reportingStatusRequiredByView);
    zodSchemas = postProcessReportingEvidenceStrictness(zodSchemas);
    zodSchemas = postProcessReportingStatusIssueConstraints(zodSchemas);
    zodSchemas = postProcessReportingConsumerStatusConstraints(zodSchemas);
    zodSchemas = postProcessGetReportingStatusEvidenceStrictness(zodSchemas, reportingStatusClosedStructuresBySource);
    zodSchemas = postProcessReportingFileManifestStrictness(zodSchemas, reportingFileManifestClosedStructuresBySource);

    // Preserve the image format's beta.6 motion-level refinement without
    // regressing its public ZodObject composition surface.
    zodSchemas = postProcessCanonicalImageMotionNarrowing(zodSchemas);

    // Preserve the non-empty/unique requested metric set, positive view
    // threshold, and canonical qualifier closure from the beta.6 wire schema.
    zodSchemas = postProcessBeta6ReportingConstraints(zodSchemas);

    // The beta.6 compact option source missed the two promoted canonical
    // kinds even though the shared canonical-kind vocabulary includes them.
    zodSchemas = postProcessBeta6CanonicalFormatOptionKinds(zodSchemas);

    // Keep the create-media-buy request's public schema object-shaped while
    // enforcing its lifecycle-mode union as a refinement.
    zodSchemas = postProcessCreateMediaBuyRequestObject(zodSchemas);

    // Post-process: Replace z.union([z.unknown(), z.undefined()]) with z.unknown().
    // ts-to-zod generates this union for TypeScript's Record<string, unknown>, but
    // z.undefined() cannot be converted to JSON Schema (it has no representation).
    // z.unknown() already accepts undefined at runtime, so this is semantically identical.
    // Without this fix, 73+ schemas fail MCP SDK's tools/list JSON Schema conversion.
    zodSchemas = postProcessUndefinedUnions(zodSchemas);

    // Restore the schema's country-key catchall after ts-to-zod widens the
    // template-literal index signature during conversion.
    zodSchemas = postProcessPostalAreaSupportCatchall(zodSchemas);

    // Reconcile canonical primitive constraints last, after structural and
    // exact-schema rewrites that may replace earlier generated blocks.
    zodSchemas = postProcessJsonSchemaDateTimeFormats(zodSchemas);
    zodSchemas = postProcessCanonicalPrimitiveConstraints(zodSchemas);
    zodSchemas = postProcessOptimizationGoalTargetBounds(zodSchemas);
    zodSchemas = postProcessOptimizationGoalConditionals(zodSchemas);
    zodSchemas = postProcessCanonicalVastAudioConstraints(zodSchemas);
    zodSchemas = postProcessPricingOptionConstraints(zodSchemas);
    zodSchemas = postProcessJsonSchemaUriFormats(zodSchemas);
    zodSchemas = postProcessPrimitiveEnumExclusions(zodSchemas);
    // Composed schemas (a submitted body composing the protocol envelope, which
    // composes the version envelope) only become object shapes once their parts
    // are merged. Rerun the object-intersection rewrite with propagation now
    // that no later pass adds refinements to object schemas.
    zodSchemas = postProcessObjectIntersections(zodSchemas, { propagate: true });

    // Compatibility aliases can make jsts emit repeated format/placement
    // intersections. Collapse them before annotation so adopter OpenAPI
    // generators see each validation block once.
    zodSchemas = postProcessRepeatedProductIntersections(zodSchemas);

    // Zod >= 4.6 distributes an intersection over a union operand when
    // rendering JSON Schema, copying the other operand into every branch.
    // Annotate inline union operands so the rendering stays a single allOf.
    zodSchemas = postProcessUnionIntersectionOperands(zodSchemas);

    zodSchemas = postProcessNonemptyArrays(zodSchemas);
    zodSchemas = postProcessRejectedProductSuggestions(zodSchemas);
    zodSchemas = postProcessWebhookResultUnionDocs(zodSchemas);
    zodSchemas = `import { nonemptyArray } from '../validation/nonempty-array';\n` + zodSchemas;

    // Post-process: Add explicit z.ZodType annotations to schemas that trip TS7056.
    zodSchemas = postProcessTS7056Annotations(zodSchemas);

    // Import the module namespace directly so bundlers can remove unused Zod
    // exports. The nested `z` export retains the full namespace in Zod 4.6.
    // Run after passes that insert imports next to ts-to-zod's original import.
    zodSchemas = zodSchemas.replace('import { z } from "zod";', 'import * as z from "zod";');

    // Defensive: ts-to-zod emits `const FooSchema = z.any();` stubs when it
    // can't resolve a referenced type — usually because a cross-file `import
    // type` declaration leaks past the upstream strip (see #1659). A `z.any()`
    // stub silently accepts any shape at runtime and erases the per-type Zod
    // contract downstream consumers rely on. Fail the build so the regression
    // surfaces here, not in a consumer's test suite.
    const anyStubs = [...zodSchemas.matchAll(/^const (\w+Schema) = z\.any\(\);$/gm)].map(m => m[1]);
    if (anyStubs.length > 0) {
      throw new Error(
        `generate-zod-from-ts: ${anyStubs.length} schema(s) degenerated to z.any() stubs:\n` +
          anyStubs.map(n => `  - ${n}`).join('\n') +
          '\nThis usually means a cross-file `import type` declaration leaked past the strip ' +
          'in this script. Check that the referenced TypeScript interfaces are inlined in ' +
          'the combined source, and update the strip regex if a new cross-file import was added.'
      );
    }

    // Create header with metadata
    const header = `// Generated Zod v4 schemas from TypeScript types\n// Generated at: ${new Date().toISOString()}\n// Sources:\n//   - ${path.basename(CORE_SOURCE_FILE)} (core types)\n//   - ${path.basename(TOOLS_SOURCE_FILE)} (tool types)\n//\n// These schemas provide runtime validation for AdCP data structures\n// Generated using ts-to-zod from TypeScript type definitions\n\n`;

    const finalContent = header + postProcessPureInitializers(addBackwardCompatSchemaAliases(zodSchemas));

    // Write the output
    const changed = writeFileIfChanged(OUTPUT_FILE, finalContent);

    if (changed) {
      console.log(`✅ Generated Zod schemas: ${OUTPUT_FILE}`);
    } else {
      console.log(`✅ Zod schemas are up to date: ${OUTPUT_FILE}`);
    }

    // Count schemas from output (each 'export const' is a schema)
    const schemaCount = (zodSchemas.match(/export const/g) || []).length;
    console.log(`📊 Generated ${schemaCount} Zod v4 schemas`);
    console.log('✨ Done!');
  } catch (error) {
    console.error('❌ Failed to generate Zod schemas:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  generateZodSchemas().catch(error => {
    console.error('❌ Fatal error:', error);
    process.exit(1);
  });
}

export const __test__ = {
  postProcessJsonSchemaDateTimeFormats,
  postProcessPureInitializers,
  postProcessPrimitiveIntersections,
  postProcessPrimitiveEnumExclusions,
  postProcessCompatibilityPurchaseCoordinatorInput,
  postProcessLegacyPurchaseContinuationResponse,
  postProcessForPassthrough,
  postProcessTupleRestArrays,
  postProcessNonemptyArrays,
  postProcessArrayMaxItems,
  relaxArrayCardinalityTypes,
  postProcessForNullish,
  postProcessRecordIntersections,
  postProcessMarkerUnionObjectIntersections,
  postProcessRepeatedProductIntersections,
  postProcessUnionIntersectionOperands,
  postProcessCanonicalFormatSlots,
  postProcessCreativeBriefRequiredDisclosures,
  reportingStatusViewRequiredFields,
  reportingStatusClosedStructures,
  reportingFileManifestClosedStructures,
  dereferenceFromVerifiedSchemaCache,
  postProcessGetReportingStatusViewRequiredFields,
  postProcessReportingEvidenceStrictness,
  postProcessReportingConsumerStatusConstraints,
  postProcessGetReportingStatusEvidenceStrictness,
  postProcessReportingFileManifestStrictness,
  postProcessObjectUnionIntersections,
  postProcessObjectIntersections,
  postProcessRecordSizeConstraints,
  postProcessForecastRangeConstraint,
  sourceUnknownKeyPolicy,
  openInlineObjectPointers,
  postProcessTrustedMatchPrivacyBoundaryStrictness,
  postProcessTrustedMatchResponseSchemas,
  postProcessPlacementPresentationRuntimeConstraints,
  postProcessBeta6ReportingConstraints,
};

export { generateZodSchemas };
