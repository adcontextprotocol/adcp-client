/**
 * RFC 8785 JSON Canonicalization Scheme (JCS).
 *
 * Produces a byte-for-byte stable serialization of JSON values so two
 * semantically equivalent payloads hash to the same value across serializers,
 * languages, and whitespace choices. Used by the idempotency layer to compare
 * request payloads for equivalence without being fooled by key ordering,
 * whitespace, or number formatting.
 *
 * Spec: https://www.rfc-editor.org/rfc/rfc8785
 */

import { createHash } from 'crypto';

/**
 * Canonicalize a JSON-serializable value per RFC 8785.
 *
 * - Object keys sorted by UTF-16 code units
 * - Numbers serialized per ECMAScript 7.1.12.1 (Number::toString)
 * - Strings escaped per RFC 8785 §3.2.2.2
 * - No insignificant whitespace
 *
 * Throws if the value contains unsupported types (functions, undefined, symbols).
 */
export function canonicalize(value: unknown): string {
  return serialize(value);
}

/**
 * SHA-256 hash of the JCS-canonicalized form, as lowercase hex.
 *
 * This is the canonical "did these two requests mean the same thing" comparison
 * for idempotency.
 */
export function canonicalJsonSha256(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

/**
 * Hash a canonical value while preserving the identity of malformed UTF-16.
 *
 * RFC 8785 inputs are I-JSON and therefore cannot contain lone surrogates, but
 * partial-success endpoints still need to fingerprint malformed items before
 * rejecting them. Node's UTF-8 encoder otherwise maps every lone surrogate to
 * U+FFFD, allowing distinct requests to collide. This is byte-identical to
 * canonicalJsonSha256 for well-formed input.
 */
export function canonicalJsonSha256PreservingLoneSurrogates(value: unknown): string {
  return createHash('sha256')
    .update(escapeLoneSurrogates(canonicalize(value)), 'utf8')
    .digest('hex');
}

// String building below must stay linear in the input length. Appending one
// character at a time with `+=` makes V8 build a rope with one link per
// character, which costs gigabytes on a multi-megabyte string (a base64 data
// URL, say). `JSON.stringify` and `String.prototype.replace` both build their
// result in one native pass. See adcp-client#3981.

/**
 * A lone surrogate, scanning left to right: a high surrogate not followed by
 * a low one, or a low surrogate not preceded by a high one. Not a `u` regex, so
 * it matches UTF-16 code units.
 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * A surrogate pair, or else any single surrogate code unit. The pair
 * alternative comes first, so a global scan consumes each pair whole and the
 * second alternative only ever matches a lone surrogate.
 */
const SURROGATE_PAIR_OR_UNIT = /[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g;

/** The characters RFC 8785 §3.2.2.2 escapes: `"`, `\` and U+0000..U+001F. */
const JCS_STRING_ESCAPE = /["\\\u0000-\u001f]/g;

const nativeIsWellFormed = (String.prototype as { isWellFormed?: (this: string) => boolean }).isWellFormed;

/** True when the string has no lone surrogates. Native on Node 20+. */
function isWellFormedString(value: string): boolean {
  return nativeIsWellFormed ? nativeIsWellFormed.call(value) : !LONE_SURROGATE.test(value);
}

function unicodeEscape(code: number): string {
  return '\\u' + code.toString(16).padStart(4, '0');
}

function escapeLoneSurrogates(value: string): string {
  if (isWellFormedString(value)) return value;
  return value.replace(SURROGATE_PAIR_OR_UNIT, unit => (unit.length === 2 ? unit : unicodeEscape(unit.charCodeAt(0))));
}

function serialize(value: unknown): string {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';

  const t = typeof value;

  if (t === 'number') return serializeNumber(value as number);
  if (t === 'string') return serializeString(value as string);
  if (t === 'bigint') {
    throw new TypeError('JCS does not support BigInt values');
  }
  if (t === 'undefined') {
    throw new TypeError('JCS does not support undefined values');
  }
  if (t === 'function' || t === 'symbol') {
    throw new TypeError(`JCS does not support ${t} values`);
  }

  if (Array.isArray(value)) return serializeArray(value);
  if (t === 'object') {
    // JSON canonicalization is defined over plain objects. Exotic
    // objects (Map, Set, Date, Buffer, class instances) silently
    // serialize as `{}` via Object.keys, which is a nasty data-loss
    // footgun — throw loudly instead.
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) {
      const ctorName = (value as { constructor?: { name?: string } })?.constructor?.name ?? 'object';
      throw new TypeError(
        `JCS: only plain objects are supported; got ${ctorName}. Convert to a plain object (e.g., Object.fromEntries for Map, toISOString for Date) before hashing.`
      );
    }
    return serializeObject(value as Record<string, unknown>);
  }

  throw new TypeError(`JCS: unsupported value type ${t}`);
}

function serializeArray(arr: unknown[]): string {
  const parts: string[] = [];
  for (const item of arr) {
    parts.push(serialize(item === undefined ? null : item));
  }
  return '[' + parts.join(',') + ']';
}

function serializeObject(obj: Record<string, unknown>): string {
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined);
  keys.sort(compareUtf16);

  const parts: string[] = [];
  for (const key of keys) {
    parts.push(serializeString(key) + ':' + serialize(obj[key]));
  }
  return '{' + parts.join(',') + '}';
}

/**
 * Compare two strings by UTF-16 code unit (per RFC 8785 §3.2.3).
 * V8's default Array.sort() already compares by code unit, but making this
 * explicit guards against future locale-sensitive comparators.
 */
function compareUtf16(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca !== cb) return ca - cb;
  }
  return a.length - b.length;
}

