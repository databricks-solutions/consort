#!/usr/bin/env node
// consort-ci-gate: the promote phase's CI gate. CI is the feature's ONE full-regression gate (the local
// feature deploy verifies only the feature's own tests), so a failed CI run routes into the deploy verify's
// self-heal instead of halting (consort/deploy/ci-failure.ts).
//
//   consort-ci-gate wait   --feature <F> [--project-dir <p>] [--tdd-dir <d>]
//     Runs lakebase-scm-wait-ci. Green: exit 0 (pr-ready -> ci-green). CI failed (wait-ci exit 3) for the
//     first time: records ci-failure.json and exits 0, so the drive reproduces it with the full suite
//     locally. CI failed again after the repair was pushed: exit 3 (the drive raises to the HIL). Every
//     other wait-ci outcome (timeout, no runner, conflict) passes its exit code through unchanged.
//
//   consort-ci-gate repush --feature <F> [--project-dir <p>] [--tdd-dir <d>]
//     Pushes the repaired feature branch and waits until the PR's head is that commit, so the next wait
//     judges the NEW run, never the failed one.

import { spawn, execFileSync } from "node:child_process";
import * as path from "node:path";
import { resolveConsortDir } from "../../consort/config/consort-paths.js";
import { resolveKitBinJs } from "../../consort/config/kit-bin.js";
import { decideCiGate, setCiFailureStatus } from "../../consort/deploy/ci-failure.js";
import { readWorkflowState } from "@databricks-solutions/lakebase-scm-utils/lakebase";
import { isCliEntry } from "@databricks-solutions/lakebase-scm-utils/util";

const WAIT_CI_BIN = "lakebase-scm-wait-ci";

interface Args {
  sub?: string;
  feature?: string;
  projectDir: string;
  consortDir?: string;
  help?: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { projectDir: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--feature":
        out.feature = argv[++i];
        break;
      case "--project-dir":
        out.projectDir = argv[++i];
        break;
      case "--tdd-dir":
      case "--consort-dir":
        out.consortDir = argv[++i];
        break;
      case "-h":
      case "--help":
        out.help = true;
        break;
      default:
        if (!argv[i].startsWith("-") && !out.sub) out.sub = argv[i];
    }
  }
  return out;
}

const HELP = `consort-ci-gate <wait|repush> --feature <F> [--project-dir <p>] [--tdd-dir <d>]

  wait    lakebase-scm-wait-ci; a FIRST CI failure is recorded (ci-failure.json) and routed to the
          full local re-verify + self-heal (exit 0). A failure after the repair was pushed exits 3.
  repush  push the repaired feature branch and wait until the PR's head is that commit.
`;

/** Run wait-ci, streaming its output and keeping a copy for the marker. */
function runWaitCi(projectDir: string): Promise<{ code: number; output: string }> {
  const js = resolveKitBinJs(WAIT_CI_BIN);
  const child = js
    ? spawn("node", [js, "--project-dir", projectDir], { cwd: projectDir })
    : spawn(WAIT_CI_BIN, ["--project-dir", projectDir], { cwd: projectDir });
  let output = "";
  const keep = (chunk: Buffer, sink: NodeJS.WriteStream): void => {
    output += chunk.toString();
    sink.write(chunk);
  };
  child.stdout?.on("data", (c: Buffer) => keep(c, process.stdout));
  child.stderr?.on("data", (c: Buffer) => keep(c, process.stderr));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function repush(projectDir: string, consortDir: string, featureId: string): Promise<number> {
  const branch = readWorkflowState(projectDir)?.branch;
  if (!branch) {
    process.stderr.write("consort-ci-gate repush: no feature branch in .lakebase/workflow-state.json\n");
    return 2;
  }
  // Lease-guarded, like prepare-pr's push: refuses if the remote moved since we last fetched it.
  execFileSync("git", ["push", "--force-with-lease", "-u", "origin", branch], { cwd: projectDir, stdio: "inherit" });
  const head = git(["rev-parse", "HEAD"], projectDir);
  const deadline = Date.now() + 120_000;
  for (;;) {
    let prHead = "";
    try {
      prHead = execFileSync("gh", ["pr", "view", branch, "--json", "headRefOid", "--jq", ".headRefOid"], {
        cwd: projectDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      /* transient: retry until the deadline */
    }
    if (prHead === head) break;
    if (Date.now() > deadline) {
      process.stderr.write(`consort-ci-gate repush: the PR for ${branch} never moved to ${head.slice(0, 8)}\n`);
      return 4;
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  setCiFailureStatus(consortDir, featureId, "repushed");
  process.stdout.write(`consort: pushed the repair for ${featureId} (${head.slice(0, 8)}); waiting on CI again\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  if (a.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!a.feature || (a.sub !== "wait" && a.sub !== "repush")) {
    process.stderr.write(HELP);
    return 2;
  }
  const projectDir = path.resolve(a.projectDir);
  const consortDir = a.consortDir ? path.resolve(a.consortDir) : resolveConsortDir(projectDir);
  if (a.sub === "repush") return repush(projectDir, consortDir, a.feature);
  const { code, output } = await runWaitCi(projectDir);
  const d = decideCiGate(consortDir, a.feature, code, output);
  if (d.message) process.stderr.write(`${d.message}\n`);
  return d.exit;
}

if (isCliEntry(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`consort-ci-gate: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}

