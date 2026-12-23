// lane-servers: stop the app servers a lane's deploys left running, before (and after) its worktree goes.
//
// Every story and feature deploy in a lane serves the app from the lane's worktree and leaves it up for
// review. Removing the worktree (the lane reclaim, consort-reset-feature) never stopped them, so each lane
// leaked its uvicorn processes, each holding a port and a connection to a (often already deleted) Lakebase
// branch: Action Tracker sprint 2 ended with ~100 orphan servers across 20 removed lane dirs.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { stopLocal } from "../deploy/deploy.js";

/** A process and its working directory. */
export interface ProcCwd {
  pid: number;
  cwd: string;
}

/** Every process's working directory, from one `lsof -d cwd -Fpn` pass (p<pid> / n<path> records). */
export function listProcessCwds(): ProcCwd[] {
  let out = "";
  try {
    out = execFileSync("lsof", ["-d", "cwd", "-Fpn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    // lsof exits 1 when some processes cannot be inspected; its stdout is still the readable set.
    out = (e as { stdout?: string }).stdout ?? "";
  }
  return parseLsofCwds(out);
}

/** Parse `lsof -Fpn` output into (pid, cwd) pairs. Exported for tests. */
export function parseLsofCwds(out: string): ProcCwd[] {
  const procs: ProcCwd[] = [];
  let pid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined && Number.isFinite(pid)) procs.push({ pid, cwd: line.slice(1) });
  }
  return procs;
}

/** Processes whose working directory is `dir` or inside it (never this process). */
export function processesUnder(dir: string, procs: ProcCwd[]): number[] {
  const root = resolve(dir);
  return procs.filter((p) => p.pid !== process.pid && (p.cwd === root || p.cwd.startsWith(root + sep))).map((p) => p.pid);
}

/** Lane worktree dirs: `feature-lane-<feature>-<rand>` (feature lanes), `ac-lane-...` (per-AC build lanes),
 *  or `consort-lane-...`. */
export function isLaneDir(path: string): boolean {
  return /^(?:feature-lane-|ac-lane-|consort-lane-)/.test(basename(path));
}

/** Processes still running from a lane worktree that no longer exists (orphans of a removed lane). The
 *  process may report a nested cwd (e.g. `<lane>/client`), so any path segment naming a lane counts. */
export function orphanLaneProcesses(procs: ProcCwd[], exists: (p: string) => boolean = existsSync): ProcCwd[] {
  return procs.filter((p) => {
    if (p.pid === process.pid || exists(p.cwd)) return false;
    return p.cwd.split(sep).some((seg) => isLaneDir(seg));
  });
}

export interface StopDeps {
  listCwds?: () => ProcCwd[];
  kill?: (pid: number) => void;
  stopRecorded?: (worktree: string) => void;
}

const defaultKill = (pid: number): void => {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* already gone */
  }
};

/** Stop a lane's served app: its recorded deploy (the pidfile's process group, `consort-deploy --stop`'s
 *  path), then any process still running from inside the worktree. Returns the pids signalled. Best-effort. */
export function stopLaneServers(worktree: string, deps: StopDeps = {}): number[] {
  try {
    (deps.stopRecorded ?? ((w) => void stopLocal(w, "local")))(worktree);
  } catch {
    /* no recorded deploy: the sweep below still catches strays */
  }
  const pids = processesUnder(worktree, (deps.listCwds ?? listProcessCwds)());
  for (const pid of pids) (deps.kill ?? defaultKill)(pid);
  return pids;
}

/** Stop every orphan lane process (its lane worktree is gone). Returns what it signalled. */
export function reapOrphanLaneServers(deps: StopDeps & { exists?: (p: string) => boolean } = {}): ProcCwd[] {
  const orphans = orphanLaneProcesses((deps.listCwds ?? listProcessCwds)(), deps.exists);
  for (const p of orphans) (deps.kill ?? defaultKill)(p.pid);
  return orphans;
}
