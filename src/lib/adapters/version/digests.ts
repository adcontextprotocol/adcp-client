/**
 * What a digest or signature covers is passed on as written.
 *
 * Converting a payload between releases rewrites names, forms and timestamps.
 * An object someone has hashed or signed has to keep the bytes that were
 * hashed, or the digest no longer verifies: a billing adjustment is rejected,
 * a proposal's terms look tampered with. So the step between AdCP 4.0 and 3.3
 * takes those parts out of the payload first and puts them back unchanged
 * afterwards. The step into an earlier 3.x release sends them as written where
 * that release accepts them, and withholds them where it does not
 * (`as-hashed.ts`).
 *
 * `DIGEST_FIELDS` classifies every digest, hash and signature field AdCP
 * defines by what it covers. `test/lib/digest-fields.test.js` reads the schemas
 * of every packaged release and fails on one that is not classified here.
 */

import type { Direction } from '../../validation/schema-loader';
import type { PayloadPath } from './payload-paths';
import { isRecord } from './renames';
import { propertyNamesOf, walkDeclared } from './schema-projection';

/** What one digest field covers, and so what a conversion must leave alone. */
export type DigestCoverage =
  /** The object that holds the field, wherever that object is. */
  | { covers: 'holder' }
  /** The object whose member of this name holds the field, except in the named tools. */
  | { covers: 'parent'; member: string; exceptTools?: readonly string[] }
  /** Members of these names, wherever they are; for the named tools and in requests only, when given. */
  | { covers: 'members'; members: readonly string[]; tools?: readonly string[]; requestsOnly?: true }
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
const DECLARATION = nothing('it describes digests or signatures and holds none');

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
  // The plan is hashed by the governance agent that receives it. The answer's
  // `plans` are results, which nobody hashes.
  plan_hash: { covers: 'members', members: ['plans'], tools: ['sync_plans'], requestsOnly: true },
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

/**
 * Digests that are not a field in the payload they cover: a token carries them,
 * or the SDK computes and stores them.
 */
export const DETACHED_DIGESTS: readonly {
  what: string;
  coverage: { members: readonly string[] | 'all'; tools: readonly string[] };
}[] = [
  {
    // "The full downstream tool arguments exactly as they will be sent."
    what: 'the payload hash a governance agent signs into governance_context',
    coverage: { members: ['payload'], tools: ['check_governance'] },
  },
  {
    // Later reads, receipts and stored checkpoints are compared with these byte for byte.
    what: 'the fingerprints reporting reconciliation and receipt ingest keep of ledger records',
    coverage: { members: 'all', tools: ['get_reporting_status', 'sync_reporting_receipts', 'sync_reporting_status'] },
  },
];

/**
 * Whether a request is covered whole: the token in `governance_context` signs a
 * hash of every other member, which the seller recomputes from what it received.
 */
export function isGovernedRequest(params: unknown): boolean {
  return isRecord(params) && typeof params.governance_context === 'string' && params.governance_context.length > 0;
}

/** Root members that no ledger record fingerprint covers. */
const LEDGER_ENVELOPE: ReadonlySet<string> = new Set(['errors', 'adcp_error', 'context', 'ext', 'status']);

export type PayloadDirection = 'request' | 'response';

interface Protection {
  /** Members that mark the object they are in as covered. */
  holders: readonly string[];
  members: ReadonlySet<string>;
  /** Every root member but the envelope. */
  root: boolean;
}

const protections = new Map<string, Protection>();

function protectionFor(toolName: string, direction: PayloadDirection): Protection {
  const cacheKey = `${direction}:${toolName}`;
  const cached = protections.get(cacheKey);
  if (cached) return cached;
  const names = new Set<string>();
  const holders: string[] = [];
  let root = false;
  for (const [field, coverage] of Object.entries(DIGEST_FIELDS)) {
    if (coverage.covers === 'holder') holders.push(field);
    if (coverage.covers === 'parent' && !coverage.exceptTools?.includes(toolName)) holders.push(coverage.member);
    if (coverage.covers !== 'members' || (coverage.tools && !coverage.tools.includes(toolName))) continue;
    if (coverage.requestsOnly && direction !== 'request') continue;
    for (const name of coverage.members) names.add(name);
  }
  for (const { coverage } of DETACHED_DIGESTS) {
    if (!coverage.tools.includes(toolName)) continue;
    if (coverage.members === 'all') root = true;
    else for (const name of coverage.members) names.add(name);
  }
  const protection = { holders, members: names, root };
  if (protections.size < 256) protections.set(cacheKey, protection);
  return protection;
}

/** A payload with everything a digest covers taken out, and the way to put it back. */
export interface SealedPayload {
  payload: unknown;
  restore(converted: unknown): unknown;
}

/**
 * Replace every digest-covered part of `payload` with a placeholder that no
 * conversion changes. `adjust` may replace a covered object before it is put
 * back; it is for the one form a 4.0 reader cannot do without.
 */
export function sealDigested(
  toolName: string,
  direction: PayloadDirection,
  payload: unknown,
  adjust?: (covered: Record<string, unknown>) => unknown
): SealedPayload {
  const protection = protectionFor(toolName, direction);
  const covered = new Map<symbol, unknown>();
  let adjusted = false;
  const seal = (value: unknown): symbol => {
    const placeholder = Symbol('digest-covered');
    const kept = adjust && isRecord(value) ? adjust(value) : value;
    if (kept !== value) adjusted = true;
    covered.set(placeholder, kept);
    return placeholder;
  };
  const visit = (value: unknown, depth: number, ancestors: WeakSet<object>): unknown => {
    if (value === null || typeof value !== 'object' || ancestors.has(value)) return value;
    if (!Array.isArray(value) && isDigestHolder(value, protection.holders)) return seal(value);
    ancestors.add(value);
    try {
      return mapData(value, (key, entry) => {
        if (entry === null || typeof entry !== 'object') return entry;
        const named = !Array.isArray(value) && protection.members.has(key);
        const ledger = protection.root && depth === 0 && !LEDGER_ENVELOPE.has(key);
        return named || ledger ? seal(entry) : visit(entry, depth + 1, ancestors);
      });
    } finally {
      ancestors.delete(value);
    }
  };
  const open = visit(payload, 0, new WeakSet());
  if (covered.size === 0) return { payload, restore: converted => converted };
  const restore = (value: unknown, ancestors = new WeakSet<object>()): unknown => {
    if (typeof value === 'symbol') return covered.has(value) ? covered.get(value) : value;
    if (value === null || typeof value !== 'object' || ancestors.has(value)) return value;
    ancestors.add(value);
    try {
      return mapData(value, (_, entry) => restore(entry, ancestors));
    } finally {
      ancestors.delete(value);
    }
  };
  return { payload: open, restore: converted => (converted === open && !adjusted ? payload : restore(converted)) };
}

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
    if (coverage.requestsOnly && direction !== 'request') continue;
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

function isDigestHolder(value: object, holders: readonly string[]): boolean {
  return holders.some(field => {
    const held: unknown = Object.getOwnPropertyDescriptor(value, field)?.value;
    return held !== undefined && held !== null;
  });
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
