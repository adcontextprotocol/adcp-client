/**
 * Chained conversion between AdCP minor releases.
 *
 * Application code builds requests in the shape of the client's own release
 * and reads responses in that shape. When the negotiated wire release is
 * older, requests are converted down one minor at a time (3.2 → 3.1 → 3.0)
 * and responses are converted back up the same steps in reverse.
 *
 * Each downward step runs the step's hand-written adapter (renames and moves)
 * and then the schema projection, which removes whatever the older release
 * cannot express and reports it. Upward steps run hand-written adapters only:
 * a field an older seller sends that the newer release dropped is left for
 * the caller rather than silently discarded.
 */

import { adcpMinorLine, parseAdcpRelease } from './negotiate';
import { mentionsDigest } from './digests';
import { DRAFT_TOOLS, planHashedStep, type FinishedStep, type UnacceptedPart } from './as-hashed';
import { asSerialized, jsonPath } from './payload-paths';
import type { PayloadForm, WithheldNotice } from './readers';
import {
  hasRoomFor,
  projectAnswer,
  projectSchemaPayload,
  projectToolPayload,
  propertyNamesOf,
  undeclaredChannelLimits,
  type ProjectionDrop,
  type ProjectionResult,
} from './schema-projection';
import type { VersionAdapter, VersionDrift } from './types';

/**
 * How to convert a request whose account key uses fields the target release
 * cannot express (AdCP 3.2 added `operator_unit`, `currency` and `timezone`
 * to the account natural key, and `countries` to brand references).
 *
 * - `'refuse'`: fail the call before it is sent.
 * - `'reduce'`: send the older key when that is unambiguous, and refuse when
 *   it would merge accounts. The client claims each reduced key for the one
 *   buyer key it came from; a second buyer key that would reach the same
 *   seller account is refused with `account_identity_collision`, so no two
 *   buyer accounts ever share one seller account. Every reduction is reported
 *   as an `account_identity_reduced` drift entry.
 */
export type AccountIdentityDowngrade = 'refuse' | 'reduce';

export interface TranslationStep {
  /** Release the step converts from (downward) / to (upward). */
  upper: string;
  /** Release the step converts to (downward) / from (upward). Also the adapter key. */
  lower: string;
  /** Registry key for the step's hand-written adapters, e.g. `'3.1'`. */
  key: string;
}

export interface RequestTranslation<T = unknown> {
  params: T;
  drifts: VersionDrift[];
  /**
   * Account-identity fields the target release cannot express, with the
   * release line that introduced each. Under `'refuse'` the caller must not
   * send the request when this is non-empty.
   */
  identityFields: Array<{ path: string; introducedIn: string }>;
  /**
   * Fields of a mutating request the target release cannot express and whose
   * loss would change what the seller does. The caller must not send the
   * request when this is non-empty. `suggestion` says what the caller can do
   * when removing the field is not the answer.
   */
  refusedFields: Array<{ path: string; introducedIn: string; suggestion?: string }>;
}

/** What the conversion of an answer depends on beyond its releases. */
export interface ServingContext {
  /** The releases the seller serves for the tool, so that a caller is only sent to one of them. */
  servedReleases?: readonly string[];
  /**
   * The call or task did not succeed. Its answer is converted, but keeps its
   * own outcome and errors: it never becomes the error that a success with
   * nothing the release can read becomes.
   */
  failed?: boolean;
}

/** A response in an older release, or the reason it has none. */
export interface ServedResponse<T = unknown> {
  data: T;
  drifts: VersionDrift[];
  /** Set when the answer cannot be served at the release: `data` then holds these errors. */
  refused?: WithheldNotice[];
  /**
   * The parts of `data` that were sent as they were hashed although the release
   * does not accept them. A check against the release has to look past these,
   * and only these (`withStandIns`).
   */
  unaccepted?: UnacceptedPart[];
}

export interface ResponseTranslation<T = unknown> {
  data: T;
  drifts: VersionDrift[];
}

type AdapterLookup = (key: string, toolName: string) => VersionAdapter | undefined;

/**
 * Steps between two releases, newest first. Empty when both are on the same
 * minor line or `lower` is not older than `upper`.
 */
