/**
 * Every digest, hash and signature field AdCP defines is classified by what it
 * covers (`src/lib/adapters/version/digests.ts`), so a release that adds one
 * fails here until someone decides what conversion must leave alone.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { DIGEST_FIELDS, DETACHED_DIGESTS } = require('../../dist/lib/adapters/version/digests.js');

const CACHE = path.join(__dirname, '../../schemas/cache');
const RELEASES = fs.readdirSync(CACHE).filter(name => /^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/.test(name));

/** Names, patterns and descriptions that say a field holds a digest or a signature. */
const NAME = /digest|sha256|checksum|fingerprint|(?:^|_)(?:hash|hashed|signature|proof|etag)(?:$|_)/;
const TEXT = /\bSHA-?256\b|RFC 8785|\bJCS\b|\bHMAC\b|\bJWS signature\b/i;

/** Fields the search finds that hold no digest: they name, count or describe one. */
const NOT_A_DIGEST = new Set(
  Object.entries({
    // Declarations of what a peer signs, hashes or accepts.
    covers_content_digest: 'a signing policy',
    request_signing: 'a capability',
    accepted_proof_formats: 'format names',
    proof_formats: 'format names',
    proof_format: 'a format name',
    requires_signature: 'a flag',
    signature_id: 'an identifier',
    supported_hashed_identifiers: 'identifier types',
  }).map(([field]) => field)
);

function digestFields(release) {
  const found = new Map();
  const visit = (node, file) => {
    if (node === null || typeof node !== 'object') return;
    if (!Array.isArray(node) && node.properties !== null && typeof node.properties === 'object') {
      for (const [name, schema] of Object.entries(node.properties)) {
        const pattern = String(schema?.pattern ?? '');
        const ref = String(schema?.$ref ?? '');
        const isString = schema?.type === 'string';
        const says =
          isString && TEXT.test(String(schema?.description ?? '')) && /sha256|\[a-f0-9\]|A-Za-z0-9_-/.test(pattern);
        // The digest inside `canonical_content_digest` and `physical_checksums[]`, classified by those names.
        if (name === 'value' && /core\/reporting-(?:canonical-content-digest|verification)\.json$/.test(file)) continue;
        if (NAME.test(name) || /sha256|[a-f0-9]\]\{64\}/.test(pattern) || /digest|jws/.test(ref) || says) {
          if (!found.has(name)) found.set(name, file);
        }
      }
    }
    for (const child of Object.values(node)) visit(child, file);
  };
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'bundled' && entry.name !== 'mcp') walk(file);
      } else if (entry.name.endsWith('.json') && !/^(?:index|manifest)/.test(entry.name)) {
        visit(JSON.parse(fs.readFileSync(file, 'utf8')), path.relative(CACHE, file));
      }
    }
  };
  walk(path.join(CACHE, release));
  return found;
}

/** Every property name any packaged schema defines. */
function propertyNames() {
  const names = new Set();
  const visit = node => {
    if (node === null || typeof node !== 'object') return;
    if (!Array.isArray(node) && node.properties !== null && typeof node.properties === 'object') {
      for (const name of Object.keys(node.properties)) names.add(name);
    }
    for (const child of Object.values(node)) visit(child);
  };
  for (const release of RELEASES) {
    for (const file of fs.readdirSync(path.join(CACHE, release), { recursive: true })) {
      if (file.endsWith('.json') && !file.startsWith('bundled') && !file.startsWith('mcp')) {
        visit(JSON.parse(fs.readFileSync(path.join(CACHE, release, file), 'utf8')));
      }
    }
  }
  return names;
}

describe('digest, hash and signature fields', () => {
  test('the packaged releases are read', () => assert.ok(RELEASES.length >= 5, RELEASES.join()));

  for (const release of RELEASES) {
    test(`each one in AdCP ${release} is classified`, () => {
      const unclassified = [...digestFields(release)]
        .filter(([name]) => !Object.hasOwn(DIGEST_FIELDS, name) && !NOT_A_DIGEST.has(name))
        .map(([name, file]) => `${name} (${file})`);
      assert.deepEqual(
        unclassified,
        [],
        'Say what each covers in src/lib/adapters/version/digests.ts, so that conversion leaves it alone.'
      );
    });
  }

  test('each classified field, and each member it covers, is one AdCP defines', () => {
    const names = propertyNames();
    const unknown = Object.keys(DIGEST_FIELDS).filter(name => !names.has(name));
    for (const coverage of [...Object.values(DIGEST_FIELDS), ...DETACHED_DIGESTS.map(entry => entry.coverage)]) {
      const covered =
        coverage.covers === 'parent' ? [coverage.member] : Array.isArray(coverage.members) ? coverage.members : [];
      unknown.push(...covered.filter(name => !names.has(name)));
    }
    assert.deepEqual(unknown, []);
  });

  test('a field that covers nothing says why', () => {
    for (const [name, coverage] of Object.entries(DIGEST_FIELDS)) {
      if (coverage.covers === 'nothing') assert.ok(coverage.because.length > 10, name);
    }
  });
});
