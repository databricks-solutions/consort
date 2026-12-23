// BDD coverage for consort-drive --stop (issue #204.3): halting a drive must kill
// the REAL orchestrator + its whole process tree (executor children included),
// never a launcher pid. The drive records its own pid in .consort/drive.pid;
// --stop reads it, tree-kills it, and cleans up; a stale/absent pid file is a
// clean no-op, not an error.

import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { drivePidPath, stopDrive, writeDrivePid, readDrivePid, assertSingleDrive, refreshNextJsonAfterStop } from "../../bin/consort/drive.cli.js";

const tmpDirs: string[] = [];
function mkConsort(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drive-stop-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function plantPid(consortDir: string, pid: number): void {
  fs.mkdirSync(consortDir, { recursive: true });
  fs.writeFileSync(drivePidPath(consortDir), JSON.stringify({ pid }) + "\n");
}

describe("writeDrivePid", () => {
  it("records THIS process's own pid", () => {
    const consortDir = mkConsort();
    writeDrivePid(consortDir);
    const rec = JSON.parse(fs.readFileSync(drivePidPath(consortDir), "utf8")) as { pid: number };
    expect(rec.pid).toBe(process.pid);
  });
});

describe("stopDrive", () => {
  it("kills the recorded live pid (whole tree) + removes the pid file, exit 0", async () => {
    const consortDir = mkConsort();
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    expect(sleeper.pid).toBeDefined();
    plantPid(consortDir, sleeper.pid!);
    await new Promise((r) => setTimeout(r, 100));

    const rc = await stopDrive(consortDir);

    expect(rc).toBe(0);
    // tree-kill delivers the signal; death is async – poll for the exit.
    const deadline = Date.now() + 3000;
    while (alive(sleeper.pid!) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alive(sleeper.pid!)).toBe(false);
    expect(fs.existsSync(drivePidPath(consortDir))).toBe(false);
  });

  it("a STALE pid file (dead pid) is a clean no-op: file removed, exit 0", async () => {
    const consortDir = mkConsort();
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const deadPid = sleeper.pid!;
    sleeper.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 100));
    plantPid(consortDir, deadPid);

    const rc = await stopDrive(consortDir);

    expect(rc).toBe(0);
    expect(fs.existsSync(drivePidPath(consortDir))).toBe(false);
  });

  it("no pid file at all -> exit 1 (nothing to stop)", async () => {
    expect(await stopDrive(mkConsort())).toBe(1);
  });
});

describe("readDrivePid", () => {
  it("returns null when absent, the pid when present, null when unparseable", () => {
    const consortDir = mkConsort();
    expect(readDrivePid(consortDir)).toBeNull();
    plantPid(consortDir, 4242);
    expect(readDrivePid(consortDir)).toBe(4242);
    fs.writeFileSync(drivePidPath(consortDir), "not json");
    expect(readDrivePid(consortDir)).toBeNull();
  });
});

describe("assertSingleDrive (single-drive mutex)", () => {
  it("allows start when there is NO drive.pid (absent)", () => {
    expect(assertSingleDrive(mkConsort())).toBe(true);
  });

  it("allows start when drive.pid is a DEAD pid (crash leftover -> take over)", async () => {
    const consortDir = mkConsort();
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const deadPid = sleeper.pid!;
    sleeper.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 100));
    plantPid(consortDir, deadPid);
    expect(assertSingleDrive(consortDir)).toBe(true);
  });

  it("allows start when drive.pid is THIS process's own pid (the real orchestrator never refuses itself)", () => {
    const consortDir = mkConsort();
    plantPid(consortDir, process.pid);
    expect(assertSingleDrive(consortDir)).toBe(true);
  });

  it("REFUSES start when another drive's recorded pid is still ALIVE", async () => {
    const consortDir = mkConsort();
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    expect(sleeper.pid).toBeDefined();
    plantPid(consortDir, sleeper.pid!);
    await new Promise((r) => setTimeout(r, 100));
    try {
      expect(assertSingleDrive(consortDir)).toBe(false);
    } finally {
      sleeper.kill("SIGKILL");
    }
  });
});

describe("refreshNextJsonAfterStop (a killed drive never writes its own stop snapshot)", () => {
  // Action Tracker sprint 2: --stop killed the drive while F5-priority was in flight, and next.json still
  // named F4-edit (the last stop), so the dashboard's orchestrator box fell back to F4.
  function project(state: string): { root: string; consortDir: string } {
    const root = mkConsort();
    const consortDir = path.join(root, ".consort");
    fs.mkdirSync(path.join(root, ".lakebase"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".lakebase", "workflow-state.json"),
      JSON.stringify({
        version: 1,
        state,
        tier_topology: 2,
        project_id: "action-tracker",
        feature_id: "F5-priority",
        branch: "feature-f5-priority",
        parent_branch: "staging",
        lakebase_branch_uid: "br-x",
        claimed_at: "2026-12-22T06:17:40.173Z",
      }),
    );
    fs.mkdirSync(path.join(consortDir, "features", "F5-priority"), { recursive: true });
    fs.writeFileSync(path.join(consortDir, "next.json"), JSON.stringify({ feature: "F4-edit" }));
    return { root, consortDir };
  }

  it("re-emits next.json for the feature the SCM claim has in flight", () => {
    const { root, consortDir } = project("feature-claimed");
    refreshNextJsonAfterStop(consortDir, root);
    const next = JSON.parse(fs.readFileSync(path.join(consortDir, "next.json"), "utf8")) as { feature?: string };
    expect(next.feature).toBe("F5-priority");
  });

  it("leaves next.json alone when the claimed feature already merged (no feature in flight)", () => {
    const { root, consortDir } = project("merged");
    refreshNextJsonAfterStop(consortDir, root);
    const next = JSON.parse(fs.readFileSync(path.join(consortDir, "next.json"), "utf8")) as { feature?: string };
    expect(next.feature).toBe("F4-edit");
  });
});