export function translationSteps(upperVersion: string, lowerVersion: string): TranslationStep[] {
  const upper = parseAdcpRelease(upperVersion);
  const lower = parseAdcpRelease(lowerVersion);
  if (!upper || !lower || upper.major !== lower.major || upper.minor <= lower.minor) return [];
  const steps: TranslationStep[] = [];
  for (let minor = upper.minor; minor > lower.minor; minor--) {
    const key = `${upper.major}.${minor - 1}`;
    steps.push({
      upper: minor === upper.minor ? upperVersion : `${upper.major}.${minor}`,
      lower: minor - 1 === lower.minor ? lowerVersion : key,
      key,
    });
  }
  return steps;
}

const IDENTITY_FIELD_PATTERNS = [
  // Account references anywhere in a request (`account`, `accounts[n]`,
  // `filters.accounts[n]`), including sync_accounts rows. AdCP 3.2 brand
  // country sets are part of the key inside an account reference.
  /(?:^|[.\]])accounts?(?:\[\d+\])?\.(?:operator_unit|currency|timezone|brand\.countries)$/,
  // ...and scope a rights licensee.
  /^(?:buyer|buyer_brand)\.countries$/,
];

function isIdentityDrop(drop: ProjectionDrop): boolean {
  return drop.kind === 'field' && IDENTITY_FIELD_PATTERNS.some(pattern => pattern.test(drop.path));
}

/**
 * Fields a mutation may lose without changing what the seller commits to:
 * labels and hints. Every other field a mutation would lose limits or
 * changes the operation (a budget cap, a targeting exclusion, a bidding
 * mode, an update), so the request is refused rather than sent without it.
 */
const DESCRIPTIVE_FIELD_PATTERNS = [
  /^(?:name|opportunity|governance_context)$/,
  /^brand\.countries$/,
  /(?:^|\.)pacing$/,
  /\.creative_assignments\[\d+\]\.(?:rotation_mode|group_id|sequence_position)$/,
];

/** Updates: a lost field is a requested change that would not happen. */
const UPDATE_TOOLS = new Set(['update_media_buy']);

function isDescriptiveDrop(toolName: string, drop: ProjectionDrop): boolean {
  if (UPDATE_TOOLS.has(toolName)) return false;
  return drop.kind === 'field' && DESCRIPTIVE_FIELD_PATTERNS.some(pattern => pattern.test(drop.path));
}

function droppedDrift(toolName: string, drops: ProjectionDrop[], step: TranslationStep): VersionDrift {
  const paths = drops.map(drop => drop.path);
  return {
    type: 'version_downgrade_fields_dropped',
    message:
      `${toolName}: removed ${paths.length} field(s) AdCP ${adcpMinorLine(step.lower) ?? step.lower} cannot express ` +
      `before sending to the seller: ${paths.join(', ')}.`,
    strippedFields: paths,
    fromVersion: step.upper,
    toVersion: step.lower,
  };
}

/**
 * The channel limits a payload still carries although its release does not
 * declare them, because a peer has to know them. Read from the converted
 * payload: a later step may have dropped or moved what an earlier one kept.
 * `reported` holds the parts a digest covers, which are reported as such.
 */
function keptDrift(
  toolName: string,
  direction: 'request' | 'sync',
  converted: unknown,
  range: { fromVersion: string; toVersion: string },
  reported: ReadonlySet<object>
): VersionDrift[] {
  const { fromVersion, toVersion } = range;
  const paths = undeclaredChannelLimits(toolName, direction, toVersion, converted, reported).map(jsonPath);
  if (paths.length === 0) return [];
  return [
    {
      type: UNDECLARED_FIELDS_SENT,
      message:
        `${toolName}: sent the channels a rights grant is limited to, which AdCP ${adcpMinorLine(toVersion) ?? toVersion} ` +
        `does not define: ${paths.join(', ')}.`,
      undeclaredFields: paths,
      fromVersion,
      toVersion,
    },
  ];
}

/**
 * The payload as it will be serialized, when the last step decides what can be
 * sent as it was hashed: the release's schema has to see what the peer sees.
 */
function readForHashes(payload: unknown, steps: readonly TranslationStep[]): unknown {
  return steps.length > 0 && mentionsDigest(payload) ? asSerialized(payload) : payload;
}

const UNDECLARED_FIELDS_SENT = 'version_undeclared_fields_sent';

/** A digest covers the part as a whole, so removing a field of it is no advice, and the part may be required. */
function hashedRefusal(path: string, release: string): RequestTranslation['refusedFields'][number] {
  const introducedIn = adcpMinorLine(release) ?? release;
  return {
    path,
    introducedIn,
    suggestion:
      `${path} is covered by a digest and cannot be sent in an older form. ` +
      `Send it to an agent that supports AdCP ${introducedIn}.`,
  };
}

