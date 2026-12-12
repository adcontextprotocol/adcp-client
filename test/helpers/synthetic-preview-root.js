'use strict';

/**
 * A relabelled copy of the SDK's 3.3 schema source, registered as an external
 * schema root for a 3.3 prerelease version.
 *
 * SDK 17.0.0 pins the AdCP 3.3.0 GA release and packages no prerelease bundle,
 * but the preview-negotiation paths (exact prerelease selection, unpinned
 * preview discovery, the capability re-probe at an advertised preview pin) stay
 * in the SDK for the next preview line. Tests that exercise them register this
 * root so a client or server can be constructed on a preview pin. The content is
 * the 3.3.0 schema set with only its `$id` version segment and bundle version
 * rewritten: it is a loader fixture, not a published bundle.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ADCP_VERSION } = require('../../dist/lib/version.js');
const {
  registerExternalSchemaRoot,
  unregisterExternalSchemaRoot,
} = require('../../dist/lib/validation/schema-loader.js');

const SOURCE_VERSION = ADCP_VERSION;
const SOURCE_ROOT = path.resolve(__dirname, '../../schemas/cache', SOURCE_VERSION);

/** The synthetic preview label (the last published 3.3 release candidate). */
const SYNTHETIC_PREVIEW_PIN = '3.3.0-rc.3';

/**
 * Copy the pinned schema source to a temporary directory, relabel it as
 * `version`, and register it as that version's external schema root.
 *
 * `options.mutate(root, editSchema)` runs before registration so a test can
 * give the synthetic release a schema difference of its own (a field the
 * pinned release does not define, or one it drops). `editSchema(relative, fn)`
 * parses `root/relative`, passes it to `fn` and writes the result back.
 *
 * @returns {() => void} cleanup that unregisters the root and deletes the copy
 */
function registerSyntheticPreviewRoot(version = SYNTHETIC_PREVIEW_PIN, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-synthetic-preview-'));
  fs.cpSync(SOURCE_ROOT, root, {
    recursive: true,
    filter: source => !['bundled', 'mcp', '_provenance.json'].includes(path.basename(source)),
  });
  for (const relative of fs.readdirSync(root, { recursive: true })) {
    if (!relative.endsWith('.json')) continue;
    const filename = path.join(root, relative);
    const text = fs.readFileSync(filename, 'utf8');
    let next = text.replaceAll(`/schemas/${SOURCE_VERSION}/`, `/schemas/${version}/`);
    if (relative === 'index.json' || relative === 'manifest.json') {
      next = next
        .replaceAll(`"adcp_version": "${SOURCE_VERSION}"`, `"adcp_version": "${version}"`)
        .replaceAll(`"published_version": "${SOURCE_VERSION}"`, `"published_version": "${version}"`);
    }
    if (next !== text) fs.writeFileSync(filename, next);
  }
  if (options.mutate) {
    const editSchema = (relative, fn) => {
      const filename = path.join(root, relative);
      const schema = JSON.parse(fs.readFileSync(filename, 'utf8'));
      fs.writeFileSync(filename, JSON.stringify(fn(schema) ?? schema));
    };
    options.mutate(root, editSchema);
  }
  registerExternalSchemaRoot(version, root);
  return () => {
    unregisterExternalSchemaRoot(version);
    fs.rmSync(root, { recursive: true, force: true });
  };
}

module.exports = { SYNTHETIC_PREVIEW_PIN, registerSyntheticPreviewRoot };