/**
 * Serialize a number per ECMAScript Number::toString (RFC 8785 §3.2.2.3).
 *
 * JavaScript's native String(num) matches Number::toString exactly for all
 * finite numbers, which is what RFC 8785 requires. Non-finite numbers are
 * not valid JSON and throw.
 */
function serializeNumber(n: number): string {
  if (!Number.isFinite(n)) {
    throw new TypeError(`JCS: non-finite number ${n} is not valid JSON`);
  }
  // JSON.stringify matches Number::toString for finite numbers but also handles
  // the -0 case (renders as "0", which JCS requires).
  return JSON.stringify(n);
}

/**
 * Serialize a string per RFC 8785 §3.2.2.2.
 *
 * Rules:
 * - Wrapped in double quotes
 * - Escape " \ and control chars U+0000..U+001F
 * - Use shortest escape form: \b \t \n \f \r for the common ones, \u00XX for others
 * - Do NOT escape forward slash, non-ASCII chars pass through verbatim
 * - Lone surrogates are preserved for backwards compatibility with existing
 *   shared idempotency/signing callers; protocol surfaces that require strict
 *   I-JSON must validate the canonical output at their boundary
 *
 * For a well-formed string these rules are exactly ECMAScript's
 * QuoteJSONString, so `JSON.stringify` produces the same bytes natively. The
 * two differ only on lone surrogates, which `JSON.stringify` escapes as
 * `\udXXX` and this serializer passes through raw; those strings take the
 * regex path instead.
 */
function serializeString(s: string): string {
  if (isWellFormedString(s)) return JSON.stringify(s);
  return '"' + s.replace(JCS_STRING_ESCAPE, escapeJcsCharacter) + '"';
}

function escapeJcsCharacter(ch: string): string {
  switch (ch) {
    case '"':
      return '\\"';
    case '\\':
      return '\\\\';
    case '\b':
      return '\\b';
    case '\t':
      return '\\t';
    case '\n':
      return '\\n';
    case '\f':
      return '\\f';
    case '\r':
      return '\\r';
    default:
      return unicodeEscape(ch.charCodeAt(0));
  }
}
