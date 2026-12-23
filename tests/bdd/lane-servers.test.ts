// Lane deploys serve the app from the lane worktree and leave it up; removing the worktree never stopped
// them, so each lane leaked its uvicorn processes (Action Tracker sprint 2: ~100 orphans across 20 removed
// lane dirs, each holding a port + a connection to an often-deleted Lakebase branch).

import { describe, it, expect } from "vitest";
import { isLaneDir, orphanLaneProcesses, parseLsofCwds, processesUnder, reapOrphanLaneServers, stopLaneServers } from "../../consort/experiment/lane-servers";

const LANE = "/Users/u/.consort/lanes/action-tracker-68d45366/feature-lane-f5-priority-mtIU91";
const PROCS = [
  { pid: 101, cwd: LANE },
  { pid: 102, cwd: `${LANE}/client` },
  { pid: 201, cwd: "/Users/u/.consort/lanes/action-tracker-68d45366/feature-lane-f6-owner-filter-B6ktmn" },
  { pid: 301, cwd: "/Users/u/code/action-tracker" },
  { pid: 401, cwd: "/private/var/folders/pc/T/consort-lane-65a5af3c-f4-outbound-pick" },
];

describe("parseLsofCwds", () => {
  it("pairs each p<pid> record with its n<path>", () => {
    expect(parseLsofCwds("p101\nfcwd\nn/a/b\np102\nfcwd\nn/c\n")).toEqual([{ pid: 101, cwd: "/a/b" }, { pid: 102, cwd: "/c" }]);
  });
});

describe("stopLaneServers", () => {
  it("stops the recorded deploy, then every process running from inside the worktree (nothing else)", () => {
    const killed: number[] = [];
    const stopped: string[] = [];
    const pids = stopLaneServers(LANE, { listCwds: () => PROCS, kill: (p) => void killed.push(p), stopRecorded: (w) => void stopped.push(w) });
    expect(stopped).toEqual([LANE]);
    expect(pids).toEqual([101, 102]);
    expect(killed).toEqual([101, 102]);
  });
});

describe("orphan lane servers", () => {
  it("isLaneDir names lane worktree dirs only", () => {
    expect(isLaneDir(LANE)).toBe(true);
    expect(isLaneDir("/private/var/folders/pc/T/consort-lane-65a5af3c-f4-outbound-pick")).toBe(true);
    expect(isLaneDir("/Users/u/code/action-tracker")).toBe(false);
  });

  it("reaps a process only when its lane dir is GONE; a live lane and a project are never touched", () => {
    const exists = (p: string) => p === LANE || p === `${LANE}/client` || p === "/Users/u/code/action-tracker";
    const killed: number[] = [];
    const reaped = reapOrphanLaneServers({ listCwds: () => PROCS, exists, kill: (p) => void killed.push(p) });
    expect(reaped.map((r) => r.pid)).toEqual([201, 401]);
    expect(killed).toEqual([201, 401]);
    expect(orphanLaneProcesses(PROCS, () => true)).toEqual([]);
    expect(processesUnder("/Users/u/code/action-tracker", PROCS)).toEqual([301]);
  });
});
