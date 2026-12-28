/**
 * What a digest or signature covers is passed on as written, or not at all.
 *
 * Converting a payload to an older release removes what that release does not
 * define. An object someone has hashed or signed has to keep the bytes that
 * were hashed, or the digest no longer verifies: a proposal's terms look
 * tampered with. `as-hashed.ts` sends those objects as written where the older
 * release accepts them, and withholds them where it does not.
 *
 * `DIGEST_FIELDS` classifies every digest, hash and signature field AdCP
 * defines by what it covers. `test/lib/digest-fields.test.js` reads the schemas
 * of every packaged release and fails on one that is not classified here.
 */

import type { Direction } from '../../validation/schema-loader';
import { isRecord, type PayloadPath } from './payload-paths';
import { propertyNamesOf, walkDeclared } from './schema-projection';

/** What one digest field covers, and so what a conversion must leave alone. */
export type DigestCoverage =
  /** The object that holds the field, wherever that object is. */
  | { covers: 'holder' }
  /** The object whose member of this name holds the field, except in the named tools. */
  | { covers: 'parent'; member: string; exceptTools?: readonly string[] }
  /** Members of these names, wherever they are; for the named tools only, when given. */
  | { covers: 'members'; members: readonly string[]; tools?: readonly string[] }
  /** Nothing in an AdCP payload. */
  | { covers: 'nothing'; because: string };

const HOLDER: DigestCoverage = { covers: 'holder' };
const members = (...names: string[]): DigestCoverage => ({ covers: 'members', members: names });
const nothing = (because: string): DigestCoverage => ({ covers: 'nothing', because });

const TERMS = members('commercial_terms');
const ATTESTATION_REFERENCES = members('attestation_refs', 'runtime_attestations', 'reference', 'embedded_credential');
const RUNTIME_EVALUATIONS: DigestCoverage = {
  covers: 'members',
  members: ['runtime_attestation_evaluations', 'runtime_attestations', 'findings'],
  tools: ['check_governance', 'get_plan_audit_logs'],
};
const REVISION_ROWS = members('reporting_rows', 'control_totals');

const EXTERNAL = nothing('it covers bytes fetched from outside the payload');
const COPY = nothing('it repeats a digest classified where that digest is defined');
const SCALAR = nothing('it hashes a string that conversion never touches');
const OPAQUE = nothing('only its author can recompute it');

export const DIGEST_FIELDS: Readonly<Record<string, DigestCoverage>> = {
  // An object that holds a digest or signature of itself.
  canonical_adjustment_sha256: HOLDER,
  content_digest: HOLDER,
  statement_digest: HOLDER,
  seller_statement_digest: HOLDER,
  revision_content_digest: HOLDER,
  product_snapshot_digest: HOLDER,
  reference_digest: HOLDER,
  credential_digest: HOLDER,
  payload_digest_sha256: HOLDER,
  signature: HOLDER,
  // The manifest that carries the selection, or the creative it is synced as. A
  // listed creative only repeats the selection: it adds its own members, such
  // as `created_at`, and cannot be hashed.
  selected_output_digest: { covers: 'parent', member: 'representation_selection', exceptTools: ['list_creatives'] },

  // An object beside, above or below the digest.
  terms_digest: TERMS,
  proposal_terms_digest: TERMS,
  accepted_proposal_terms_digest: TERMS,
  revision_content_sha256: REVISION_ROWS,
  content_sha256: REVISION_ROWS,
  tracker_execution_contract_digest: members('tracker_execution_contract'),
  attestation_reference_digest: ATTESTATION_REFERENCES,
  attestation_digests: ATTESTATION_REFERENCES,
  verified_attestation_digests: ATTESTATION_REFERENCES,
  runtime_attestation_binding_digest: RUNTIME_EVALUATIONS,
  // The plan is hashed by the governance agent that receives it.
  plan_hash: { covers: 'members', members: ['plans'], tools: ['sync_plans'] },
  // A profile's `policy_refs[].content_digest` covers the policy that holds the profile.
  policy_digest: {
    covers: 'members',
    members: ['policies', 'custom_policies'],
    tools: ['create_content_standards', 'update_content_standards', 'get_content_standards', 'sync_plans'],
  },

  // Digests that cover nothing a conversion could change.
  action_digest: COPY,
  profile_digest: COPY,
  observed_adjustment_sha256: COPY,
  observed_revision_content_sha256: COPY,
  observed_canonical_content_digest: COPY,
  observed_manifest_sha256: COPY,
  attestation_sha256: EXTERNAL,
  canonical_content_digest: EXTERNAL,
  canonicalization_sha256: EXTERNAL,
  catalog_digest: EXTERNAL,
  digest: EXTERNAL,
  integrity: EXTERNAL,
  manifest_sha256: EXTERNAL,
  physical_checksums: EXTERNAL,
  report_definition_sha256: EXTERNAL,
  schema_sha256: EXTERNAL,
  sha256: EXTERNAL,
  credential_fingerprint: SCALAR,
  hashed_email: SCALAR,
  hashed_phone: SCALAR,
  identifier_value_digests: SCALAR,
  identifier_value_sha256: SCALAR,
  identifier_match_proofs: SCALAR,
  catalog_etag: OPAQUE,
  etag: OPAQUE,
  effective_targeting_digest: OPAQUE,
  recipe_hash: OPAQUE,
  proof: OPAQUE,
  signal_binding: OPAQUE,
  request_hash: nothing('it is inside the signed payload, which `signature` protects'),
};

