#!/usr/bin/env node

const { readdir, readFile } = require('node:fs/promises');
const path = require('node:path');
const { createLinter } = require('actionlint');

// GitHub supports `environment.deployment: false` (use an environment's secrets
// without recording a deployment), but actionlint does not know the key yet.
// Ignore only that message; every other unknown key still fails.
const UNSUPPORTED_ENVIRONMENT_DEPLOYMENT = /^unexpected key "deployment" for "environment" section\b/;

function isKnownGap(result) {
  return result.kind === 'syntax-check' && UNSUPPORTED_ENVIRONMENT_DEPLOYMENT.test(result.message);
}

async function main() {
  const workflowDir = path.join(process.cwd(), '.github', 'workflows');
  const entries = await readdir(workflowDir, { withFileTypes: true });
  const workflowFiles = entries
    .filter(entry => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map(entry => path.join(workflowDir, entry.name))
    .sort();

  if (workflowFiles.length === 0) {
    throw new Error(`No workflow files found in ${path.relative(process.cwd(), workflowDir)}`);
  }

  let issueCount = 0;

  for (const file of workflowFiles) {
    const relativePath = path.relative(process.cwd(), file);
    const input = await readFile(file, 'utf8');
    // actionlint's JS/WASM linter can throw `RuntimeError: unreachable` when
    // the same instance is reused across multiple workflow files. A fresh
    // instance per file keeps diagnostics stable while preserving full linting.
    const lint = await createLinter();
    const results = lint(input, relativePath);

    for (const result of results) {
      if (isKnownGap(result)) continue;
      issueCount += 1;
      console.error(`${result.file}:${result.line}:${result.column}: ${result.message} [${result.kind}]`);
    }
  }

  if (issueCount > 0) {
    console.error(`GitHub Actions workflow lint failed with ${issueCount} issue(s).`);
    process.exit(1);
  }

  console.log(`GitHub Actions workflow lint passed for ${workflowFiles.length} file(s).`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
