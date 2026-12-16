const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const JCS_MODULE = path.resolve(__dirname, '../../dist/lib/utils/jcs.js');
const { canonicalize, canonicalJsonSha256, canonicalJsonSha256PreservingLoneSurrogates } = require(JCS_MODULE);

// ---------------------------------------------------------------------------
// Oracle: the character-at-a-time implementation that shipped before
// adcp-client#3981, kept verbatim. It is quadratic in memory on long strings
// but defines the bytes every hash has been computed over, so the linear
// implementation must reproduce it exactly.
// ---------------------------------------------------------------------------
function oracleSerializeString(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x5c) {
      out += '\\\\';
    } else if (code === 0x08) {
      out += '\\b';
    } else if (code === 0x09) {
      out += '\\t';
    } else if (code === 0x0a) {
      out += '\\n';
    } else if (code === 0x0c) {
      out += '\\f';
    } else if (code === 0x0d) {
      out += '\\r';
    } else if (code < 0x20) {
      out += '\\u' + code.toString(16).padStart(4, '0');
    } else {
      out += s[i];
    }
  }
  out += '"';
  return out;
}

function oracleEscapeLoneSurrogates(value) {
  let escaped = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        escaped += value.charAt(index) + value.charAt(index + 1);
        index += 1;
        continue;
      }
      escaped += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      escaped += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }
    escaped += value.charAt(index);
  }
  return escaped;
}

/** Oracle canonicalization for the string-only object and array shapes used below. */
function oracleCanonicalize(value) {
  if (typeof value === 'string') return oracleSerializeString(value);
  if (Array.isArray(value)) return '[' + value.map(oracleCanonicalize).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => oracleSerializeString(k) + ':' + oracleCanonicalize(value[k])).join(',') + '}';
}

const sha256Hex = text => createHash('sha256').update(text, 'utf8').digest('hex');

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

/**
 * Code units that exercise every branch: every C0 control, quote, backslash,
 * slash, DEL, U+0080, U+2028/U+2029, BMP text, both surrogate halves at their
 * range edges, a BOM, U+FFFF, and plain ASCII.
 */
const INTERESTING_UNITS = [
  ...Array.from({ length: 0x20 }, (_, c) => c),
  0x22,
  0x5c,
  0x2f,
  0x7f,
  0x80,
  0xe9,
  0x2028,
  0x2029,
  0x65e5,
  0xd800,
  0xd83d,
  0xdbff,
  0xdc00,
  0xde00,
  0xdfff,
  0xfeff,
  0xfffd,
  0xffff,
  0x41,
  0x61,
  0x20,
];

function randomString(rand, maxLength) {
  const length = Math.floor(rand() * (maxLength + 1));
  let out = '';
  for (let i = 0; i < length; i++) {
    const pick = rand();
    if (pick < 0.55) {
      out += String.fromCharCode(INTERESTING_UNITS[Math.floor(rand() * INTERESTING_UNITS.length)]);
    } else if (pick < 0.7) {
      // A valid astral character as a surrogate pair.
      out += String.fromCodePoint(0x10000 + Math.floor(rand() * 0xfffff));
    } else if (pick < 0.85) {
      // Any BMP code unit, including unpaired surrogates.
      out += String.fromCharCode(Math.floor(rand() * 0x10000));
    } else {
      out += 'abcXYZ019 '[Math.floor(rand() * 10)];
    }
  }
  return out;
}

function assertMatchesOracle(jcs, value) {
  const expected = oracleCanonicalize(value);
  assert.equal(jcs.canonicalize(value), expected);
  assert.equal(jcs.canonicalJsonSha256(value), sha256Hex(expected));
  assert.equal(jcs.canonicalJsonSha256PreservingLoneSurrogates(value), sha256Hex(oracleEscapeLoneSurrogates(expected)));
}

/**
 * Compare the linear implementation against the oracle over: every single
 * code unit; every ordered pair of interesting code units; and seeded random
 * strings as values, keys, and array members.
 */
