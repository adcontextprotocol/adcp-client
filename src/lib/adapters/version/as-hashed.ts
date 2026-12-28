/**
 * What a digest covers reaches an older AdCP 3.x peer as it was hashed, or not
 * at all.
 *
 * Converting a payload down removes what the older release does not define. In
 * terms or rights that travel with a digest that leaves a copy the digest no
 * longer matches, and hides a restriction from the peer. So for each part a
 * digest covers (`digests.ts`), when the peer's release has that digest:
 *
 * - the older release accepts the part as written: it is sent as written, with
 *   the fields that release does not define;
 * - it does not (a closed object, a value or a form added since): the part is
 *   withheld, and the peer is told which one and which release can read it.
 *
 * Two kinds of call that change something differ in the second case, because
 * their older answer has no form without the part (adcontextprotocol/adcp-client#4111):
 *
 * - a commitment (`COMMITMENT_TOOLS`, a finalized `refine_proposals` result) is
 *   the record of what was agreed, so its terms are sent as written all the
 *   same. A peer that validates strictly sees an error there, with the ids of
 *   what it bought beside it;
 * - a draft proposal (`DRAFT_TOOLS`) is left out and named. An answer with no
 *   draft left becomes an error that names them all.
 *
 * Only something a newer release added withholds a part. A member no release
 * defines is sent on as it always was, and so is a part that is invalid in the
 * sender's own release. The older release may still allow no such member where
 * the sender's own does, so the sender's check of its answer looks past it.
 */

import { getValidator, type Direction } from '../../validation/schema-loader';
import { coveredParts, type CoveredPart } from './digests';
import { Drafts } from './draft-proposals';
import { Edits, enclosing, jsonPath, jsonPointer, leaveOut, REMOVED, valueAt, type PayloadPath } from './payload-paths';
import { Readers, lineOf, listed, objectionsTo, readableIn, type PayloadForm, type WithheldNotice } from './readers';
import { isRecord } from './renames';
import { projectAnswer, withoutForeignMembers } from './schema-projection';
import type { VersionDrift } from './types';

export interface HashedStep {
  toolName: string;
  direction: Direction;
  /**
   * The payload in each release it was converted through, in the one its
   * author wrote it in first. The last is what the step converts. Covered
   * parts are the same objects in all of them, each in one place only.
   */
  forms: readonly PayloadForm[];
  lower: string;
  /** Whether the call changed something, so that only an answer without any readable draft may become an error. */
  mutating: boolean;
  /** Whether the call or task did not succeed. Its answer then keeps its own outcome. */
  failed?: boolean;
  /** The releases the seller serves, when known. */
  served?: readonly string[];
}

export interface HashedPlan {
  /** The payload to convert: covered parts that are sent as written, and those withheld, are placeholders. */
  payload: unknown;
  /** Covered parts the older release does not accept as written. */
  unsendable: ReadonlySet<CoveredPart>;
  /** The lowest release in the conversion that carries the part. */
  readableIn(part: CoveredPart): string;
  /** Put the parts back after the conversion, and leave out the withheld ones. */
  finish(converted: unknown): FinishedStep;
}

export interface FinishedStep {
  /** The payload without what is withheld. */
  data: unknown;
  /** One notice for each thing left out. */
  withheld: WithheldNotice[];
  /** All of them in one text of limited length. */
  summary: string;
  /** What to say instead of the answer, when it cannot do without what is withheld. */
  refusal?: WithheldNotice[];
  /** The parts that were sent as written although the older release does not accept them. */
  unaccepted: UnacceptedPart[];
  /** The parts that were sent as written. */
  sent: ReadonlySet<object>;
  drifts: VersionDrift[];
}

/** Where an answer has a part its release does not accept, and what a check of the rest sees there. */
export interface UnacceptedPart {
  path: PayloadPath;
  standIn: object;
}