function identityDrift(toolName: string, drops: ProjectionDrop[], step: TranslationStep): VersionDrift {
  const paths = drops.map(drop => drop.path);
  return {
    type: 'account_identity_reduced',
    message:
      `${toolName}: account key reduced to AdCP ${adcpMinorLine(step.lower) ?? step.lower} by removing ${paths.join(', ')}. ` +
      'The seller identifies the account by the reduced key; this buyer key is the only one allowed to use it.',
    strippedFields: paths,
    fromVersion: step.upper,
    toVersion: step.lower,
  };
}

/**
 * Convert a request from `fromVersion` down to `toVersion`.
 *
 * Returns the original params reference when nothing changes. Identity
 * fields are always reported in `identityFields`; they are removed only under
 * `'reduce'`, which is also the only policy that emits
 * `account_identity_reduced` drift.
 */
export function convertRequestToRelease<T>(
  toolName: string,
  params: T,
  options: {
    fromVersion: string;
    toVersion: string;
    accountIdentity: AccountIdentityDowngrade;
    adapters: AdapterLookup;
    /** Whether the request changes seller state (`isMutatingTask`). */
    mutating: boolean;
  }
): RequestTranslation<T> {
  const drifts: VersionDrift[] = [];
  const identityFields: RequestTranslation['identityFields'] = [];
  const refusedFields: RequestTranslation['refusedFields'] = [];
  let keptLimits = false;
  let sentAsHashed: ReadonlySet<object> = new Set();
  const steps = translationSteps(options.fromVersion, options.toVersion);
  // A mutating request that would lose anything is refused.
  let current: unknown = options.mutating ? params : readForHashes(params, steps);
  const forms: PayloadForm[] = [];
  for (const [index, step] of steps.entries()) {
    forms.push({ release: step.upper, payload: current });
    const plan =
      index === steps.length - 1 && !options.mutating
        ? planHashedStep({ toolName, direction: 'request', mutating: false, forms, lower: step.lower })
        : undefined;
    const introducedIn = adcpMinorLine(step.upper) ?? step.upper;
    if (plan) {
      current = plan.payload;
      refusedFields.push(
        ...[...plan.unsendable].map(part => hashedRefusal(jsonPath(part.path), plan.readableIn(part)))
      );
    }
    const adapter = options.adapters(step.key, toolName);
    if (adapter?.adaptRequest) {
      const adapted = adapter.adaptRequest(current);
      current = adapted.params;
      if (adapted.drift) drifts.push({ ...adapted.drift, fromVersion: step.upper, toVersion: step.lower });
    }
    // The loss of a rights grant's channels refuses a mutating request; any other one is sent with them.
    const projected: ProjectionResult & { kept?: string[] } = options.mutating
      ? projectToolPayload(toolName, 'request', current, step.upper, step.lower)
      : projectAnswer(toolName, 'request', current, step.upper, step.lower);
    // Reporting webhook schemas on 3.1 and 3.2 explicitly permit extensions.
    // Preserve the 3.3 operation ID there: sellers need it to echo the ID in
    // delivery envelopes even though the older schema did not name it.
    if (
      (toolName === 'create_media_buy' || toolName === 'update_media_buy') &&
      (step.key === '3.1' || step.key === '3.2') &&
      projected.dropped.some(drop => drop.kind === 'field' && drop.path === 'reporting_webhook.operation_id') &&
      current &&
      typeof current === 'object' &&
      projected.value &&
      typeof projected.value === 'object'
    ) {
      const source = (current as Record<string, unknown>).reporting_webhook;
      const target = (projected.value as Record<string, unknown>).reporting_webhook;
      if (source && typeof source === 'object' && target && typeof target === 'object') {
        (target as Record<string, unknown>).operation_id = (source as Record<string, unknown>).operation_id;
        projected.dropped = projected.dropped.filter(drop => drop.path !== 'reporting_webhook.operation_id');
      }
    }
    if (projected.kept?.length) keptLimits = true;
    const identity = projected.dropped.filter(isIdentityDrop);
    const other = projected.dropped.filter(drop => !isIdentityDrop(drop));
    identityFields.push(...identity.map(drop => ({ path: drop.path, introducedIn })));
    if (options.mutating) {
      for (const drop of other) {
        if (!isDescriptiveDrop(toolName, drop)) refusedFields.push({ path: drop.path, introducedIn });
      }
    }
    if (projected.dropped.length > 0) current = projected.value;
    if (other.length > 0) drifts.push(droppedDrift(toolName, other, step));
    if (identity.length > 0 && options.accountIdentity === 'reduce') {
      drifts.push(identityDrift(toolName, identity, step));
    }
    if (plan) {
      const converted = plan.finish(current);
      current = converted.data;
      sentAsHashed = converted.sent;
      drifts.push(...converted.drifts);
    }
  }
  if (keptLimits) drifts.push(...keptDrift(toolName, 'request', current, options, sentAsHashed));
  return { params: current as T, drifts, identityFields, refusedFields };
}

