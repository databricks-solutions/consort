#!/usr/bin/env node
// consort-register-runner: register (and start) a self-hosted GitHub Actions runner for a repo.
//
//   consort-register-runner --owner <o> --repo <r> [--runner-version <v>] [--dry-run]
//
// Every scaffolded project's `.github/workflows/*` is `runs-on: self-hosted`, so promotion CI never
// starts until a runner is registered against the repo (PR checks sit queued forever). This is the
// ONE helper both `setup.sh` (stand-up Step 6b) and the rehydrate runbook call, instead of each
// carrying the 30-line blob. Idempotent: an already-online runner is left alone; a stale local
// config is cleared + re-registered (`--replace`). Convention: runner dir `~/.lakebase/runners/<repo>`,
// name `lakebase-<repo>`, label `self-hosted`.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isCliEntry } from "@databricks-solutions/lakebase-scm-utils/util";

interface Args {
  owner?: string;
  repo?: string;
  runnerVersion?: string;
  dryRun?: boolean;
  help?: boolean;
}

const DEFAULT_RUNNER_VERSION = "2.333.1";

function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--owner": out.owner = argv[++i]; break;
      case "--repo": out.repo = argv[++i]; break;
      case "--runner-version": out.runnerVersion = argv[++i]; break;
      case "--dry-run": out.dryRun = true; break;
      case "--help": case "-h": out.help = true; break;
      default: break;
    }
  }
  return out;
}

function help(): string {
  return `consort-register-runner – register + start a self-hosted GitHub Actions runner for a repo

Usage:
  consort-register-runner --owner <o> --repo <r> [--runner-version <v>] [--dry-run]

Every scaffolded repo's workflows are 'runs-on: self-hosted', so promotion CI stays queued
until a runner is registered. Idempotent: an online runner is skipped; a stale local config
is cleared and re-registered. Runner dir ~/.lakebase/runners/<repo>, name lakebase-<repo>.

Flags:
  --owner <o>            GitHub owner/org of the repo (required)
  --repo <r>             Repo name (required)
  --runner-version <v>   actions-runner version (default: ${DEFAULT_RUNNER_VERSION})
  --dry-run              Print the gh/config steps without registering
  --help                 Show this help
`;
}

