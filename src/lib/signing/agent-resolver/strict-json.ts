/**
 * Strict JSON parser for the brand_json_url discovery chain. Two hardening
 * passes the spec mandates that the platform `JSON.parse` does not provide:
 *
 *   1. **Duplicate-key rejection.** `JSON.parse('{"a":1,"a":2}')` silently
 *      keeps the last value. The brand_json_url verifier algorithm
 *      (security.mdx step 4) requires duplicate-key detection because the
 *      same trust-root document MUST NOT parse to two different shapes
 *      across verifiers — that is the parser-differential vector that
 *      step 14 of the verifier checklist closes on the request body, and
 *      the same closure applies on the brand.json bootstrap fetch.
 *
 *   2. **Prototype-pollution rejection.** Backed by `secure-json-parse` —
 *      `__proto__` and `constructor` keys raise rather than mutating the
 *      prototype chain.
 *
 * Body cap is enforced by the caller (the SSRF fetch wrapper). This module
 * works against an already-bounded UTF-8 string. Errors are typed so the
 * resolver can surface `request_signature_brand_json_malformed` directly.
 */

import sjp from 'secure-json-parse';

export type StrictJsonErrorCode = 'invalid_json' | 'duplicate_key' | 'forbidden_prototype_property';

export class StrictJsonError extends Error {
  readonly code: StrictJsonErrorCode;
  readonly detail: { offset?: number; key?: string };
  constructor(code: StrictJsonErrorCode, message: string, detail: { offset?: number; key?: string } = {}) {
    super(message);
    this.name = 'StrictJsonError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Parse JSON text under the strict rules above. Returns the parsed value on
 * success; throws `StrictJsonError` on any reject path.
 *
 * Implementation: first scan the source for duplicate keys at any object
 * scope, then hand the source to `secure-json-parse` for prototype-property
 * rejection and the actual structural parse. Two passes is fine for the
 * 256 KiB brand.json budget — both are linear, the constant factor is small,
 * and we never trust the tokenizer to produce the value (it's only a guard).
 */
export function parseStrictJson(text: string, maxDepth = Number.POSITIVE_INFINITY): unknown {
  rejectDuplicateJsonKeys(text, maxDepth);
  try {
    return sjp.parse(text, null, { protoAction: 'error', constructorAction: 'error' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('forbidden prototype property')) {
      throw new StrictJsonError('forbidden_prototype_property', message);
    }
    throw new StrictJsonError('invalid_json', message);
  }
}

/**
 * Walk the source character-by-character and reject when any object scope
 * declares the same key twice. Comments are not legal JSON, so a `//` or
 * `/*` inside a string is fine and outside a string would already be a
 * parse error (caught downstream). This routine only needs to track:
 *   - whether we are inside a string (with escape handling),
 *   - the stack of open object scopes (each owning a `Set<string>`),
 *   - whether the next quoted-string at object scope is the key half of
 *     a key-value pair.
 */
export function rejectDuplicateJsonKeys(text: string, maxDepth = Number.POSITIVE_INFINITY): void {
  type Scope = { kind: 'object'; keys: Set<string> } | { kind: 'array' };
  const stack: Scope[] = [];
  /** True when at an object scope and the next string token is a key. */
  let expectingKey = false;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '{') {
      if (stack.length >= maxDepth) throw new StrictJsonError('invalid_json', 'JSON nesting exceeds limit');
      stack.push({ kind: 'object', keys: new Set<string>() });
      expectingKey = true;
      i++;
      continue;
    }
    if (ch === '}') {
      stack.pop();
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === '[') {
      if (stack.length >= maxDepth) throw new StrictJsonError('invalid_json', 'JSON nesting exceeds limit');
      stack.push({ kind: 'array' });
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === ']') {
      stack.pop();
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === ',') {
      const top = stack[stack.length - 1];
      expectingKey = top?.kind === 'object';
      i++;
      continue;
    }
    if (ch === ':') {
      expectingKey = false;
      i++;
      continue;
    }
    if (ch === '"') {
      const { value, end } = readString(text, i);
      if (expectingKey) {
        const top = stack[stack.length - 1];
        if (top?.kind === 'object') {
          if (top.keys.has(value)) {
            throw new StrictJsonError('duplicate_key', `Duplicate key "${value}" at offset ${i}`, {
              offset: i,
              key: value,
            });
          }
          top.keys.add(value);
        }
      }
      i = end;
      continue;
    }
    // Any other character is part of a primitive (number, true/false/null);
    // skip until we hit whitespace, structural punctuation, or end of input.
    while (i < len) {
      const c = text[i]!;
      if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
      i++;
    }
  }
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

function readString(text: string, start: number): { value: string; end: number } {
  // text[start] is the opening quote.
  //
  // Unescaped runs are copied with one `slice` each and the pieces joined at
  // the end. Appending one character at a time would make V8 build a rope with
  // a link per character, which costs gigabytes on a signed body carrying a
  // multi-megabyte string such as a base64 data URL (adcp-client#3981).
  let i = start + 1;
  let runStart = i;
  const pieces: string[] = [];
  const len = text.length;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 0x22) {
      pieces.push(text.slice(runStart, i));
      return { value: pieces.join(''), end: i + 1 };
    }
    // RFC 8259 §7: unescaped control characters (U+0000–U+001F) are forbidden
    // inside JSON strings. The platform `JSON.parse` would reject them; the
    // tokenizer must reject them too so its accepted dialect tracks JSON's
    // (otherwise an attacker who can inject a literal control char into a
    // brand.json key smuggles a key that the tokenizer dedupes but the
    // parser rejects, decoupling our two passes).
    if (code < 0x20) {
      throw new StrictJsonError('invalid_json', `Unescaped control character at offset ${i} (RFC 8259 §7)`, {
        offset: i,
      });
    }
    if (code !== 0x5c) {
      i++;
      continue;
    }
    pieces.push(text.slice(runStart, i));
    const next = text[i + 1];
    if (next === undefined) {
      throw new StrictJsonError('invalid_json', `Unterminated escape at offset ${i}`, { offset: i });
    }
    const simple = Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, next) ? SIMPLE_ESCAPES[next] : undefined;
    if (simple !== undefined) {
      pieces.push(simple);
      i += 2;
    } else if (next === 'u') {
      const hex = text.slice(i + 2, i + 6);
      if (hex.length !== 4 || /[^0-9a-fA-F]/.test(hex)) {
        throw new StrictJsonError('invalid_json', `Invalid unicode escape at offset ${i}`, { offset: i });
      }
      pieces.push(String.fromCharCode(parseInt(hex, 16)));
      i += 6;
    } else {
      throw new StrictJsonError('invalid_json', `Invalid escape \\${next} at offset ${i}`, { offset: i });
    }
    runStart = i;
  }
  throw new StrictJsonError('invalid_json', `Unterminated string starting at offset ${start}`, { offset: start });
}
