#!/usr/bin/env node
// consort-reset-feature: return ONE feature to "not started" so a parallel sprint re-drives it from design,
// keeping every accepted piece of work (consort/experiment/feature-reset.ts). Removes the feature's kept lane
// worktree, its Lakebase subtree leaf-first (paired with git where a git branch exists), and its lane mirror.
// Refuses a delivered feature and refuses while a drive is running.
//
// Dry-run by default (prints the plan). `--yes --confirm <feature-id>` performs it.

import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { deleteBranch, deletePairedBranch, listBranches } from "@databricks-solutions/lakebase-scm-utils/lakebase";
import { isCliEntry } from "@databricks-solutions/lakebase-scm-utils/util";
import { resolveConsortDir } from "../../consort/config/consort-paths.js";
import { readProjectInstance } from "../../consort/deploy/deploy.js";
import { executeFeatureReset, planFeatureReset, type FeatureResetPlan } from "../../consort/experiment/feature-reset.js";
import { resetLaneEntry } from "../../consort/experiment/lane-manifest.js";
import { stopLaneServers } from "../../consort/experiment/lane-servers.js";

const HELP = `consort-reset-feature – return one feature to "not started" (a parallel sprint re-drives it)

Usage:
  consort-reset-feature --feature <id> [--project-dir <dir>] [--yes --confirm <id>] [--json]

  --feature <id>        the feature to reset
  --project-dir <dir>   the project root (default: cwd)
  --yes                 actually reset (default: dry-run, plan only)
  --confirm <id>        required with --yes; must equal --feature
  --json                print the plan/result as JSON

Removes the feature's kept lane worktree, its Lakebase branch subtree (feature branch, experiment branches,
their verify children; leaf-first, with the matching git branches local + remote), and its lane mirror, and
returns its lane to pending. Refuses a DELIVERED feature and refuses while a drive is running. Never touches the parent tier, other
features, or the delivery record.
`;

interface Args {
  feature?: string;
  projectDir: string;
  yes: boolean;
  confirm?: string;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { projectDir: process.cwd(), yes: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--feature") out.feature = argv[++i];
    else if (a === "--project-dir") out.projectDir = argv[++i];
    else if (a === "--yes") out.yes = true;
    else if (a === "--confirm") out.confirm = argv[++i];
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/** Local + remote git branch names (remote without the `origin/` prefix). */
function gitBranches(projectDir: string): string[] {
  const out = execFileSync("git", ["branch", "-a", "--format=%(refname:short)"], { cwd: projectDir, encoding: "utf8" });
  return [...new Set(out.split("\n").map((b) => b.trim().replace(/^origin\//, "")).filter(Boolean))];
}

/** Delete a git branch local + remote, whichever sides exist. A remote already gone server-side leaves a
 *  stale tracking ref; that ref is dropped instead. */
function deleteGitBranch(projectDir: string, branch: string): void {
  const has = (ref: string): boolean => {
    try {
      execFileSync("git", ["show-ref", "--verify", "--quiet", ref], { cwd: projectDir });
      return true;
    } catch {
      return false;
    }
  };
  if (has(`refs/heads/${branch}`)) execFileSync("git", ["branch", "-D", branch], { cwd: projectDir, stdio: "ignore" });
  if (has(`refs/remotes/origin/${branch}`)) {
    try {
      execFileSync("git", ["push", "origin", "--delete", branch], { cwd: projectDir, stdio: "ignore" });
    } catch {
      execFileSync("git", ["branch", "-dr", `origin/${branch}`], { cwd: projectDir, stdio: "ignore" });
    }
  }
}

function describe(plan: FeatureResetPlan): string {
  const lines = [`reset ${plan.featureId}:`];
  if (plan.refused) lines.push(`  REFUSED: ${plan.refused}`);
  lines.push(plan.worktree ? `  remove lane worktree ${plan.worktree}` : "  no kept lane worktree");
  if (plan.lakebaseBranches.length === 0) lines.push("  no Lakebase branches for this feature");
  for (const b of plan.lakebaseBranches) lines.push(`  delete ${b} (${plan.pairedBranches.includes(b) ? "Lakebase + git" : "Lakebase"})`);
  for (const b of plan.gitOnlyBranches) lines.push(`  delete git branch ${b}`);
  lines.push(plan.laneMirror ? `  remove lane mirror ${plan.laneMirror}` : "  no lane mirror");
  if (plan.laneEntry) lines.push("  return its lane to pending (the dashboard's last-run status)");
  return `${lines.join("\n")}\n`;
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!args.feature) {
    process.stderr.write(HELP);
    return 2;
  }
  const projectDir = resolve(args.projectDir);
  // The substrate resolves the Databricks workspace from the CURRENT directory's .env (then the profile
  // chain), so act from the project itself: run elsewhere, it fell back to the DEFAULT profile.
  process.chdir(projectDir);
  const consortDir = resolveConsortDir(projectDir);
  const instance = readProjectInstance(projectDir);
  if (!instance) {
    process.stderr.write("consort-reset-feature: no LAKEBASE_PROJECT_ID in the project's .env\n");
    return 2;
  }
  const plan = planFeatureReset({
    projectDir,
    consortDir,
    featureId: args.feature,
    branches: (await listBranches({ instance })).map((b) => ({ nameLeaf: b.nameLeaf, sourceBranchId: b.sourceBranchId })),
    gitBranches: gitBranches(projectDir),
  });
  if (!args.yes) {
    process.stdout.write(args.json ? `${JSON.stringify({ dryRun: true, plan }, null, 2)}\n` : `${describe(plan)}(dry-run: add --yes --confirm ${args.feature} to perform it)\n`);
    return plan.refused ? 3 : 0;
  }
  if (args.confirm !== args.feature) {
    process.stderr.write(`consort-reset-feature: --confirm must equal the feature id (${args.feature})\n`);
    return 2;
  }
  const result = await executeFeatureReset(plan, {
    removeWorktree: (path) => {
      // Stop the lane's served app first (its deploys leave uvicorn running from the worktree).
      stopLaneServers(path);
      execFileSync("git", ["worktree", "remove", "--force", path], { cwd: projectDir, stdio: "ignore" });
      execFileSync("git", ["worktree", "prune"], { cwd: projectDir, stdio: "ignore" });
    },
    deletePaired: async (branch) => (await deletePairedBranch({ instance, branch, cwd: projectDir })).warnings,
    deleteLakebase: async (branch) => deleteBranch({ instance, branch }),
    deleteGit: (branch) => deleteGitBranch(projectDir, branch),
    removeMirror: (path) => rmSync(path, { recursive: true, force: true }),
    resetLaneEntry: (featureId) => resetLaneEntry(projectDir, featureId),
  });
  if (args.json) process.stdout.write(`${JSON.stringify({ plan, ...result }, null, 2)}\n`);
  else {
    for (const d of result.done) process.stdout.write(`  ✓ ${d}\n`);
    for (const f of result.failed) process.stdout.write(`  ✗ ${f}\n`);
  }
  return plan.refused ? 3 : result.failed.length > 0 ? 1 : 0;
}

if (isCliEntry(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e: unknown) => {
      process.stderr.write(`consort-reset-feature: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
