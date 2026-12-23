#!/usr/bin/env node
// lakebase-remove-project: tear down EVERYTHING lakebase-create-project created for a project –
// the self-hosted runner, the GitHub repo, the Lakebase project (hard purge), the local dir and
// its parallel-lane worktrees. The companion to lakebase-create-project.
//
// The handle is derived from the project dir (.env LAKEBASE_PROJECT_ID + DATABRICKS_HOST, the git
// origin remote, the registered runner dir), and the teardown is the lifecycle removeProject –
// scm-utils stopRunner/removeRunner, `gh repo delete`, scm-utils deleteLakebaseProject (--purge).
//
// Dry-run by default (prints the plan). `--yes --confirm <project-name>` performs it.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runnerDir } from "@databricks-solutions/lakebase-scm-utils/lakebase";
import { removeProject, scaffoldHandleFromProjectDir } from "../../consort/orchestrator/provisioning/lifecycle-catalogue.js";

const HELP = `lakebase-remove-project – tear down a scaffolded project (runner, GitHub repo, Lakebase project, dir)

Usage:
  lakebase-remove-project [--project-dir <dir>] [--yes --confirm <project-name>] [--json]

  --project-dir <dir>   the scaffolded project root (default: cwd)
  --yes                 actually tear down (default: dry-run, plan only)
  --confirm <name>      required with --yes; must equal the project name (the dir name)
  --json                print the plan/result as JSON
`;

interface Args {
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
    if (a === "--project-dir") out.projectDir = argv[++i];
    else if (a === "--yes") out.yes = true;
    else if (a === "--confirm") out.confirm = argv[++i];
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const handle = scaffoldHandleFromProjectDir(resolve(args.projectDir), (name) => existsSync(runnerDir(name)));
  const plan = [
    handle.runnerRegistered ? `de-register + remove the self-hosted runner for ${handle.githubRepoFullName}` : "no self-hosted runner",
    handle.githubRepoFullName ? `delete GitHub repo ${handle.githubRepoFullName}` : "no GitHub repo (no origin remote)",
    handle.lakebaseProjectId && handle.databricksHost
      ? `purge Lakebase project ${handle.lakebaseProjectId} on ${handle.databricksHost}`
      : "no Lakebase project (no .env LAKEBASE_PROJECT_ID/DATABRICKS_HOST)",
    `remove ${handle.projectDir} and its lane worktrees`,
  ];
  if (!args.yes) {
    if (args.json) process.stdout.write(JSON.stringify({ dryRun: true, handle, plan }, null, 2) + "\n");
    else process.stdout.write(`lakebase-remove-project (dry-run) ${handle.projectName}\n${plan.map((p) => `  • ${p}`).join("\n")}\nRe-run with --yes --confirm ${handle.projectName} to tear it down.\n`);
    return 0;
  }
  if (args.confirm !== handle.projectName) {
    process.stderr.write(`lakebase-remove-project: --confirm must equal the project name "${handle.projectName}"\n`);
    return 2;
  }
  const res = await removeProject({}, { workspaceDir: handle.projectDir!, setupHandle: { ...handle } });
  if (args.json) process.stdout.write(JSON.stringify({ handle, plan, result: res }, null, 2) + "\n");
  else process.stdout.write(res.ok ? `removed ${handle.projectName}\n${plan.map((p) => `  ✓ ${p}`).join("\n")}\n` : `lakebase-remove-project: ${res.error}\n`);
  return res.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`lakebase-remove-project: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
