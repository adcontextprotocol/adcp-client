// Wire-version aliases a GA SDK seller accepts for the last release candidate
// of a line, when that release candidate's schemas differ from the GA release
// only additively (adcontextprotocol/adcp#9223).
//
// An alias is a deprecation bridge, not version inference: release candidates
// may break each other, and exact pins are how a seller tells request shapes
// apart. So aliases are listed by hand, one per checked RC -> GA delta, and
// never derived from the version string.

/**
 * Release-precision wire versions a seller built on this SDK accepts as the
 * named release.
 *
 * - `3.3-rc.3` -> `3.3`. The AdCP 3.3.0-rc.3 -> 3.3.0 schema delta adds only
 *   `maxItems` / `maxLength` bounds (adcontextprotocol/adcp#8512): no type,
 *   enum, `required` or `oneOf` change. A request valid at rc.3 is valid at
 *   3.3 unless it exceeds a new bound, and a response valid at 3.3 is valid at
 *   rc.3.
 *
 * **Deprecated window.** Each alias lasts until the next SDK major: `3.3-rc.3`
 * is removed in `@adcp/sdk` 18.0. Buyers still on the release candidate
 * should move to `3.3` before then.
 *
 * Only exact release-precision wire values are aliased. A full bundle id
 * (`3.3.0-rc.3`) is never an alias.
 */
export const ADCP_WIRE_VERSION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  '3.3-rc.3': '3.3',
});

/**
 * The release a wire `adcp_version` alias stands for, or the value itself
 * when it is not an alias (see {@link ADCP_WIRE_VERSION_ALIASES}).
 */
export function resolveAdcpWireVersionAlias(version: string): string {
  return Object.prototype.hasOwnProperty.call(ADCP_WIRE_VERSION_ALIASES, version)
    ? ADCP_WIRE_VERSION_ALIASES[version]!
    : version;
}
