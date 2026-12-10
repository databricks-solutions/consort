#!/usr/bin/env node
// Keep every Consort version point in lockstep with package.json.
//
// Wired as npm's `version` lifecycle script: `npm version <x>` bumps package.json,
// then npm runs this to sync the rest, so one command bumps ALL points atomically.
// tests/bdd/version-points-sync.test.ts enforces that they never drift.
//
// The release process does NOT commit dist/ to git anymore (it ships in the npm
// tarball); see CONTRIBUTING.md and scripts/resolve-consort-root.sh.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

// Every version point: [repo-relative path, matcher, replacer]. Add a point here and
// the test below starts enforcing it, so the list cannot silently fall behind.
const points = [
  [".claude-plugin/plugin.json", /"version":\s*"[^"]+"/, () => `"version": "${version}"`],
  [".cursor-plugin/plugin.json", /"version":\s*"[^"]+"/, () => `"version": "${version}"`],
  ["integrations/copilot/consort-copilot/plugin.json", /"version":\s*"[^"]+"/, () => `"version": "${version}"`],
  ["commands/start.md", /(\{KIT_REF:-v)\d+\.\d+\.\d+(\})/, (_m, a, b) => `${a}${version}${b}`],
  ["THIRD-PARTY-NOTICES.md", /(@databricks-solutions\/consort v)\d+\.\d+\.\d+/, (_m, a) => `${a}${version}`],
];

const changed = [];
for (const [rel, re, repl] of points) {
  const path = join(root, rel);
  const before = readFileSync(path, "utf8");
  if (!re.test(before)) {
    throw new Error(`sync-version: no version point matched in ${rel} (the point moved or was removed; update scripts/sync-version.mjs).`);
  }
  const after = before.replace(re, repl);
  if (after !== before) {
    writeFileSync(path, after);
    changed.push(rel);
  }
}

if (changed.length) {
  // Stage the synced points so `npm version` folds them into its version commit.
  execFileSync("git", ["add", "--", ...changed], { cwd: root });
  console.log(`sync-version: set ${changed.length} point(s) to ${version}: ${changed.join(", ")}`);
} else {
  console.log(`sync-version: all version points already at ${version}`);
}
