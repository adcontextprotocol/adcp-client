/**
 * Which schemas judge a response: the generated Zod ones, or its own release's
 * JSON Schema.
 *
 * The Zod schemas are generated from one release, {@link ADCP_VERSION}. They
 * can add to that release's verdict, but they say nothing about a response from
 * another one: a 3.3 `verdict: 'pass'` is valid where it was written and
 * unknown to 4.0. So a response from any other release is judged by that
 * release's JSON Schema, and a Zod failure on its own never decides it.
 */

import { getValidator, hasSchemaBundle, resolveBundleKey, toReleasePrecisionWire } from '../validation/schema-loader';
import { validateResponse } from '../validation/schema-validator';
import { ADCP_VERSION, DEFAULT_ADCP_VERSION } from '../version';
import { prepareResponseForSchemaValidation } from './response-schemas';

/**
 * Tools whose entry in `TOOL_RESPONSE_SCHEMAS` was written by hand, because no
 * release publishes a schema for them. They belong to no release, so they
 * judge every one.
 */
const RELEASE_INDEPENDENT_TOOLS: ReadonlySet<string> = new Set(['update_rights', 'creative_approval']);

/** Whether the Zod schema registered for `toolName` can judge a response from `version`. */
export function zodJudgesRelease(toolName: string, version: string): boolean {
  if (RELEASE_INDEPENDENT_TOOLS.has(toolName)) return true;
  try {
    // A prerelease has two spellings, `4.0.0-beta.1` and the wire's `4.0-beta.1`.
    const release = (value: string) => toReleasePrecisionWire(resolveBundleKey(value));
    return release(version) === release(ADCP_VERSION);
  } catch {
    // An unrecognized version has no schemas of its own to prefer.
    return true;
  }
}

/** Keywords strict grading adds: the generated Zod schemas don't enforce them. */
const STRICT_ONLY_KEYWORDS: ReadonlySet<string> = new Set(['additionalProperties', 'unevaluatedProperties']);

type SchemaIssue = { keyword: string; schemaPath: string };

/**
 * The lenient verdict on a response its own release's JSON Schema rejected:
 * the grade given when strict response grading is off. Before the Zod schemas
 * moved to another release, that grade was simply theirs. Now a rejection only
 * strict grading makes is let through, a value outside its release's enum is
 * not (it may be one the Zod schemas' release added), and `zodAccepted` settles
 * the rest.
 */
export function lenientlyAccepts(issues: readonly SchemaIssue[], zodAccepted: boolean): boolean {
  if (issues.length > 0 && issues.every(issue => STRICT_ONLY_KEYWORDS.has(issue.keyword))) return true;
  const outsideEnum = issues.some(
    issue => issue.keyword === 'enum' && !/\/(?:if|then|else|not|contains)\//.test(issue.schemaPath)
  );
  return zodAccepted && !outsideEnum;
}

/**
 * The release a response belongs to: the one it states, then the one the call
 * negotiated, then {@link DEFAULT_ADCP_VERSION}. A stated release this SDK has
 * no schemas for is passed over.
 */
function releaseOfResponse(data: unknown, responseAdcpVersion?: string): string {
  const stated = (data as { adcp_version?: unknown } | null | undefined)?.adcp_version;
  if (typeof stated === 'string' && hasSchemaBundle(stated)) return stated;
  return responseAdcpVersion ?? DEFAULT_ADCP_VERSION;
}

/**
 * Whether a response passes a lenient check, given what the Zod schemas said.
 * Their answer is final only for their own release. For any other, a response
 * that release's JSON Schema accepts passes, and so does one from a release
 * that publishes no schema for the tool.
 */
export function acceptsResponse(
  toolName: string,
  data: unknown,
  responseAdcpVersion: string | undefined,
  zodAccepted: boolean
): boolean {
  const release = releaseOfResponse(data, responseAdcpVersion);
  if (zodJudgesRelease(toolName, release) || !hasSchemaBundle(release)) return zodAccepted;
  if (!getValidator(toolName, 'sync', release)) return true;
  const outcome = validateResponse(
    toolName,
    prepareResponseForSchemaValidation(toolName, data, responseAdcpVersion ?? release, release),
    release
  );
  return outcome.valid || lenientlyAccepts(outcome.issues, zodAccepted);
}
