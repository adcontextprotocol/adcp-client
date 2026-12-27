/**
 * Chained conversion between AdCP releases.
 *
 * Application code builds requests in the shape of the client's own release
 * and reads responses in that shape. When the negotiated wire release is
 * older, requests are converted down one line at a time (3.2 → 3.1 → 3.0)
 * and responses are converted back up the same steps in reverse. Steps cross
 * majors too: a 4.x release steps down to the final minor of AdCP 3
 * (4.0 → 3.3 → 3.2 → ...), so a seller serving 4.x answers a 3.x buyer in its
 * own release's shape.
 *
 * Each downward step runs the step's hand-written adapter, then the step's
 * registered field renames (see `renames.ts`), then the schema projection,
 * which removes whatever the older release cannot express and reports it.
 * Upward steps undo the renames and run hand-written adapters only: a field
 * an older seller sends that the newer release dropped is left for the caller
 * rather than silently discarded.
 */

import { ADCP_FINAL_MINOR_BY_MAJOR } from '../../version';
import { adcpMinorLine, parseAdcpRelease } from './negotiate';
import {
  createListingRenameReport,
  isAdcp4OrLater,
  listingRenameDrift,
  listingVocabularyForRelease,
  renameListingVocabulary,
  toArrayAssetSlots,
  toSingleAssetSlots,
} from './listing-renames-4-0';
import { applyReleaseRenames } from './renames';
import { isGovernedRequest, sealDigested, type PayloadDirection, type SealedPayload } from './digests';
import {
  AUDIENCE_LIST_MOVE,
  expandShorthands,
  renameRateLimitScope,
  timestampsInUtc,
  withAudienceList,
} from './3.3/index';
import { projectSchemaPayload, projectToolPayload, type ProjectionDrop } from './schema-projection';
import type { RequestRefusal, VersionAdapter, VersionDrift } from './types';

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
  /**
   * Registry key for the step's hand-written adapters: the older line, e.g.
   * `'3.1'`, or `'5.0>3.3'` for a direct step across a major whose final
   * minor is not recorded, which no adapter is registered under.
   */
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
   * request when this is non-empty. An adapter that knows the field says what
   * the caller can do instead.
   */
  refusedFields: Array<{ path: string; introducedIn: string } & Partial<Omit<RequestRefusal, 'path'>>>;
}

export interface ResponseTranslation<T = unknown> {
  data: T;
  drifts: VersionDrift[];
}

type AdapterLookup = (key: string, toolName: string) => VersionAdapter | undefined;

/**
 * Steps between two releases, newest first. Empty when both are on the same
 * line or `lower` is not on an older line than `upper`.
 *
 * Within a major there is one step per minor. Across majors, the newer
 * major's first minor steps down to the older major's final minor
 * (`ADCP_FINAL_MINOR_BY_MAJOR`: 4.0 → 3.3), so every step is between
 * consecutive lines and each has a registry key, the older line. A major with
 * no recorded final minor is stepped directly to the target line: the schema
 * projection works between any two bundles, though no hand-written adapter
 * covers that step.
 */