/** Whether anything in a payload is called what a digest is called. */
export function mentionsDigest(payload: unknown, seen = new WeakSet<object>()): boolean {
  if (payload === null || typeof payload !== 'object' || seen.has(payload)) return false;
  seen.add(payload);
  let found = false;
  mapData(payload, (key, entry) => {
    found ||= Object.hasOwn(DIGEST_FIELDS, key) || mentionsDigest(entry, seen);
    return entry;
  });
  return found;
}

/** An object or list in a payload that a digest in the same payload covers. */
export interface CoveredPart {
  path: PayloadPath;
  value: object;
}

/**
 * The outermost parts of a payload in the release `from` that a digest covers,
 * for the digests the release `to` has as well. A field counts as a digest
 * only where `from` declares it: a seller's own member that happens to be
 * called `content_digest` protects nothing, and must not hide the terms in
 * the same object from the digest that does cover them.
 */
export function coveredParts(
  toolName: string,
  direction: Direction,
  payload: unknown,
  releases: { from: string; to: string }
): CoveredPart[] {
  const known = propertyNamesOf(toolName, direction, releases.to);
  const digests = new Map<object, string[]>();
  walkDeclared(toolName, direction, releases.from, payload, (value, _path, declares) => {
    const held = Object.keys(value).filter(
      name =>
        Object.hasOwn(DIGEST_FIELDS, name) &&
        value[name] !== undefined &&
        value[name] !== null &&
        known.has(name) &&
        declares(name)
    );
    if (held.length > 0) digests.set(value, held);
  });
  if (digests.size === 0) return [];
  const names = new Set<string>();
  for (const field of new Set([...digests.values()].flat())) {
    const coverage = DIGEST_FIELDS[field]!;
    if (coverage.covers !== 'members' || (coverage.tools && !coverage.tools.includes(toolName))) continue;
    for (const name of coverage.members) names.add(name);
  }
  const holds = (value: object, covers: (coverage: DigestCoverage) => boolean): boolean =>
    (digests.get(value) ?? []).some(field => covers(DIGEST_FIELDS[field]!));
  const isCovered = (value: Record<string, unknown>): boolean =>
    holds(value, coverage => coverage.covers === 'holder') ||
    Object.entries(value).some(
      ([member, held]) =>
        held !== null &&
        typeof held === 'object' &&
        holds(
          held,
          coverage =>
            coverage.covers === 'parent' && coverage.member === member && !coverage.exceptTools?.includes(toolName)
        )
    );
  const parts: CoveredPart[] = [];
  const visit = (value: unknown, path: PayloadPath): void => {
    if (value === null || typeof value !== 'object') return;
    const name = path.at(-1);
    if ((typeof name === 'string' && names.has(name)) || (isRecord(value) && isCovered(value))) {
      parts.push({ path, value });
      return;
    }
    for (const [key, entry] of Object.entries(value)) visit(entry, [...path, Array.isArray(value) ? Number(key) : key]);
  };
  visit(payload, []);
  return parts;
}

/** Copy-on-write map over own data members or items, read without running a getter or an iterator. */
export function mapData(value: object, map: (key: string, entry: unknown) => unknown): unknown {
  let copy: object | undefined;
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) continue;
    const next = map(key, descriptor.value);
    if (next === descriptor.value) continue;
    copy ??= copyData(value);
    Object.defineProperty(copy, key, { value: next, writable: true, enumerable: true, configurable: true });
  }
  return copy ?? value;
}

/** A shallow copy that keeps getters as getters, and can be written to even when `value` is frozen. */
function copyData(value: object): object {
  const copy: object = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (key === 'length' && Array.isArray(value)) continue;
    Object.defineProperty(copy, key, {
      ...descriptor,
      configurable: true,
      ...('value' in descriptor && { writable: true }),
    });
  }
  if (Array.isArray(value)) (copy as unknown[]).length = value.length;
  return copy;
}