/** Calls that agree or deliver something. What a digest covers in their answer is always sent. */
export const COMMITMENT_TOOLS: ReadonlySet<string> = new Set([
  'accept_proposal',
  'acquire_rights',
  'build_creative',
  'buy_products',
  'update_rights',
]);
/** Calls that draft proposals. A draft the older release cannot carry is left out. */
export const DRAFT_TOOLS: ReadonlySet<string> = new Set(['request_proposals', 'refine_proposals']);

/** Reads whose answer is more than the part that cannot be sent, so that it can be left out. */
const PARTIAL_READS: ReadonlySet<string> = new Set([
  'check_governance',
  'get_creative_delivery',
  'get_media_buys',
  'get_plan_audit_logs',
  'get_products',
  'get_reporting_status',
  'get_signals',
  'list_content_standards',
  'list_creative_formats',
  'list_creatives',
  'list_products',
  'list_transformers',
]);

const IDENTIFIERS = [
  'media_buy_id',
  'package_id',
  'proposal_id',
  'rights_id',
  'creative_id',
  'product_id',
  'standards_id',
  'policy_id',
  'plan_id',
  'profile_id',
  'reporting_adjustment_id',
];

/** Decide each covered part of a payload for the step into the release the peer reads. */
export function planHashedStep(step: HashedStep): HashedPlan | undefined {
  const { toolName, direction, forms, lower } = step;
  const { payload, release: upper } = forms.at(-1)!;
  const parts = coveredParts(toolName, direction, payload, { from: upper, to: lower });
  if (parts.length === 0) return undefined;
  const readers = new Readers(toolName, direction, forms, parts, step.served);
  // Members no release defines are sent on, so they count for nothing here.
  const readable = withoutForeignMembers(toolName, direction, payload, [forms[0]!.release, upper], lower);
  const unsendable = unsendableParts(step, readable, parts, readers);

  const answer = direction !== 'request';
  const drafts = new Drafts(payload, toolName, lower, parts, readers);
  const sentAnyway = new Set<CoveredPart>();
  const inDrafts = new Set<CoveredPart>();
  const others: CoveredPart[] = [];
  for (const part of unsendable) {
    if (answer && isCommitted(toolName, part.path)) sentAnyway.add(part);
    else if (answer && DRAFT_TOOLS.has(toolName) && drafts.leaveOut(part.path)) inDrafts.add(part);
    else others.push(part);
  }
  const { gone, linked } =
    others.length === 0
      ? { gone: new Map<PayloadPath, PayloadPath | undefined>(), linked: [] }
      : leaveOut(
          payload,
          others.map(part => part.path),
          getValidator(toolName, direction, lower)
        );

  const edits = new Edits();
  const kept = new Map<symbol, CoveredPart>();
  // What goes, by its place, with the parts it goes for.
  const withheld = new Map<string, { path: PayloadPath; placeholder: symbol; parts: CoveredPart[] }>();
  let incomplete = false;
  for (const part of others) {
    let path = gone.get(part.path);
    if (!path && step.mutating) {
      sentAnyway.add(part);
      continue;
    }
    if (!path) incomplete = true;
    path ??= part.path;
    const entry = withheld.get(jsonPointer(path)) ?? { path, placeholder: Symbol('withheld'), parts: [] };
    entry.parts.push(part);
    withheld.set(jsonPointer(path), entry);
    edits.set(path, entry.placeholder);
  }
  for (const path of linked) edits.set(path, Symbol('withheld'));
  const left = new Set([...inDrafts, ...[...withheld.values()].flatMap(entry => entry.parts)]);
  for (const part of parts) {
    if (left.has(part)) continue;
    const placeholder = Symbol('as-hashed');
    kept.set(placeholder, part);
    edits.set(part.path, placeholder);
  }

  const refusalOf = (noDrafts: WithheldNotice | undefined, told: WithheldNotice[]): WithheldNotice[] | undefined => {
    if (noDrafts) return [noDrafts];
    const needed = incomplete || (answer && !step.mutating && !PARTIAL_READS.has(toolName));
    return needed && told.length > 0 ? told : undefined;
  };
  return {
    payload: drafts.without(edits.apply(payload)),
    unsendable,
    readableIn: part => readers.of([part])[0] ?? upper,
    finish: converted => {
      const places = new Map<symbol, PayloadPath>();
      const data = settle(converted, kept, places);
      const notices = [...withheld.values()].flatMap(entry => {
        const place = places.get(entry.placeholder);
        return place
          ? [notice(payload, entry.parts, place, typeof entry.path.at(-1) === 'number', lower, readers)]
          : [];
      });
      const told = [...drafts.notices(), ...notices];
      const refusal = step.failed ? undefined : refusalOf(drafts.refusal(), told);
      const sent = [...kept].filter(([placeholder]) => places.has(placeholder));
      const unaccepted = sent.flatMap(([placeholder, part]) => {
        const standIn = sentAnyway.has(part) ? standInAt(part.path) : (valueAt(readable, part.path) as object);
        const differs = standIn !== undefined && standIn !== part.value;
        return differs && readers.isValid(part) ? [{ part, path: places.get(placeholder)!, standIn }] : [];
      });
      return {
        data,
        withheld: told,
        summary: summary(told, [...left], lower, readers),
        ...(refusal && { refusal }),
        unaccepted: unaccepted.map(({ path, standIn }) => ({ path, standIn })),
        sent: new Set(sent.map(([, part]) => part.value)),
        drifts: hashedDrifts(step, readers, {
          withheld: [...left],
          // A refused answer sends none of its parts.
          ...(!refusal && {
            asWritten: parts.filter(part => !unsendable.has(part)),
            sentAnyway: [...sentAnyway],
            undefinedMembers: unaccepted.map(({ part }) => part).filter(part => !sentAnyway.has(part)),
          }),
        }),
      };
    },
  };
}

