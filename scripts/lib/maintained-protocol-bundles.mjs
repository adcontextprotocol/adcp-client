/**
 * The AdCP releases the SDK carries beside its primary pin (`ADCP_VERSION`).
 *
 * Each entry is the last GA patch of an older line the SDK keeps schema and
 * compliance bundles for: peers on that line are validated, projected and
 * graded against it. The line the pin is on is never a side bundle; the pin
 * itself is the bundle for that line. So 3.3.0 is carried only once the pin
 * moves to AdCP 4, which is how SDK 18 serves 3.3 next to 4.0
 * (DR-0024, DR-0039 §6).
 *
 * Bump an entry with the matching `LAST_*_GA_PATCH` in scripts/sync-version.ts.
 */
export const MAINTAINED_PROTOCOL_VERSIONS = Object.freeze(['3.0.25', '3.1.31', '3.2.8', '3.3.0']);

/** `MAJOR.MINOR` line of a full semver AdCP version. */
export function protocolLine(version) {
  const match = /^(\d+)\.(\d+)\./.exec(version);
  if (!match) throw new Error(`Not a full AdCP version: ${JSON.stringify(version)}`);
  return `${match[1]}.${match[2]}`;
}

/** Whether `version`'s line is older than `current`'s. */
function isOlderLine(version, current) {
  const [major, minor] = protocolLine(version).split('.').map(Number);
  const [currentMajor, currentMinor] = protocolLine(current).split('.').map(Number);
  return major < currentMajor || (major === currentMajor && minor < currentMinor);
}

/**
 * The side bundles for a primary pin: every maintained release on an older
 * line than the pin.
 */
export function maintainedProtocolVersions(currentVersion) {
  return MAINTAINED_PROTOCOL_VERSIONS.filter(version => isOlderLine(version, currentVersion));
}
