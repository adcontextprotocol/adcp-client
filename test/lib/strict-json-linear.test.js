const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const STRICT_JSON_MODULE = path.resolve(__dirname, '../../dist/lib/signing/agent-resolver/strict-json.js');
const { parseStrictJson, StrictJsonError } = require(STRICT_JSON_MODULE);
const sjp = require('secure-json-parse');

// ---------------------------------------------------------------------------
// Oracle: parseStrictJson as it shipped on 13.x before adcp-client#3981, kept
// verbatim apart from types. On 13.x the duplicate-key tokenizer is private to
// the module, so the whole parse is compared. Its string reader appended one
// character at a time, which is quadratic in memory on a long string value.
// The linear reader must accept, reject, and report exactly as this one does.
// ---------------------------------------------------------------------------
class OracleError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

function oracleParseStrictJson(text) {
  oracleRejectDuplicateKeys(text);
  try {
    return sjp.parse(text, null, { protoAction: 'error', constructorAction: 'error' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('forbidden prototype property')) {
      throw new OracleError('forbidden_prototype_property', message);
    }
    throw new OracleError('invalid_json', message);
  }
}

function oracleRejectDuplicateKeys(text) {
  const stack = [];
  let expectingKey = false;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '{') {
      stack.push({ kind: 'object', keys: new Set() });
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
      const { value, end } = oracleReadString(text, i);
      if (expectingKey) {
        const top = stack[stack.length - 1];
        if (top?.kind === 'object') {
          if (top.keys.has(value)) {
            throw new OracleError('duplicate_key', `Duplicate key "${value}" at offset ${i}`, {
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
    while (i < len) {
      const c = text[i];
      if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
      i++;
    }
  }
}

function oracleReadString(text, start) {
  let i = start + 1;
  let out = '';
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      return { value: out, end: i + 1 };
    }
    if (ch.charCodeAt(0) < 0x20) {
      throw new OracleError('invalid_json', `Unescaped control character at offset ${i} (RFC 8259 §7)`, {
        offset: i,
      });
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) {
        throw new OracleError('invalid_json', `Unterminated escape at offset ${i}`, { offset: i });
      }
      if (next === '"' || next === '\\' || next === '/') {
        out += next;
        i += 2;
        continue;
      }
      if (next === 'b') {
        out += '\b';
        i += 2;
        continue;
      }
      if (next === 'f') {
        out += '\f';
        i += 2;
        continue;
      }
      if (next === 'n') {
        out += '\n';
        i += 2;
        continue;
      }
      if (next === 'r') {
        out += '\r';
        i += 2;
        continue;
      }
      if (next === 't') {
        out += '\t';
        i += 2;
        continue;
      }
      if (next === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (hex.length !== 4 || /[^0-9a-fA-F]/.test(hex)) {
          throw new OracleError('invalid_json', `Invalid unicode escape at offset ${i}`, { offset: i });
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      }
      throw new OracleError('invalid_json', `Invalid escape \\${next} at offset ${i}`, { offset: i });
    }
    out += ch;
    i++;
  }
  throw new OracleError('invalid_json', `Unterminated string starting at offset ${start}`, { offset: start });
}

function outcome(fn, text) {
  try {
    return { ok: true, value: fn(text) };
  } catch (err) {
    return { ok: false, code: err.code, message: err.message, detail: err.detail };
  }
}

/** Deterministic PRNG (mulberry32) so a failure reproduces from its seed. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Pieces of a string literal's body. Most are legal JSON; a few are not, so
// the error paths (and their offsets) are compared too.
const LITERAL_PIECES = [
  'a',
  'b',
  'key',
  ' ',
  '/',
  'é',
  ' ',
  '\u{1F600}',
  '\ud800',
  '\udc00',
  '\\"',
  '\\\\',
  '\\/',
  '\\b',
  '\\f',
  '\\n',
  '\\r',
  '\\t',
  '\\u0061',
  '\\u0000',
  '\\uD83D\\uDE00',
  '\\ud800',
  '\\uDFFF',
  '\\u00e9',
];
const BAD_PIECES = ['\\x', '\\u12', '\\uZZZZ', '\n', '\u0001', '\\', '\\a', '\\U0061'];

function randomLiteralBody(rand) {
  const count = Math.floor(rand() * 6);
  let out = '';
  for (let i = 0; i < count; i++) {
    const pool = rand() < 0.06 ? BAD_PIECES : LITERAL_PIECES;
    out += pool[Math.floor(rand() * pool.length)];
  }
  return out;
}

function randomDocument(rand) {
  const keys = [];
  const n = 1 + Math.floor(rand() * 4);
  for (let i = 0; i < n; i++) {
    // Re-use an earlier key now and then so duplicate detection is exercised,
    // sometimes with an equivalent but differently escaped spelling.
    if (keys.length > 0 && rand() < 0.3) {
      const prior = keys[Math.floor(rand() * keys.length)];
      keys.push(rand() < 0.5 ? prior : prior.replace(/a/g, '\\u0061'));
    } else {
      keys.push(randomLiteralBody(rand));
    }
  }
  const members = keys.map(k => `"${k}":${rand() < 0.5 ? `"${randomLiteralBody(rand)}"` : '[1,{"x":"y"}]'}`);
  let doc = `{${members.join(',')}}`;
  // Occasionally truncate to hit unterminated strings and escapes.
  if (rand() < 0.08) doc = doc.slice(0, Math.floor(rand() * doc.length));
  return doc;
}

describe('strict JSON tokenizer: linear string reading (adcp-client#3981)', () => {
  it('accepts, rejects, and reports exactly as the pre-#3981 tokenizer on seeded random documents', () => {
    const seed = 0x3981;
    const rand = prng(seed);
    let rejected = 0;
    let duplicates = 0;
    for (let i = 0; i < 20_000; i++) {
      const doc = randomDocument(rand);
      const expected = outcome(oracleParseStrictJson, doc);
      const actual = outcome(parseStrictJson, doc);
      assert.deepEqual(actual, expected, `seed ${seed} iteration ${i}: ${JSON.stringify(doc)}`);
      if (!expected.ok) rejected++;
      if (expected.code === 'duplicate_key') duplicates++;
    }
    // Guard the generator itself: both outcomes must be well represented.
    assert.ok(rejected > 1000, `only ${rejected} rejections`);
    assert.ok(duplicates > 500, `only ${duplicates} duplicate keys`);
  });

  it('decodes escapes in keys before comparing them', () => {
    assert.throws(
      () => parseStrictJson('{"a\\nb":1,"a\\u000ab":2}'),
      err => err instanceof StrictJsonError && err.code === 'duplicate_key' && err.detail.key === 'a\nb'
    );
    assert.throws(
      () => parseStrictJson('{"\\ud83d\\ude00":1,"\u{1F600}":2}'),
      err => err instanceof StrictJsonError && err.code === 'duplicate_key' && err.detail.key === '\u{1F600}'
    );
    assert.doesNotThrow(() => parseStrictJson('{"a\\/b":1,"a\\\\/b":2}'));
  });

  it('parses a 20M-character string value under a 128 MB heap', () => {
    // The character-at-a-time reader built a rope with a link per character
    // (over 600 MB live here) and died with "heap out of memory" under this
    // cap. The cap is the assertion, so this does not depend on machine speed.
    const script = `
      const { parseStrictJson } = require(${JSON.stringify(STRICT_JSON_MODULE)});
      const body = JSON.stringify({ asset: { url: 'data:video/mp4;base64,' + 'A'.repeat(20_000_000) }, k: 'a\\\\n"b' });
      const parsed = parseStrictJson(body);
      if (parsed.asset.url.length !== 20_000_022) throw new Error('wrong value');
    `;
    const result = spawnSync(process.execPath, ['--max-old-space-size=128', '-e', script], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(result.signal, null, `child was killed (${result.signal}): ${result.stderr.slice(-2000)}`);
    assert.equal(result.status, 0, result.stderr.slice(-2000));
  });
});