/** Whether the part records something agreed, which is sent as written whatever the older release accepts. */
function isCommitted(toolName: string, path: PayloadPath): boolean {
  // A finalized result holds its one committed proposal as `proposal`; drafts are in `proposals`.
  return (
    COMMITMENT_TOOLS.has(toolName) ||
    (toolName === 'refine_proposals' && path[0] === 'results' && path[2] === 'proposal')
  );
}

/** Parts the peer's release rejects for something its author's release defines. */
function unsendableParts(
  step: HashedStep,
  readable: unknown,
  parts: CoveredPart[],
  readers: Readers
): ReadonlySet<CoveredPart> {
  const { toolName, direction, forms, lower } = step;
  const { payload, release: upper } = forms.at(-1)!;
  const objections = objectionsTo(toolName, direction, { release: lower, payload: readable }, parts);
  let taken: ReadonlySet<CoveredPart> | undefined;
  const rejected = parts.filter(part => {
    if (objections.get(part.value)!.size === 0) return false;
    if (readers.isValid(part)) return true;
    // The part breaks its own release's schema, so the older release's verdict
    // proves nothing. What the conversion would have to take out does.
    if (!taken) {
      const { dropped, open } = projectAnswer(toolName, direction, payload, upper, lower);
      const around = enclosing(parts, jsonPath);
      taken = new Set(dropped.flatMap(drop => (open.has(drop.path) ? [] : (around(drop.path) ?? []))));
    }
    return taken.has(part);
  });
  return new Set(rejected);
}

/** Put kept parts back, drop withheld ones, and note where each one is or was. */
function settle(converted: unknown, kept: ReadonlyMap<symbol, CoveredPart>, places: Map<symbol, PayloadPath>): unknown {
  const visit = (value: unknown, path: PayloadPath): unknown => {
    if (typeof value === 'symbol') {
      places.set(value, path);
      return kept.get(value)?.value ?? REMOVED;
    }
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) {
        // An entry that is gone has no place of its own: its list does.
        const gone = typeof item === 'symbol' && !kept.has(item);
        const next = visit(item, gone ? path : [...path, items.length]);
        if (next !== REMOVED) items.push(next);
      }
      return items.length === value.length && items.every((item, index) => item === value[index]) ? value : items;
    }
    if (value === null || typeof value !== 'object') return value;
    const entries = Object.entries(value).map(([key, entry]) => [key, visit(entry, [...path, key])] as const);
    return entries.every(([key, entry]) => entry === (value as Record<string, unknown>)[key])
      ? value
      : Object.fromEntries(entries.filter(([, entry]) => entry !== REMOVED));
  };
  return visit(converted, []);
}