function runOracleComparison(jcs) {
  for (let code = 0; code <= 0xffff; code++) {
    const s = String.fromCharCode(code);
    assert.equal(jcs.canonicalize(s), oracleSerializeString(s), `code unit U+${code.toString(16)}`);
  }
  for (const a of INTERESTING_UNITS) {
    for (const b of INTERESTING_UNITS) {
      assertMatchesOracle(jcs, String.fromCharCode(a, b));
      assertMatchesOracle(jcs, String.fromCharCode(a) + 'x' + String.fromCharCode(b));
    }
  }
  const seed = 0x3981;
  const rand = prng(seed);
  for (let i = 0; i < 4000; i++) {
    const s = randomString(rand, 48);
    const k = randomString(rand, 8);
    try {
      assertMatchesOracle(jcs, s);
      assertMatchesOracle(jcs, { [k]: s, z: [s, k] });
    } catch (err) {
      err.message = `seed ${seed} iteration ${i} (${JSON.stringify(s)}): ${err.message}`;
      throw err;
    }
  }
  // A long string with sparse escapes and surrogates in the middle of long
  // unescaped runs, where a chunked implementation would split runs.
  const long = 'A'.repeat(70_000) + '"\ud800\n' + 'B'.repeat(70_000) + '😀\udfff' + 'C'.repeat(10);
  assertMatchesOracle(jcs, long);
  assertMatchesOracle(jcs, { [long.slice(69_990, 70_010)]: long });
}

