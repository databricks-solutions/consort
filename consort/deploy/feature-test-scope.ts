// Feature-scoped deploy verify: the test files THIS feature owns.
//
// A story deploy and the feature deploy prove the feature's working software. Re-running every prior
// feature's suite there repeats the cross-feature regression the PR's CI already runs in full (the one
// full-regression gate), and it grows with every shipped feature. So a local deploy runs only the test
// files this feature added or changed since it forked from its parent tier (committed + uncommitted
// + untracked), handed to run-tests.sh as SFTDD_SCOPE_FILES. A failed CI run is reproduced with the
// full suite locally (ci-failure.ts). A prior feature's test this feature
// EDITED (a superseded test it retargeted) is in the diff, so it stays in scope.
//
// Ids cannot do this: test ids are numbered per feature (T1..Tn in every feature), so an id scope
// selects every feature's same-numbered tests. Files are unambiguous.
//
// Fail-safe: any git failure, no resolvable parent, or an EMPTY scope returns undefined, which
// leaves SFTDD_SCOPE_FILES unset and runs the full suite.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveParentRef } from "../architecture/migration-history-clean.js";

/** Backend pytest files (tests/**, excluding the Python e2e dir) and client Vitest / Playwright files. */
export function isScopedTestFile(path: string): boolean {
  if (/^tests\/e2e\//.test(path)) return false;
  if (/^tests\/(.+\/)?(test_[^/]+|[^/]+_test)\.py$/.test(path)) return true;
  if (/^client\/.+\.(test|spec)\.(ts|tsx|js|jsx|mjs)$/.test(path)) return true;
  return false;
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function lines(s: string): string[] {
  return s.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** The feature's parent tier from the SCM workflow state (`parent_branch`), if recorded. */
function workflowParentBranch(projectDir: string): string | undefined {
  try {
    const ws = JSON.parse(readFileSync(join(projectDir, ".lakebase", "workflow-state.json"), "utf8")) as {
      parent_branch?: string;
    };
    return ws.parent_branch?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** pytest-bdd: a changed `.feature` runs through the step_defs module that binds it. */
function stepDefsBinding(projectDir: string, featureFiles: string[]): string[] {
  if (featureFiles.length === 0) return [];
  const dir = join(projectDir, "tests", "step_defs");
  if (!existsSync(dir)) return [];
  const names = featureFiles.map((f) => basename(f));
  const out: string[] = [];
  for (const f of readdirSync(dir)) {
    if (!/^test_.+\.py$/.test(f)) continue;
    let body = "";
    try {
      body = readFileSync(join(dir, f), "utf8");
    } catch {
      continue;
    }
    if (names.some((n) => body.includes(n))) out.push(`tests/step_defs/${f}`);
  }
  return out;
}

/**
 * The repo-relative test files this feature owns (added/changed vs the merge-base with its parent
 * tier, plus untracked), or undefined to run the full suite. `parentBranch` overrides the workflow
 * state's `parent_branch`; either is tried as `origin/<p>` first, then the local ref.
 */
export function featureTestFiles(projectDir: string, parentBranch?: string): string[] | undefined {
  try {
    const parent = parentBranch ?? workflowParentBranch(projectDir);
    const parentRef = parent
      ? (resolveParentRef(projectDir, `origin/${parent}`) ?? resolveParentRef(projectDir, parent))
      : resolveParentRef(projectDir);
    if (!parentRef) return undefined;
    const base = git(["merge-base", "HEAD", parentRef], projectDir).trim();
    if (!base) return undefined;
    const changed = [
      ...lines(git(["diff", "--name-only", "--diff-filter=d", base], projectDir)),
      ...lines(git(["ls-files", "--others", "--exclude-standard"], projectDir)),
    ];
    const features = changed.filter((p) => /^tests\/features\/.+\.feature$/.test(p));
    const files = [...new Set([...changed.filter(isScopedTestFile), ...stepDefsBinding(projectDir, features)])]
      .filter((p) => existsSync(join(projectDir, p)))
      .sort();
    return files.length > 0 ? files : undefined;
  } catch {
    return undefined;
  }
}