// ---------------------------------------------------------------- telling the peer and the seller

function notice(
  payload: unknown,
  parts: readonly CoveredPart[],
  place: PayloadPath,
  entry: boolean,
  lower: string,
  readers: Readers
): WithheldNotice {
  const [ids, ...others] = parts.map(part => identifiersAround(payload, part.path));
  const field = jsonPath(place);
  const { said, recovery, details } = readableIn(readers, parts, 'it');
  return {
    code: 'VERSION_UNSUPPORTED',
    message:
      `${entry ? `An entry of ${field}` : field} was left out. It is covered by a digest and uses something AdCP ` +
      `${lineOf(lower)} does not define, so it cannot be sent as it was hashed. ${said}`,
    recovery,
    field,
    details: {
      ...Object.fromEntries(Object.entries(ids!).filter(([name, id]) => others.every(other => other[name] === id))),
      ...details,
    },
  };
}

function identifiersAround(payload: unknown, path: PayloadPath): Record<string, string> {
  const ids: Record<string, string> = {};
  for (let depth = 0; depth <= path.length; depth++) {
    const around = valueAt(payload, path.slice(0, depth)) as Record<string, unknown>;
    for (const name of Array.isArray(around) ? [] : IDENTIFIERS) {
      if (typeof around[name] === 'string') ids[name] = around[name];
    }
  }
  return ids;
}

function summary(
  notices: readonly WithheldNotice[],
  parts: readonly CoveredPart[],
  lower: string,
  readers: Readers
): string {
  if (notices.length <= 1) return notices[0]?.message ?? '';
  return (
    `${notices.length} parts were left out: ${listed(notices.map(entry => entry.field))}. A digest covers them and they ` +
    `use something AdCP ${lineOf(lower)} does not define, so they cannot be sent as they were hashed. ` +
    readableIn(readers, parts, 'them').said
  );
}

function hashedDrifts(
  step: HashedStep,
  readers: Readers,
  {
    withheld,
    asWritten = [],
    sentAnyway = [],
    undefinedMembers = [],
  }: Record<'withheld', CoveredPart[]> & Partial<Record<'asWritten' | 'sentAnyway' | 'undefinedMembers', CoveredPart[]>>
): VersionDrift[] {
  const { toolName, direction, forms, lower } = step;
  const { payload, release: upper } = forms.at(-1)!;
  const range = { fromVersion: upper, toVersion: lower };
  const release = lineOf(lower);
  const drifts: VersionDrift[] = [];
  if (asWritten.length > 0) {
    const conversion = projectAnswer(toolName, direction, payload, upper, lower);
    const around = enclosing(asWritten, jsonPath);
    const undeclared = [...conversion.dropped.map(drop => drop.path), ...conversion.kept].filter(around);
    if (undeclared.length > 0) {
      drifts.push({
        type: 'version_undeclared_fields_sent',
        message:
          `${toolName}: sent ${undeclared.length} field(s) AdCP ${release} does not define, because a digest covers ` +
          `them: ${listed(undeclared)}.`,
        undeclaredFields: undeclared,
        ...range,
      });
    }
  }
  if (withheld.length > 0) {
    const paths = withheld.map(part => jsonPath(part.path));
    drifts.push({
      type: 'version_hashed_terms_withheld',
      message:
        `${toolName}: withheld ${listed(paths)}. A digest covers what is there, and AdCP ${release} cannot carry it as ` +
        `it was hashed. The caller was told: ${readableIn(readers, withheld, 'them').said}`,
      strippedFields: paths,
      ...range,
    });
  }
  const unaccepted: Array<[CoveredPart[], string]> = [
    [sentAnyway, 'the call changed something and its answer has no form without it'],
    [undefinedMembers, 'what it does not accept there is not defined by any AdCP release'],
  ];
  for (const [parts, because] of unaccepted) {
    if (parts.length === 0) continue;
    const paths = parts.map(part => jsonPath(part.path));
    drifts.push({
      type: 'version_hashed_terms_sent_unaccepted',
      message:
        `${toolName}: sent ${listed(paths)} as it was hashed although AdCP ${release} does not accept it, because ` +
        `${because}. A peer that validates against AdCP ${release} sees an error there.`,
      undeclaredFields: paths,
      ...range,
    });
  }
  return drifts;
}

