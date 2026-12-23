#!/usr/bin/env node
// consort-reap-lane-servers: stop app servers still running from lane worktrees that no longer exist
// (consort/experiment/lane-servers.ts). Lane teardown and consort-reset-feature now stop a lane's servers
// before removing its worktree; this clears the ones left by runs from before that.
//
// Dry-run by default (lists the orphans). `--yes` stops them (SIGTERM). Only processes whose working
// directory is a REMOVED `feature-lane-*` / `consort-lane-*` dir are touched; a live project is never.

import { isCliEntry } from "@databricks-solutions/lakebase-scm-utils/util";
import { listProcessCwds, orphanLaneProcesses, reapOrphanLaneServers } from "../../consort/experiment/lane-servers.js";

const HELP = `consort-reap-lane-servers – stop app servers left running from removed lane worktrees

Usage:
  consort-reap-lane-servers [--yes] [--json]

  --yes    stop them (default: dry-run, list only)
  --json   print the result as JSON
`;

export function main(argv: string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const yes = argv.includes("--yes");
  const json = argv.includes("--json");
  const orphans = yes ? reapOrphanLaneServers() : orphanLaneProcesses(listProcessCwds());
  const byDir = new Map<string, number[]>();
  for (const o of orphans) byDir.set(o.cwd, [...(byDir.get(o.cwd) ?? []), o.pid]);
  if (json) {
    process.stdout.write(`${JSON.stringify({ dryRun: !yes, orphans }, null, 2)}\n`);
    return 0;
  }
  if (orphans.length === 0) {
    process.stdout.write("no orphan lane servers\n");
    return 0;
  }
  for (const [dir, pids] of byDir) process.stdout.write(`  ${yes ? "stopped" : "orphan"} ${pids.length} process(es) from removed ${dir}\n`);
  process.stdout.write(yes ? `stopped ${orphans.length} orphan process(es)\n` : `${orphans.length} orphan process(es) (dry-run: add --yes to stop them)\n`);
  return 0;
}

if (isCliEntry(import.meta.url)) process.exit(main(process.argv.slice(2)));
