import { compare, valid } from 'semver';
import type { ProposalRefinementVersion } from './types';
import { ADCP_FINAL_MINOR_BY_MAJOR, toReleasePrecisionVersion } from '../version';
import { hasSchemaBundle } from '../validation/schema-loader';
import { projectToolPayload, releaseDefinesTool } from '../adapters/version/schema-projection';

/** `refine_proposals` first shipped in AdCP 3.2. */
const FIRST_REFINEMENT_RELEASE = { major: 3, minor: 2 } as const;

/**
 * The release whose request schema defines the features AdCP 3.3 added to
 * `refine_proposals` (`extend_hold`, `installment_changes`,
 * `include_collections`). A later release keeps a feature when projecting a
 * probe that uses it from this release to the later one removes nothing.
 */
const REFINEMENT_FEATURE_BASELINE = '3.3';

const RELEASE_PRECISION = /^(\d+)\.(\d+)(?:-([A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*))?$/;

interface RefinementRelease {
  major: number;
  minor: number;
  /** `MAJOR.MINOR.0[-pre]`, valid SemVer, for comparison. */
  comparable: string;
}

/**
 * Parse a release-precision wire version (`3.3`, `4.0-beta.0`). The
 * comparator requires SemVer-valid prereleases (no numeric leading zeros or
 * oversized versions), so hostile wire values are rejected here, before any
 * comparison.
 */
function parseRefinementRelease(value: unknown): RefinementRelease | undefined {
  if (typeof value !== 'string') return undefined;
  const match = RELEASE_PRECISION.exec(value);
  if (!match) return undefined;
  const comparable = `${match[1]}.${match[2]}.0${match[3] === undefined ? '' : `-${match[3]}`}`;
  if (valid(comparable) !== comparable) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), comparable };
}

/** Whether `release` is on a line `ADCP_FINAL_MINOR_BY_MAJOR` has closed. */
function isClosedMajor(release: RefinementRelease): boolean {
  return ADCP_FINAL_MINOR_BY_MAJOR[release.major] !== undefined;
}

/**
 * Whether the schema bundle for `version` keeps what `probe` uses, measured
 * against the release that introduced it. A release the SDK carries no
 * bundle for is not refused here: the seller's own schema is the authority
 * for a release this SDK build has not seen.
 */
function bundleKeepsRequest(toolName: string, version: string, baseline: string, probe: unknown): boolean {
  if (!hasSchemaBundle(version)) return true;
  return projectToolPayload(toolName, 'request', probe, baseline, version).dropped.length === 0;
}

/**
 * Whether a release-precision wire version can carry `refine_proposals`.
 *
 * The tool exists from AdCP 3.2. On a closed major (AdCP 3, which ends at
 * 3.3) the known lines are accepted and a minor past the final one is not.
 * On a later major the release's own schema bundle decides, when the SDK can
 * resolve one: the release must still define `refine_proposals`. Without a
 * bundle the version is accepted and the seller's schema validation decides.
 */
export function isProposalRefinementVersion(value: unknown): value is ProposalRefinementVersion {
  const release = parseRefinementRelease(value);
  if (!release) return false;
  if (
    release.major < FIRST_REFINEMENT_RELEASE.major ||
    (release.major === FIRST_REFINEMENT_RELEASE.major && release.minor < FIRST_REFINEMENT_RELEASE.minor)
  ) {
    return false;
  }
  const finalMinor = ADCP_FINAL_MINOR_BY_MAJOR[release.major];
  if (finalMinor !== undefined) return release.minor <= finalMinor;
  if (!hasSchemaBundle(value as string)) return true;
  return releaseDefinesTool('refine_proposals', value as string);
}

/**
 * A refine_proposals request feature AdCP 3.3 introduced. Each probe is the
 * smallest request that uses the feature.
 */
export type ProposalRefinementFeature = 'include_collections' | 'extend_hold' | 'installment_changes';

const FEATURE_PROBES: Record<ProposalRefinementFeature, Record<string, unknown>> = {
  include_collections: { include_collections: true },
  extend_hold: { refinements: [{ proposal_id: 'probe', action: 'extend_hold' }] },
  installment_changes: { refinements: [{ proposal_id: 'probe', action: 'revise', installment_changes: [] }] },
};

/**
 * Whether a refinement release supports a feature AdCP 3.3 added. AdCP 3.3
 * and the rest of AdCP 3 answer from the known lines (3.2 does not, 3.3
 * does). A later major answers from its own schema bundle when the SDK can
 * resolve one, so a feature the later release removed is refused before the
 * request is sent.
 */
export function proposalRefinementSupports(version: unknown, feature: ProposalRefinementFeature): boolean {
  const release = parseRefinementRelease(version);
  if (!release) return false;
  const baseline = parseRefinementRelease(REFINEMENT_FEATURE_BASELINE)!;
  if (compare(release.comparable.split('-')[0]!, baseline.comparable) < 0) return false;
  if (isClosedMajor(release)) return true;
  return bundleKeepsRequest(
    'refine_proposals',
    version as string,
    REFINEMENT_FEATURE_BASELINE,
    FEATURE_PROBES[feature]
  );
}

/**
 * The `adcp_major_version` a refinement request at `version` carries: the
 * major of its release-precision `adcp_version`.
 */
export function proposalRefinementMajor(version: ProposalRefinementVersion): number {
  return parseRefinementRelease(version)!.major;
}

/** @internal Discovery evidence only constrains requests whose ceiling can serve it. */
export function applicableRefinementServedVersion(
  served: unknown,
  ceiling: unknown,
  discoveryCeiling: unknown = ceiling
): string | undefined {
  if (!isProposalRefinementVersion(discoveryCeiling)) return undefined;
  if (!isProposalRefinementVersion(ceiling) || compareProposalRefinementVersions(ceiling, discoveryCeiling) > 0)
    return undefined;
  if (typeof served !== 'string' || !isProposalRefinementVersion(ceiling)) return undefined;
  // Accept exact artifact versions as metadata, but never normalize invalid
  // SemVer (such as a leading-zero patch/prerelease) into valid evidence.
  if (!isProposalRefinementVersion(served) && valid(served) !== served) return undefined;
  const release = toReleasePrecisionVersion(served);
  return isProposalRefinementVersion(release) && compareProposalRefinementVersions(release, ceiling) <= 0
    ? served
    : undefined;
}

/** Inputs have already passed the release-precision guard above. */
export function compareProposalRefinementVersions(
  left: ProposalRefinementVersion,
  right: ProposalRefinementVersion
): number {
  return compare(parseRefinementRelease(left)!.comparable, parseRefinementRelease(right)!.comparable);
}

export function describeRefinementVersion(value: unknown): string {
  try {
    return (JSON.stringify(value) ?? String(value)).slice(0, 160);
  } catch {
    return '[unserializable version]';
  }
}
