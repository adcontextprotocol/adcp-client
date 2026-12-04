/** Per-call draft overlays. Never mutates the released schema or changes ADCP_VERSION. */
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import {
  getValidator,
  getToolSchemaDocument,
  getSchemaDependencyDocuments,
  acceptEnvelopeOnClosedResponseRootForVersion,
} from '../validation/schema-loader';
import { compactSchemaForValidation } from '../validation/compact-schema';
import type { ValidationOutcome } from '../validation/schema-validator';
import schemas from './schemas.draft';
const validators = new WeakMap<object, Map<string, ReturnType<Ajv['compile']>>>();
/**
 * One Ajv per schema bundle for tool documents that name other documents by
 * absolute `$ref` (every modular, non-pre-bundled tool schema; in AdCP 3.3.0
 * that includes `core/version-envelope.json` on 58 tool schemas). It holds
 * the drafts and every document of the bundle, each with the draft overlays
 * applied, so a referenced document validates the way it would inline.
 */
const dependencyAjvs = new WeakMap<readonly object[], Ajv>();
let overlayRootIds = 0;

function newDraftAjv(): Ajv {
  const ajv = new Ajv({ inlineRefs: false, strict: false, allErrors: true });
  addFormats(ajv);
  for (const draft of schemas) ajv.addSchema({ ...draft, $id: 'https://adcontextprotocol.org' + draft.$id });
  return ajv;
}

/** Whether a schema names any document other than itself. */
function hasExternalRef(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasExternalRef);
  const object = node as Record<string, unknown>;
  if (typeof object.$ref === 'string' && !object.$ref.startsWith('#')) return true;
  return Object.values(object).some(hasExternalRef);
}

function dependencyAjv(version: string | undefined): Ajv {
  // Keyed by the loader's per-state document list, so a re-registered or
  // scoped schema root at the same path never reuses another bundle's Ajv,
  // and the Ajv is released with its loader state.
  const { documents } = getSchemaDependencyDocuments(version);
  let ajv = dependencyAjvs.get(documents);
  if (ajv) return ajv;
  ajv = newDraftAjv();
  ajv.addSchema(
    documents.map(document => {
      const clone = structuredClone(document) as Record<string, unknown>;
      applyDraftOverlays(clone, '', 'request', false);
      return clone;
    })
  );
  dependencyAjvs.set(documents, ajv);
  return ajv;
}

/**
 * Apply the draft overlays to one schema tree. Tool-specific overlays apply
 * only to the tool's own document, never to shared dependency documents.
 */
function applyDraftOverlays(
  schema: Record<string, unknown>,
  tool: string,
  direction: 'request' | 'response',
  toolDocument = true
): void {
  const relationship = schemas.find(s => s.$id === '/schemas/core/principal-relationship.json')!;
  const onboarding = schemas.find(s => s.$id === '/schemas/core/agent-onboarding.json')!;
  function walk(node: unknown, name = ''): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(item => walk(item, name));
      return;
    }
    const object = node as Record<string, any>;
    if (
      (name === 'reporting_webhook' ||
        name === 'artifact_webhook' ||
        /Reporting Webhook|Artifact Webhook/i.test(object.title ?? '')) &&
      Array.isArray(object.required)
    )
      object.required = object.required.filter((field: string) => field !== 'authentication');
    if (name === 'reason' && Array.isArray(object.enum) && object.enum.includes('destination_state_changed'))
      object.enum = [...new Set([...object.enum, 'relationship_changed', 'relationship_expiring'])];
    if (object.properties?.url && object.properties?.authentication)
      object.properties.signing_profile = { type: 'string', enum: ['adcp/webhook-signing/v1', 'web-bot-auth'] };
    if (
      toolDocument &&
      tool === 'get_principal' &&
      direction === 'response' &&
      object.properties?.kind &&
      ['current', 'recognized', 'unconfigured'].includes(object.properties.kind.const)
    )
      object.properties.relationship = { ...relationship, $id: undefined };
    if (toolDocument && tool === 'get_adcp_capabilities' && object.properties?.supported_billing)
      object.properties.agent_onboarding = { ...onboarding, $id: undefined };
    if (
      toolDocument &&
      tool === 'get_adcp_capabilities' &&
      ['request_signing', 'webhook_signing'].includes(name) &&
      object.properties
    )
      object.properties.profiles = {
        type: 'array',
        items: {
          type: 'string',
          enum:
            name === 'request_signing'
              ? ['adcp/request-signing/v1', 'web-bot-auth']
              : ['adcp/webhook-signing/v1', 'web-bot-auth'],
        },
        minItems: 1,
        uniqueItems: true,
      };
    if (
      toolDocument &&
      tool === 'get_adcp_capabilities' &&
      ['request_signing', 'webhook_signing'].includes(name) &&
      object.properties
    )
      object.properties.wba_draft_revision = { type: 'string', minLength: 1 };
    for (const [k, value] of Object.entries(object)) if (k !== '$id') walk(value, k);
  }
  walk(schema);
}