describe('JCS (RFC 8785) canonicalization', () => {
  describe('primitives', () => {
    it('serializes null, true, false', () => {
      assert.equal(canonicalize(null), 'null');
      assert.equal(canonicalize(true), 'true');
      assert.equal(canonicalize(false), 'false');
    });

    it('serializes numbers per ECMAScript Number::toString', () => {
      assert.equal(canonicalize(0), '0');
      assert.equal(canonicalize(-0), '0'); // JCS §3.2.2.3: -0 renders as 0
      assert.equal(canonicalize(1), '1');
      assert.equal(canonicalize(1.5), '1.5');
      assert.equal(canonicalize(1e100), '1e+100');
    });

    it('rejects non-finite numbers', () => {
      assert.throws(() => canonicalize(Infinity), /non-finite/);
      assert.throws(() => canonicalize(-Infinity), /non-finite/);
      assert.throws(() => canonicalize(NaN), /non-finite/);
    });

    it('rejects BigInt, undefined, function, symbol', () => {
      assert.throws(() => canonicalize(1n), /BigInt/);
      assert.throws(() => canonicalize(undefined), /undefined/);
      assert.throws(() => canonicalize(() => {}), /function/);
      assert.throws(() => canonicalize(Symbol('x')), /symbol/);
    });
  });

  describe('strings', () => {
    it('wraps in double quotes and escapes control chars', () => {
      assert.equal(canonicalize('hello'), '"hello"');
      assert.equal(canonicalize('with "quotes"'), '"with \\"quotes\\""');
      assert.equal(canonicalize('with\\backslash'), '"with\\\\backslash"');
      assert.equal(canonicalize('tab\there'), '"tab\\there"');
      assert.equal(canonicalize('nl\nhere'), '"nl\\nhere"');
      assert.equal(canonicalize('\u0001bell'), '"\\u0001bell"');
    });

    it('does not escape forward slash or non-ASCII', () => {
      assert.equal(canonicalize('path/to/resource'), '"path/to/resource"');
      assert.equal(canonicalize('café'), '"café"');
      assert.equal(canonicalize('日本'), '"日本"');
    });
  });

  describe('arrays', () => {
    it('preserves element order', () => {
      assert.equal(canonicalize([3, 1, 2]), '[3,1,2]');
    });

    it('coerces undefined elements to null (matches JSON.stringify)', () => {
      assert.equal(canonicalize([1, undefined, 3]), '[1,null,3]');
    });
  });

  describe('objects', () => {
    it('sorts keys by UTF-16 code units', () => {
      assert.equal(canonicalize({ b: 2, a: 1, c: 3 }), '{"a":1,"b":2,"c":3}');
    });

    it('produces identical output regardless of insertion order', () => {
      const a = { foo: 1, bar: 2 };
      const b = { bar: 2, foo: 1 };
      assert.equal(canonicalize(a), canonicalize(b));
    });

    it('drops undefined properties', () => {
      assert.equal(canonicalize({ a: 1, b: undefined }), '{"a":1}');
    });

    it('distinguishes explicit null from missing', () => {
      assert.notEqual(canonicalize({ a: 1, b: null }), canonicalize({ a: 1 }));
    });

    it('handles nested objects with stable sort at every level', () => {
      const out = canonicalize({ z: { y: 2, x: 1 }, a: { c: 3, b: 2 } });
      assert.equal(out, '{"a":{"b":2,"c":3},"z":{"x":1,"y":2}}');
    });
  });

  describe('canonicalJsonSha256', () => {
    it('matches SHA-256 of canonical string', () => {
      const payload = { b: 2, a: 1 };
      const expected = createHash('sha256').update('{"a":1,"b":2}').digest('hex');
      assert.equal(canonicalJsonSha256(payload), expected);
    });

    it('produces same hash for semantically equivalent payloads', () => {
      const a = { budget: 5000, start: '2026-01-01', tags: ['a', 'b'] };
      const b = { tags: ['a', 'b'], start: '2026-01-01', budget: 5000 };
      assert.equal(canonicalJsonSha256(a), canonicalJsonSha256(b));
    });

    it('produces different hash when payload genuinely differs', () => {
      const a = { budget: 5000 };
      const b = { budget: 5001 };
      assert.notEqual(canonicalJsonSha256(a), canonicalJsonSha256(b));
    });
  });

  describe('RFC 8785 test vectors', () => {
    // Subset of vectors from https://www.rfc-editor.org/rfc/rfc8785#appendix-B
    it('A.1: simple object with number', () => {
      assert.equal(canonicalize({ a: 1, b: 2 }), '{"a":1,"b":2}');
    });

    it('key sorting: unicode vs ascii', () => {
      // 'a' (0x61) < 'b' (0x62) < 'é' (0xe9)
      assert.equal(canonicalize({ é: 3, b: 2, a: 1 }), '{"a":1,"b":2,"é":3}');
    });

    it('escapes every C0 control with the short form where one exists, lowercase hex otherwise', () => {
      const short = { 0x08: '\\b', 0x09: '\\t', 0x0a: '\\n', 0x0c: '\\f', 0x0d: '\\r' };
      for (let code = 0; code < 0x20; code++) {
        const escape = short[code] ?? '\\u' + code.toString(16).padStart(4, '0');
        assert.equal(canonicalize(String.fromCharCode(code)), `"${escape}"`);
      }
      assert.equal(canonicalize('\u001f\u000b'), '"\\u001f\\u000b"');
    });

    it('passes DEL, U+2028, U+2029, BOM and astral characters through raw', () => {
      assert.equal(canonicalize('\u007f\u0080\u2028\u2029\ufeff'), '"\u007f\u0080\u2028\u2029\ufeff"');
      assert.equal(canonicalize('\u{1F600}\u{10FFFF}'), '"\u{1F600}\u{10FFFF}"');
    });
  });

  describe('lone surrogates', () => {
    it('canonicalize passes lone surrogates through raw, unlike JSON.stringify', () => {
      assert.equal(canonicalize('a\ud800b'), '"a\ud800b"');
      assert.equal(canonicalize('\udc00"'), '"\udc00\\""');
      assert.equal(canonicalize({ '\udfff': '\ud83d' }), '{"\udfff":"\ud83d"}');
      assert.notEqual(canonicalize('\ud800'), JSON.stringify('\ud800'));
    });

    it('the preserving hash escapes each lone surrogate and leaves pairs whole', () => {
      const value = { k: '\ud800\ud83d\ude00\udc00\udbff' };
      const expected = '{"k":"\\ud800\ud83d\ude00\\udc00\\udbff"}';
      assert.equal(canonicalJsonSha256PreservingLoneSurrogates(value), sha256Hex(expected));
    });

    it('the preserving hash keeps distinct lone surrogates distinct', () => {
      assert.notEqual(
        canonicalJsonSha256PreservingLoneSurrogates({ k: '\ud800' }),
        canonicalJsonSha256PreservingLoneSurrogates({ k: '\ud801' })
      );
      // The plain hash goes through Node's UTF-8 encoder, which maps both to U+FFFD.
      assert.equal(canonicalJsonSha256({ k: '\ud800' }), canonicalJsonSha256({ k: '\ud801' }));
    });

    it('the preserving hash equals the plain hash for well-formed input', () => {
      const value = { a: 'x"\\\n\u2028', b: ['\u{1F600}'] };
      assert.equal(canonicalJsonSha256PreservingLoneSurrogates(value), canonicalJsonSha256(value));
    });
  });

  describe('byte-identical to the pre-#3981 character-at-a-time implementation', () => {
    it('matches the oracle on every code unit, every pair of edge units, and seeded random strings', () => {
      runOracleComparison({ canonicalize, canonicalJsonSha256, canonicalJsonSha256PreservingLoneSurrogates });
    });

    it('matches the oracle when String.prototype.isWellFormed is unavailable', () => {
      // Load a fresh copy of the module with the native check removed, so it
      // takes the regex fallback used by runtimes older than Node 20.
      const native = Object.getOwnPropertyDescriptor(String.prototype, 'isWellFormed');
      const cached = require.cache[JCS_MODULE];
      let fallback;
      try {
        delete String.prototype.isWellFormed;
        delete require.cache[JCS_MODULE];
        fallback = require(JCS_MODULE);
      } finally {
        if (native) Object.defineProperty(String.prototype, 'isWellFormed', native);
        require.cache[JCS_MODULE] = cached;
      }
      assert.notEqual(fallback, require(JCS_MODULE));
      runOracleComparison(fallback);
    });
  });

  describe('long strings stay linear (adcp-client#3981)', () => {
    // A ~20M-character data URL. The character-at-a-time implementation built a
    // rope with one link per character, about 1.3 GB live for 40M characters,
    // and died with "heap out of memory" under this cap. The linear version
    // needs roughly three copies of the string. The cap is the assertion: it
    // does not depend on machine speed, so it cannot flake on a slow runner.
    const HEAP_CAP_MB = 256;
    const SERVER_MODULE = path.resolve(__dirname, '../../dist/lib/server/index.js');

    function hashUnderCappedHeap(body) {
      const script = `
        const { canonicalJsonSha256, canonicalJsonSha256PreservingLoneSurrogates } = require(${JSON.stringify(JCS_MODULE)});
        const { hashPayload } = require(${JSON.stringify(SERVER_MODULE)});
        const payload = { asset: { url: 'data:video/mp4;base64,' + 'A'.repeat(20_000_000) } };
        ${body}
      `;
      return spawnSync(process.execPath, [`--max-old-space-size=${HEAP_CAP_MB}`, '-e', script], {
        encoding: 'utf8',
        timeout: 60_000,
      });
    }

    function assertSurvives(result) {
      assert.equal(result.signal, null, `child was killed (${result.signal}): ${result.stderr.slice(-2000)}`);
      assert.equal(result.status, 0, result.stderr.slice(-2000));
    }

    it('canonicalJsonSha256 hashes a 20M-character string under a 256 MB heap', () => {
      const result = hashUnderCappedHeap(`
        const digest = canonicalJsonSha256(payload);
        const expected = require('crypto').createHash('sha256').update(JSON.stringify(payload)).digest('hex');
        if (digest !== expected) throw new Error('digest mismatch');
      `);
      assertSurvives(result);
    });

    it('hashPayload hashes a 20M-character string under a 256 MB heap', () => {
      const result = hashUnderCappedHeap(`
        const digest = hashPayload(payload);
        if (digest !== canonicalJsonSha256PreservingLoneSurrogates(payload)) throw new Error('digest mismatch');
        if (digest !== canonicalJsonSha256(payload)) throw new Error('well-formed digests diverge');
      `);
      assertSurvives(result);
    });

    it('a 20M-character string with a lone surrogate also stays under the cap', () => {
      const result = hashUnderCappedHeap(`
        payload.asset.url += '\\ud800"';
        canonicalJsonSha256(payload);
        hashPayload(payload);
      `);
      assertSurvives(result);
    });
  });
});