/**
 * Convert a response from the wire release `fromVersion` up to the client's
 * `toVersion` through each step's hand-written `adaptResponse`.
 */
export function convertResponseFromRelease<T>(
  toolName: string,
  data: T,
  options: { fromVersion: string; toVersion: string; adapters: AdapterLookup }
): ResponseTranslation<T> {
  const drifts: VersionDrift[] = [];
  let current: unknown = data;
  for (const step of [...translationSteps(options.toVersion, options.fromVersion)].reverse()) {
    const adapter = options.adapters(step.key, toolName);
    if (!adapter?.adaptResponse) continue;
    const adapted = adapter.adaptResponse(current);
    current = adapted.data;
    if (adapted.drift) drifts.push({ ...adapted.drift, fromVersion: step.lower, toVersion: step.upper });
  }
  return { data: current as T, drifts };
}

/**
 * Server side: convert an older buyer's request from the served release
 * `fromVersion` up to the server's release `toVersion` through each step's
 * `upgradeRequest`. Upward steps never remove fields.
 */
export function convertRequestFromRelease<T>(
  toolName: string,
  params: T,
  options: { fromVersion: string; toVersion: string; adapters: AdapterLookup }
): { params: T; drifts: VersionDrift[] } {
  const drifts: VersionDrift[] = [];
  let current: unknown = params;
  for (const step of [...translationSteps(options.toVersion, options.fromVersion)].reverse()) {
    const adapter = options.adapters(step.key, toolName);
    if (!adapter?.upgradeRequest) continue;
    const adapted = adapter.upgradeRequest(current);
    current = adapted.params;
    if (adapted.drift) drifts.push({ ...adapted.drift, fromVersion: step.lower, toVersion: step.upper });
  }
  return { params: current as T, drifts };
}

/**
 * Server side: convert a handler's response from the server's release
 * `fromVersion` down to the served release `toVersion`. Each step runs the
 * hand-written `downgradeResponse`, then removes and reports what the older
 * release's response schema cannot express.
 */
export function convertResponseToRelease<T>(
  toolName: string,
  data: T,
  options: {
    fromVersion: string;
    toVersion: string;
    adapters: AdapterLookup;
    /** Whether the call changed seller state (`isMutatingTask`), so its answer must not become an error. */
    mutating: boolean;
  } & ServingContext
): ServedResponse<T> {
  const drifts: VersionDrift[] = [];
  let finished: FinishedStep | undefined;
  let keptLimits = false;
  const steps = translationSteps(options.fromVersion, options.toVersion);
  let current: unknown = readForHashes(data, steps);
  const forms: PayloadForm[] = [];
  for (const [index, step] of steps.entries()) {
    forms.push({ release: step.upper, payload: current });
    // Only the last step reaches the caller, so its release decides what can be sent as it was hashed.
    const plan =
      index === steps.length - 1
        ? planHashedStep({
            toolName,
            direction: 'sync',
            mutating: options.mutating,
            forms,
            lower: step.lower,
            ...(options.failed && { failed: true }),
            ...(options.servedReleases && { served: options.servedReleases }),
          })
        : undefined;
    if (plan) current = plan.payload;
    const adapter = options.adapters(step.key, toolName);
    if (adapter?.downgradeResponse) {
      const adapted = adapter.downgradeResponse(current);
      current = adapted.data;
      if (adapted.drift) drifts.push({ ...adapted.drift, fromVersion: step.upper, toVersion: step.lower });
    }
    const projected = projectAnswer(toolName, 'sync', current, step.upper, step.lower);
    current = projected.value;
    if (plan) {
      finished = plan.finish(current);
      current = finished.data;
      drifts.push(...finished.drifts);
    }
    if (projected.kept.length > 0) keptLimits = true;
    if (projected.dropped.length === 0) continue;
    drifts.push({
      ...droppedDrift(toolName, projected.dropped, step),
      message:
        `${toolName}: removed ${projected.dropped.length} response field(s) AdCP ` +
        `${adcpMinorLine(step.lower) ?? step.lower} cannot express: ${projected.dropped.map(d => d.path).join(', ')}.`,
    });
  }
  if (!finished) {
    if (keptLimits) drifts.push(...keptDrift(toolName, 'sync', current, options, new Set()));
    return { data: current as T, drifts };
  }
  const told = tellCaller(toolName, current as Record<string, unknown>, finished, options);
  if (keptLimits && !told.refused) drifts.push(...keptDrift(toolName, 'sync', current, options, finished.sent));
  const { unaccepted } = finished;
  return { ...told, drifts, ...(unaccepted.length > 0 && !told.refused && { unaccepted }) } as ServedResponse<T>;
}