export function validateIdentity33Payload(
  tool: string,
  direction: 'request' | 'response',
  payload: unknown,
  version?: string
): ValidationOutcome {
  const key = JSON.stringify([tool, direction, version]);
  const stable = getValidator(tool, direction === 'request' ? 'request' : 'sync', version);
  if (!stable) return { valid: true, issues: [], variant: 'skipped' };
  let cache = validators.get(stable);
  if (!cache) {
    cache = new Map();
    validators.set(stable, cache);
  }
  let validator = cache.get(key);
  if (!validator) {
    // Draft overlays walk the complete bundled shape; the ordinary runtime
    // validator now keeps modular refs instead of inlining every schema.
    const document = (getToolSchemaDocument(tool, direction === 'request' ? 'request' : 'sync', version)?.schema ??
      stable.schema) as Record<string, unknown>;
    const schema = structuredClone(
      direction === 'response' ? acceptEnvelopeOnClosedResponseRootForVersion(document, version) : document
    ) as Record<string, unknown>;
    // Decide from the released document: the overlays themselves add
    // root-relative draft refs, which both Ajv instances resolve.
    const modular = hasExternalRef(schema);
    applyDraftOverlays(schema, tool, direction);
    if (modular) {
      // The tool document's own `$id` is registered among the bundle's
      // documents, so the overlaid copy compiles under a fresh id on the same
      // origin. Released refs are absolute or root-local and the draft refs are
      // origin-relative (`/schemas/core/...`), so every ref resolves as before.
      schema.$id = `https://adcontextprotocol.org/schemas/_identity33-overlay/${++overlayRootIds}.json`;
      validator = dependencyAjv(version).compile(compactSchemaForValidation(schema));
    } else {
      validator = newDraftAjv().compile(compactSchemaForValidation(schema));
    }
    cache.set(key, validator);
  }
  let valid = validator(payload) === true;
  if (valid && tool === 'get_adcp_capabilities' && payload && typeof payload === 'object') {
    const body = payload as {
      account?: {
        agent_onboarding?: { sandbox?: unknown; billing?: object };
        sandbox?: boolean;
        supported_billing?: string[];
      };
      experimental_features?: string[];
    };
    const posture = body.account?.agent_onboarding;
    if (
      posture &&
      (!body.experimental_features?.includes('account.agent_onboarding') ||
        (posture.sandbox !== undefined && body.account?.sandbox !== true) ||
        Object.keys(posture.billing ?? {}).some(k => !body.account?.supported_billing?.includes(k)))
    )
      return {
        valid: false,
        variant: 'sync',
        issues: [
          {
            pointer: '/account/agent_onboarding',
            keyword: 'experimental',
            schemaPath: '/identity33/agent_onboarding',
            message: 'Onboarding requires its feature declaration and supported account tiers',
          },
        ],
      };
  }
  return {
    valid,
    variant: direction === 'request' ? 'request' : 'sync',
    issues: valid
      ? []
      : (validator.errors ?? []).map(e => ({
          pointer: e.instancePath,
          keyword: e.keyword,
          message: e.message ?? 'Invalid value',
          params: e.params,
          schemaPath: e.schemaPath,
        })),
  };
}
