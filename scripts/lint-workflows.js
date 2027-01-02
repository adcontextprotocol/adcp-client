#!/usr/bin/env node

const { readdir, readFile } = require('node:fs/promises');
const path = require('node:path');
const { createLinter } = require('actionlint');

// This actionlint build predates two GitHub features. Ignore only these
// messages; every other unknown key or variable still fails.
const KNOWN_GAPS = [
  // `environment.deployment: false`: use an environment's secrets without
  // recording a deployment.
  { kind: 'syntax-check', message: /^unexpected key "deployment" for "environment" section\b/ },
  // The `vars` context: repository and environment configuration variables.
  { kind: 'expression', message: /^undefined variable "vars"\./ },
];

function isKnownGap(result) {
  return KNOWN_GAPS.some(gap => result.kind === gap.kind && gap.message.test(result.message));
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