export function translationSteps(upperVersion: string, lowerVersion: string): TranslationStep[] {
  const upper = parseAdcpRelease(upperVersion);
  const lower = parseAdcpRelease(lowerVersion);
  if (!upper || !lower) return [];
  if (upper.major < lower.major || (upper.major === lower.major && upper.minor <= lower.minor)) return [];
  const lines: Array<{ line: string; key: string }> = [];
  let major = upper.major;
  let minor = upper.minor;
  while (major > lower.major || minor > lower.minor) {
    const from = `${major}.${minor}`;
    let direct = false;
    if (minor > 0 && (major > lower.major || minor - 1 >= lower.minor)) {
      minor -= 1;
    } else {
      const finalMinor = ADCP_FINAL_MINOR_BY_MAJOR[major - 1];
      if (finalMinor !== undefined && (major - 1 > lower.major || finalMinor >= lower.minor)) {
        major -= 1;
        minor = finalMinor;
      } else {
        major = lower.major;
        minor = lower.minor;
        direct = true;
      }
    }
    const line = `${major}.${minor}`;
    // A direct step skips lines, so no consecutive-pair adapter applies to it.
    lines.push({ line, key: direct ? `${from}>${line}` : line });
  }
  return lines.map(({ line, key }, index) => ({
    upper: index === 0 ? upperVersion : lines[index - 1]!.line,
    lower: index === lines.length - 1 ? lowerVersion : line,
    key,
  }));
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

const UNDECLARED_FIELDS_SENT = 'version_undeclared_fields_sent';

/** Fields whose loss a buyer would notice on the bill. */
const MONEY_FIELD_PATTERN = /budget|bid|spend|price|cap(?:$|[^a-z])|commitment|pacing/i;

/** What a pinned call sends although its release does not define it. */
function undeclaredDrift(toolName: string, drops: ProjectionDrop[], step: TranslationStep): VersionDrift {
  const paths = drops.map(drop => drop.path);
  const money = paths.filter(path => MONEY_FIELD_PATTERN.test(path));
  const release = adcpMinorLine(step.lower) ?? step.lower;
  return {
    type: UNDECLARED_FIELDS_SENT,
    message:
      `${toolName}: sent ${paths.length} field(s) AdCP ${release} does not define, because the call is pinned to it: ` +
      `${paths.join(', ')}. The seller may ignore them.` +
      (money.length > 0 ? ` Do not rely on these budget or bid fields: ${money.join(', ')}.` : ''),
    undeclaredFields: paths,
    fromVersion: step.upper,
    toVersion: step.lower,
  };
}

/** A governed request that conversion would have changed, had its governance token allowed it. */
function governedDrift(toolName: string, skipped: VersionDrift[], step: TranslationStep): VersionDrift {
  const kept = [...new Set(skipped.flatMap(drift => drift.movedFields ?? []).map(move => move.from))];
  return {
    type: 'governed_request_as_sent',
    message:
      `${toolName}: left in the AdCP ${adcpMinorLine(step.lower) ?? step.lower} form, because governance_context signs ` +
      `a hash of the request as it was sent${kept.length > 0 ? `. Not converted: ${kept.join(', ')}.` : '.'}`,
    constituentTypes: [...new Set(skipped.map(drift => drift.type))],
    fromVersion: step.lower,
    toVersion: step.upper,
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

/** The step between the first AdCP 4 release and the last AdCP 3 one. */
function crossesIntoAdcp4(step: TranslationStep): boolean {
  return isAdcp4OrLater(step.upper) && !isAdcp4OrLater(step.lower);
}

/**
 * Take what a digest or signature covers out of a payload for the step between
 * AdCP 4.0 and 3.3, so nothing in the step changes it (see `digests.ts`). A
 * copy made only for validation is converted whole.
 */
function sealForStep(
  toolName: string,
  direction: PayloadDirection,
  payload: unknown,
  step: TranslationStep,
  mode: 'down' | 'up',
  drifts: VersionDrift[],
  options: { forValidation?: boolean } = {}
): SealedPayload {
  if (options.forValidation || !crossesIntoAdcp4(step)) return { payload, restore: converted => converted };
  if (mode === 'down') return sealDigested(toolName, direction, payload);
  let widened = false;
  const sealed = sealDigested(toolName, direction, payload, covered => {
    const record = withAudienceList(covered);
    if (record !== covered) widened = true;
    return record;
  });
  if (widened) {
    const drift = renamedDrift(toolName, [AUDIENCE_LIST_MOVE], step.lower, step.upper);
    drifts.push({ ...drift, message: `${drift.message} The record's content_digest covers the value as it was sent.` });
  }
  return sealed;
}

/** `RATE_LIMITED` scope names change at 3.2 on the way down and at 4.0 on the way up; 3.3 accepts both. */
function rateLimitScopeStep<T>(
  value: T,
  step: TranslationStep,
  mode: 'down' | 'up'
): { value: T; moved: Array<{ from: string; to: string }> } {
  if (mode === 'up' && isAdcp4OrLater(step.upper) && !isAdcp4OrLater(step.lower)) {
    return renameRateLimitScope(value, 'all');
  }
  if (mode === 'down' && adcpMinorLine(step.upper) === '3.3') return renameRateLimitScope(value, 'global');
  return { value, moved: [] };
}

function renamedDrift(
  toolName: string,
  moved: Array<{ from: string; to: string }>,
  fromVersion: string,
  toVersion: string
): VersionDrift {
  return {
    type: 'version_fields_renamed',
    message:
      `${toolName}: renamed ${moved.length} field(s) between AdCP ${adcpMinorLine(fromVersion) ?? fromVersion} ` +
      `and ${adcpMinorLine(toVersion) ?? toVersion}: ${moved.map(move => `${move.from} -> ${move.to}`).join(', ')}.`,
    movedFields: moved,
    fromVersion,
    toVersion,
  };
}

/**
 * Apply a step's registered field renames and report what moved. Downward
 * moves newer names to older ones; upward moves them back.
 */
function renameStep(
  toolName: string,
  direction: 'request' | 'response',
  current: unknown,
  step: TranslationStep,
  mode: 'down' | 'up',
  drifts: VersionDrift[],
  options: { singleAssetSlots?: boolean } = {}
): unknown {
  const [fromVersion, toVersion] = mode === 'down' ? [step.upper, step.lower] : [step.lower, step.upper];
  const renamed = applyReleaseRenames(toolName, direction, current, step, mode);
  // The listing names change with the release's schemas, not only its minor
  // line, and rename values too, so they are applied here rather than from the
  // registered map (adcontextprotocol/adcp#9543).
  const vocabulary = listingVocabularyForRelease(toVersion);
  if (vocabulary !== listingVocabularyForRelease(fromVersion)) {
    const report = createListingRenameReport();
    renamed.value = renameListingVocabulary(renamed.value, vocabulary, report);
    const drift = listingRenameDrift(report, vocabulary);
    if (drift) drifts.push({ ...drift, message: `${toolName}: ${drift.message}`, fromVersion, toVersion });
  }
  if (mode === 'up' && isAdcp4OrLater(toVersion) && !isAdcp4OrLater(fromVersion)) {
    // 3.x lets a creative asset slot hold one asset; 4.0 defines only the list,
    // except in a creative a request submits (`core/creative-asset.json`).
    const wrapped = toArrayAssetSlots(renamed.value, { keepSubmittedCreatives: direction === 'request' });
    if (wrapped !== renamed.value) {
      renamed.value = wrapped;
      drifts.push({
        type: 'single_value_wrapped',
        message: `${toolName}: AdCP ${adcpMinorLine(toVersion) ?? toVersion} defines creative asset slots as arrays; single assets were wrapped.`,
        fromVersion,
        toVersion,
      });
    }
    const expanded = expandShorthands(renamed.value);
    renamed.value = expanded.value;
    renamed.moved.push(...expanded.moved);
    const timestamps = timestampsInUtc(
      toolName,
      direction === 'request' ? 'request' : 'sync',
      renamed.value,
      toVersion
    );
    renamed.value = timestamps.value;
    if (timestamps.drift) drifts.push({ ...timestamps.drift, fromVersion, toVersion });
  }
  if (mode === 'down' && options.singleAssetSlots && adcpMinorLine(toVersion) === '3.0') {
    const single = toSingleAssetSlots(renamed.value);
    if (single !== renamed.value) {
      renamed.value = single;
      drifts.push({
        type: 'single_value_unwrapped',
        message: `${toolName}: AdCP 3.0 defines a creative asset slot as one asset; lists of one were unwrapped.`,
        fromVersion,
        toVersion,
      });
    }
  }
  const scope = rateLimitScopeStep(renamed.value, step, mode);
  renamed.value = scope.value;
  renamed.moved.push(...scope.moved);
  if (renamed.moved.length === 0) return renamed.value;
  drifts.push(renamedDrift(toolName, renamed.moved, fromVersion, toVersion));
  return renamed.value;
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
    /** Rename and reshape only: send what the older release doesn't declare too, and report it. */
    keepUndeclared?: boolean;
  }
): RequestTranslation<T> {
  const drifts: VersionDrift[] = [];
  const identityFields: RequestTranslation['identityFields'] = [];
  const refusedFields: RequestTranslation['refusedFields'] = [];
  const singleAssetSlots = isAdcp4OrLater(options.fromVersion);
  const convertStep = (step: TranslationStep, payload: unknown, restore: SealedPayload['restore']): unknown => {
    let current = payload;
    const adapter = options.adapters(step.key, toolName);
    if (adapter?.adaptRequest) {
      const adapted = adapter.adaptRequest(current);
      current = adapted.params;
      const introducedIn = adcpMinorLine(step.upper) ?? step.upper;
      refusedFields.push(...(adapted.refused ?? []).map(refusal => ({ ...refusal, introducedIn })));
      if (adapted.drift) drifts.push({ ...adapted.drift, fromVersion: step.upper, toVersion: step.lower });
    }
    current = renameStep(toolName, 'request', current, step, 'down', drifts, { singleAssetSlots });
    const projected = projectToolPayload(toolName, 'request', current, step.upper, step.lower);
    // What a covered object holds is sent, but the seller would not honor what
    // its release does not define there either.
    const whole = restore(current);
    const visible = new Set(projected.dropped.map(drop => drop.path));
    const covered =
      whole === current
        ? []
        : projectToolPayload(toolName, 'request', whole, step.upper, step.lower).dropped.filter(
            drop => !visible.has(drop.path)
          );
    if (options.keepUndeclared) {
      const undeclared = [...projected.dropped, ...covered];
      if (undeclared.length > 0) drifts.push(undeclaredDrift(toolName, undeclared, step));
      return current;
    }
    if (projected.renamed?.length) {
      current = projected.value;
      drifts.push(renamedDrift(toolName, projected.renamed, step.upper, step.lower));
    }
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
    const introducedIn = adcpMinorLine(step.upper) ?? step.upper;
    if (options.mutating) {
      for (const drop of [...projected.dropped, ...covered]) {
        if (!isIdentityDrop(drop) && !isDescriptiveDrop(toolName, drop)) {
          refusedFields.push({ path: drop.path, introducedIn });
        }
      }
    }
    if (projected.dropped.length === 0) return current;
    const identity = projected.dropped.filter(isIdentityDrop);
    const other = projected.dropped.filter(drop => !isIdentityDrop(drop));
    identityFields.push(...identity.map(drop => ({ path: drop.path, introducedIn })));
    current = projected.value;
    if (other.length > 0) drifts.push(droppedDrift(toolName, other, step));
    if (identity.length > 0 && options.accountIdentity === 'reduce') {
      drifts.push(identityDrift(toolName, identity, step));
    }
    return current;
  };
  let current: unknown = params;
  for (const step of translationSteps(options.fromVersion, options.toVersion)) {
    const sealed = sealForStep(toolName, 'request', current, step, 'down', drifts);
    current = sealed.restore(convertStep(step, sealed.payload, sealed.restore));
  }
  return { params: current as T, drifts, identityFields, refusedFields };
}

/**
 * Convert a response from the wire release `fromVersion` up to the client's
 * `toVersion` through each step's hand-written `adaptResponse`.
 */
export function convertResponseFromRelease<T>(
  toolName: string,
  data: T,
  options: { fromVersion: string; toVersion: string; adapters: AdapterLookup; forValidation?: boolean }
): ResponseTranslation<T> {
  const drifts: VersionDrift[] = [];
  let current: unknown = data;
  for (const step of [...translationSteps(options.toVersion, options.fromVersion)].reverse()) {
    const sealed = sealForStep(toolName, 'response', current, step, 'up', drifts, options);
    current = renameStep(toolName, 'response', sealed.payload, step, 'up', drifts);
    const adapted = options.adapters(step.key, toolName)?.adaptResponse?.(current);
    if (adapted) current = adapted.data;
    if (adapted?.drift) drifts.push({ ...adapted.drift, fromVersion: step.lower, toVersion: step.upper });
    current = sealed.restore(current);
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
  options: { fromVersion: string; toVersion: string; adapters: AdapterLookup; forValidation?: boolean }
): { params: T; drifts: VersionDrift[] } {
  const drifts: VersionDrift[] = [];
  let current: unknown = params;
  const governed = !options.forValidation && isGovernedRequest(params);
  const convertStep = (step: TranslationStep, payload: unknown, report: VersionDrift[]): unknown => {
    const sealed = sealForStep(toolName, 'request', payload, step, 'up', report, options);
    const renamed = renameStep(toolName, 'request', sealed.payload, step, 'up', report);
    const adapted = options.adapters(step.key, toolName)?.upgradeRequest?.(renamed);
    if (adapted?.drift) report.push({ ...adapted.drift, fromVersion: step.lower, toVersion: step.upper });
    return sealed.restore(adapted ? adapted.params : renamed);
  };
  for (const step of [...translationSteps(options.toVersion, options.fromVersion)].reverse()) {
    // The seller checks the governance token against the request it was sent.
    if (governed && crossesIntoAdcp4(step)) {
      const skipped: VersionDrift[] = [];
      convertStep(step, current, skipped);
      if (skipped.length > 0) drifts.push(governedDrift(toolName, skipped, step));
      continue;
    }
    current = convertStep(step, current, drifts);
  }
  return { params: current as T, drifts };
}

/**
 * Put back the removed fields whose path matches `kept`. The projection copied
 * every object it removed a field from, so `source` is not changed.
 */
function keepFields(projected: { value: unknown; dropped: ProjectionDrop[] }, source: unknown, kept: RegExp): void {
  projected.dropped = projected.dropped.filter(drop => {
    if (drop.kind !== 'field' || !kept.test(drop.path)) return true;
    const keys = drop.path.split(/[.[\]]+/).filter(Boolean);
    const field = keys.pop()!;
    const holder = (root: unknown) => keys.reduce((node, key) => (node as Record<string, unknown>)[key], root);
    (holder(projected.value) as Record<string, unknown>)[field] = (holder(source) as Record<string, unknown>)[field];
    return false;
  });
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
  options: { fromVersion: string; toVersion: string; adapters: AdapterLookup }
): { data: T; drifts: VersionDrift[] } {
  const drifts: VersionDrift[] = [];
  let current: unknown = data;
  const singleAssetSlots = isAdcp4OrLater(options.fromVersion);
  for (const step of translationSteps(options.fromVersion, options.toVersion)) {
    const sealed = sealForStep(toolName, 'response', current, step, 'down', drifts);
    current = sealed.payload;
    const adapter = options.adapters(step.key, toolName);
    if (adapter?.downgradeResponse) {
      const adapted = adapter.downgradeResponse(current);
      current = adapted.data;
      if (adapted.drift) drifts.push({ ...adapted.drift, fromVersion: step.upper, toVersion: step.lower });
    }
    current = renameStep(toolName, 'response', current, step, 'down', drifts, { singleAssetSlots });
    const projected = projectToolPayload(toolName, 'sync', current, step.upper, step.lower);
    if (adapter?.keepUndeclared) keepFields(projected, current, adapter.keepUndeclared);
    current = sealed.restore(projected.value);
    if (projected.renamed?.length) drifts.push(renamedDrift(toolName, projected.renamed, step.upper, step.lower));
    if (projected.dropped.length === 0) continue;
    drifts.push({
      ...droppedDrift(toolName, projected.dropped, step),
      message:
        `${toolName}: removed ${projected.dropped.length} response field(s) AdCP ` +
        `${adcpMinorLine(step.lower) ?? step.lower} cannot express: ${projected.dropped.map(d => d.path).join(', ')}.`,
    });
  }
  return { data: current as T, drifts };
}

/**
 * Server side: convert one AdCP error object (`core/error.json`: an envelope
 * `adcp_error`, or an `errors[]` item) from the server's release down to the
 * served release: rename what the older release names differently, then remove
 * and report what its error schema does not declare. `toolName` only labels the
 * drift.
 */
export function convertErrorToRelease<T>(
  toolName: string,
  error: T,
  options: { fromVersion: string; toVersion: string }
): { data: T; drifts: VersionDrift[] } {
  const drifts: VersionDrift[] = [];
  let current: unknown = error;
  for (const step of translationSteps(options.fromVersion, options.toVersion)) {
    current = renameErrorStep(toolName, current, step, 'down', drifts);
    const projected = projectSchemaPayload('core/error.json', current, step.upper, step.lower);
    current = projected.value;
    if (projected.renamed?.length) drifts.push(renamedDrift(toolName, projected.renamed, step.upper, step.lower));
    if (projected.dropped.length === 0) continue;
    drifts.push({
      ...droppedDrift(toolName, projected.dropped, step),
      message:
        `${toolName}: removed ${projected.dropped.length} error field(s) AdCP ` +
        `${adcpMinorLine(step.lower) ?? step.lower} cannot express: ${projected.dropped.map(d => d.path).join(', ')}.`,
    });
  }
  return { data: current as T, drifts };
}

/**
 * Client side: convert one AdCP error object from the wire release up to the
 * client's release.
 */
export function convertErrorFromRelease<T>(
  toolName: string,
  error: T,
  options: { fromVersion: string; toVersion: string }
): { data: T; drifts: VersionDrift[] } {
  const drifts: VersionDrift[] = [];
  let current: unknown = error;
  for (const step of [...translationSteps(options.toVersion, options.fromVersion)].reverse()) {
    current = renameErrorStep(toolName, current, step, 'up', drifts);
  }
  return { data: current as T, drifts };
}

/** The renames that apply to an error on its own: those registered for every tool, and the error-detail forms. */
function renameErrorStep(
  toolName: string,
  error: unknown,
  step: TranslationStep,
  mode: 'down' | 'up',
  drifts: VersionDrift[]
): unknown {
  const [fromVersion, toVersion] = mode === 'down' ? [step.upper, step.lower] : [step.lower, step.upper];
  const renamed = applyReleaseRenames(ANY_TOOL, 'response', error, step, mode);
  if (mode === 'up' && isAdcp4OrLater(toVersion) && !isAdcp4OrLater(fromVersion)) {
    const expanded = expandShorthands(renamed.value);
    renamed.value = expanded.value;
    renamed.moved.push(...expanded.moved);
  }
  const scope = rateLimitScopeStep(renamed.value, step, mode);
  const moved = [...renamed.moved, ...scope.moved];
  if (moved.length > 0) drifts.push(renamedDrift(toolName, moved, fromVersion, toVersion));
  return scope.value;
}

const ANY_TOOL = '*';