// Checking an answer that has terms its release does not accept. A strict check
// has to look past exactly the objects that were sent as they were hashed all
// the same, and still cover everything around them.

const STAND_IN_TERMS = {
  brand: { domain: 'example.com' },
  purchases: [
    {
      product_id: 'product',
      pricing_option_id: 'price',
      pricing: { pricing_option_id: 'price', pricing_model: 'cpm', currency: 'USD', fixed_price: 1 },
      start_time: '2026-01-01T00:00:00Z',
      end_time: '2026-01-02T00:00:00Z',
    },
  ],
  start_time: '2026-01-01T00:00:00Z',
  end_time: '2026-01-02T00:00:00Z',
  // Required in the terms of a cancellation, and allowed in all others.
  cancellation_terms: { effective_at: '2026-01-01T00:00:00Z' },
};
const STAND_IN_DIGEST = `sha256:${'0'.repeat(64)}`;
const STAND_IN_GRANT = {
  rights_id: 'rights',
  rights_agent: { url: 'https://example.com/', id: 'agent' },
  uses: ['likeness'],
  // The answers to `acquire_rights` and `update_rights` require the rest.
  rights_holder: { domain: 'example.com' },
  valid_from: '2026-01-01T00:00:00Z',
  valid_until: '2026-01-02T00:00:00Z',
  approval_status: 'approved',
  grant_status: 'active',
  content_digest: STAND_IN_DIGEST,
  attestation_refs: [
    {
      issuer: { type: 'brand', brand: { domain: 'example.com' } },
      claim_type: 'https://adcontextprotocol.org/claims/rights/grant',
      subject: {
        type: 'resource',
        resource_type: 'https://adcontextprotocol.org/claims/subjects/rights-grant',
        namespace: 'https://example.com',
        id: 'rights',
        content_digest: STAND_IN_DIGEST,
      },
      locator: { type: 'credential_uri', credential_uri: 'https://example.com/credential' },
    },
  ],
};
const STAND_IN_MANIFEST = { format_kind: 'image', assets: {} };

/**
 * A proposal with stand-in terms, to check the rest of it. `cancellation_terms`
 * are only there when the proposal has them: the terms of a cancellation need
 * them whatever else the release accepts.
 */
export function withStandInTerms(proposal: Record<string, unknown>): Record<string, unknown> {
  const { cancellation_terms, ...terms } = STAND_IN_TERMS;
  const cancels = isRecord(proposal.commercial_terms) && proposal.commercial_terms.cancellation_terms !== undefined;
  return { ...proposal, commercial_terms: { ...terms, ...(cancels && { cancellation_terms }) } };
}

/** An object every release with digests accepts, by the member that holds the part. */
const STAND_INS: Readonly<Record<string, object>> = {
  commercial_terms: STAND_IN_TERMS,
  rights_constraint: STAND_IN_GRANT,
  rights: STAND_IN_GRANT,
  creative_manifest: STAND_IN_MANIFEST,
  creative_manifests: STAND_IN_MANIFEST,
};

function standInAt(path: PayloadPath): object | undefined {
  return STAND_INS[String(path.filter(segment => typeof segment === 'string').at(-1))];
}

/**
 * The answer as a strict check against its release should see it: each part
 * that was sent although the release does not accept it, and nothing else, is
 * replaced by its stand-in. The check then still covers every other member,
 * and the shape around those parts.
 */
export function withStandIns(answer: unknown, parts: readonly UnacceptedPart[]): unknown {
  const edits = new Edits();
  for (const { path, standIn } of parts) edits.set(path, standIn);
  return edits.apply(answer);
}