/** Trimmed stdout of a command, or "" on any failure (used for best-effort gh api probes). */
function tryOut(cmd: string, cmdArgs: string[]): string {
  try {
    return execFileSync(cmd, cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** Is a runner of this name already ONLINE for the repo? (the idempotent skip) */
function runnerOnline(ownerRepo: string, runnerName: string): boolean {
  const status = tryOut("gh", [
    "api",
    `repos/${ownerRepo}/actions/runners`,
    "-q",
    `.runners[] | select(.name=="${runnerName}") | .status`,
  ]);
  return status.split(/\r?\n/).includes("online");
}

export async function runRegisterRunner(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(help());
    return 0;
  }
  if (!args.owner || !args.repo) {
    process.stderr.write("consort-register-runner: --owner and --repo are required.\n");
    return 2;
  }
  const owner = args.owner;
  const repo = args.repo;
  const ownerRepo = `${owner}/${repo}`;
  const version = args.runnerVersion ?? DEFAULT_RUNNER_VERSION;
  const dryRun = args.dryRun === true;

  for (const tool of ["gh", "curl", "tar"]) {
    if (!tryOut("command", ["-v", tool]) && !tryOut("which", [tool])) {
      process.stderr.write(`consort-register-runner: required tool not found on PATH: ${tool}\n`);
      return 2;
    }
  }

  const runnerOs = process.platform === "darwin" ? "osx" : "linux";
  const runnerArch = process.arch === "arm64" ? "arm64" : "x64";
  const archive = `actions-runner-${runnerOs}-${runnerArch}-${version}.tar.gz`;
  const cacheDir = join(homedir(), ".cache", "github-actions-runner");
  const runnerDir = join(homedir(), ".lakebase", "runners", repo); // kit convention
  const runnerName = `lakebase-${repo}`; // kit convention

  if (runnerOnline(ownerRepo, runnerName)) {
    process.stdout.write(`consort-register-runner: runner '${runnerName}' already online – skipping.\n`);
    return 0;
  }

  const sh = (cmd: string, cmdArgs: string[], opts: { cwd?: string } = {}): void => {
    if (dryRun) {
      process.stdout.write(`[dry-run] ${cmd} ${cmdArgs.join(" ")}\n`);
      return;
    }
    execFileSync(cmd, cmdArgs, { stdio: "inherit", cwd: opts.cwd });
  };

  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(runnerDir, { recursive: true });

  const archivePath = join(cacheDir, archive);
  if (!existsSync(archivePath)) {
    process.stdout.write(`consort-register-runner: downloading actions-runner ${version} (${runnerOs}-${runnerArch})\n`);
    sh("curl", ["-fsSL", "-o", archivePath, `https://github.com/actions/runner/releases/download/v${version}/${archive}`]);
  }
  if (!existsSync(join(runnerDir, "config.sh"))) {
    sh("tar", ["-xzf", archivePath, "-C", runnerDir]);
  }
  // macOS SIGKILLs ("Killed: 9") runner binaries carrying com.apple.quarantine; strip it.
  if (runnerOs === "osx" && !dryRun) {
    try {
      execFileSync("xattr", ["-dr", "com.apple.quarantine", runnerDir], { stdio: "ignore" });
    } catch {
      /* no quarantine attr – fine */
    }
  }

  process.stdout.write("consort-register-runner: minting a registration token (short-lived, single-use)\n");
  if (dryRun) {
    process.stdout.write(`[dry-run] gh api -X POST repos/${ownerRepo}/actions/runners/registration-token\n`);
    return 0;
  }
  let regToken: string;
  try {
    regToken = execFileSync(
      "gh",
      ["api", "-X", "POST", `repos/${ownerRepo}/actions/runners/registration-token`, "-q", ".token"],
      { encoding: "utf8" },
    ).trim();
  } catch {
    process.stderr.write(
      `consort-register-runner: could not mint a runner token for ${ownerRepo}. ` +
        "A 404 means the gh user can't see the repo – sign in as the owner or set GITHUB_TOKEN.\n",
    );
    return 1;
  }

  // A re-run on an already-configured local dir makes config.sh HARD-STOP; clear it first so
  // re-registration is idempotent. `--replace` then cleans up the now-dangling same-name server
  // registration.
  if (existsSync(join(runnerDir, ".runner"))) {
    try {
      execFileSync(join(runnerDir, "config.sh"), ["remove", "--local"], { cwd: runnerDir, stdio: "ignore" });
    } catch {
      /* best-effort */
    }
  }
  execFileSync(
    join(runnerDir, "config.sh"),
    ["--url", `https://github.com/${ownerRepo}`, "--token", regToken, "--name", runnerName, "--labels", "self-hosted", "--unattended", "--replace"],
    { cwd: runnerDir, stdio: "inherit" },
  );

  // Java is needed by some actions; set JAVA_HOME on macOS if present.
  const env = { ...process.env };
  if (runnerOs === "osx" && !env.JAVA_HOME) {
    const javaHome = tryOut("/usr/libexec/java_home", []);
    if (javaHome) env.JAVA_HOME = javaHome;
  }
  // Launch detached (the bash `nohup ./run.sh &`), so the runner survives this process exiting.
  const child = spawn(join(runnerDir, "run.sh"), [], { cwd: runnerDir, detached: true, stdio: "ignore", env });
  child.unref();
  // Record the pid so the runner can be stopped later without a pkill-by-path (matches the old
  // inline bash's `echo $! > .pid`). Best-effort: a missing pid just means stop-by-path still works.
  if (child.pid) {
    try {
      writeFileSync(join(runnerDir, ".pid"), `${child.pid}\n`);
    } catch {
      /* best-effort */
    }
  }

  process.stdout.write("consort-register-runner: waiting for the runner to come online...\n");
  for (let i = 0; i < 12; i++) {
    execFileSync("sleep", ["3"]);
    if (runnerOnline(ownerRepo, runnerName)) {
      process.stdout.write(`consort-register-runner: runner '${runnerName}' online.\n`);
      return 0;
    }
  }
  process.stderr.write(
    `consort-register-runner: runner not yet online – check: gh api repos/${ownerRepo}/actions/runners\n`,
  );
  return 1;
}

if (isCliEntry(import.meta.url)) {
  runRegisterRunner(process.argv.slice(2)).then((code) => process.exit(code));
}