/** Whether a caller at `toVersion` may not get everything a digest covers, so that only a conversion tells. */
export function mayWithholdTerms(toolName: string, fromVersion: string, toVersion: string): boolean {
  const last = translationSteps(fromVersion, toVersion).at(-1);
  return last !== undefined && propertyNamesOf(toolName, 'sync', toVersion).has('terms_digest');
}

/**
 * Say what was left out of an answer, where the older release has room for it.
 * A read that holds more keeps the rest and names what is missing in `errors`,
 * and so does an answer with draft proposals. A read of one thing fails, as do
 * drafts when none is left. Any other call that changed something still
 * reports its success: its success shapes forbid `errors`, and 3.2 accepts
 * only a fixed list of warning codes, so the envelope's `message` says it. So
 * it does for a read whose answer has no `errors`: a buyer could take the whole
 * answer for a failure. The seller's own errors stay in every form.
 */
function tellCaller(
  toolName: string,
  body: Record<string, unknown>,
  { withheld, refusal, summary }: FinishedStep,
  options: { toVersion: string; mutating: boolean; failed?: boolean }
): { data: unknown; refused?: WithheldNotice[] } {
  if (withheld.length === 0) return { data: body };
  const own: unknown[] = Array.isArray(body.errors) ? body.errors : [];
  if (options.failed) {
    // What failed keeps its reason. An empty list of drafts would say something else.
    const { proposals, ...rest } = body;
    const kept = Array.isArray(proposals) && proposals.length === 0 ? rest : body;
    return { data: { ...kept, errors: [...own, ...withheld] } };
  }
  if (refusal) return { data: { errors: [...refusal, ...own] }, refused: refusal };
  const inErrors = !options.mutating || DRAFT_TOOLS.has(toolName);
  if (inErrors && hasRoomFor(toolName, 'sync', options.toVersion, body, 'errors')) {
    return { data: { ...body, errors: [...own, ...withheld] } };
  }
  const told = options.mutating ? `The call succeeded. ${summary}` : summary;
  const message = typeof body.message === 'string' && body.message ? `${body.message} ${told}` : told;
  return { data: { ...body, message } };
}

/**
 * Server side: convert one AdCP error object (`core/error.json`: an envelope
 * `adcp_error`, or an `errors[]` item) from the server's release down to the
 * served release, removing and reporting what each older release's error
 * schema does not declare. `toolName` only labels the drift.
 */
export function convertErrorToRelease<T>(
  toolName: string,
  error: T,
  options: { fromVersion: string; toVersion: string }
): { data: T; drifts: VersionDrift[] } {
  const drifts: VersionDrift[] = [];
  let current: unknown = error;
  for (const step of translationSteps(options.fromVersion, options.toVersion)) {
    const projected = projectSchemaPayload('core/error.json', current, step.upper, step.lower);
    if (projected.dropped.length === 0) continue;
    current = projected.value;
    drifts.push({
      ...droppedDrift(toolName, projected.dropped, step),
      message:
        `${toolName}: removed ${projected.dropped.length} error field(s) AdCP ` +
        `${adcpMinorLine(step.lower) ?? step.lower} cannot express: ${projected.dropped.map(d => d.path).join(', ')}.`,
    });
  }
  return { data: current as T, drifts };
}
