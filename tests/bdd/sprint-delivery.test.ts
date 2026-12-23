// A sprint re-run must never re-drive a feature that already shipped. Action Tracker sprint 2: F6 merged
// (PR #5), its lane worktree was reclaimed, and the next `--sprint --parallel` re-claimed F6 off staging
// (a fresh paired branch) and started rebuilding S2 from the PR-time ledger snapshot. The coordinator now
// records each delivery when a lane reaches `done` and skips recorded features on every later run.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deliveredRecordPath,
  partitionDelivered,
  readDeliveredFeatures,
  recordFeatureDelivered,
} from "../../consort/experiment/sprint-delivery";
import { runParallelFeatures } from "../../consort/experiment/parallel-features";
import type { LaneManifest } from "../../consort/experiment/lane-manifest";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sprint-delivery-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("sprint delivery record", () => {
  it("records a delivery once (idempotent) and reads it back", () => {
    expect(readDeliveredFeatures(dir, "sprint-2")).toEqual([]);
    recordFeatureDelivered(dir, "sprint-2", "F6-owner-filter", { at: "2026-12-17T00:00:00.000Z" });
    recordFeatureDelivered(dir, "sprint-2", "F6-owner-filter", { at: "2026-12-18T00:00:00.000Z" });
    expect(readDeliveredFeatures(dir, "sprint-2")).toEqual(["F6-owner-filter"]);
    const f = JSON.parse(readFileSync(deliveredRecordPath(dir, "sprint-2"), "utf8"));
    expect(f.features).toEqual([{ id: "F6-owner-filter", delivered_at: "2026-12-17T00:00:00.000Z", source: "lane-done" }]);
  });

  it("partitions a backlog into still-to-drive and already-delivered", () => {
    expect(partitionDelivered(["F5", "F6", "F7"], ["F6"])).toEqual({ toDrive: ["F5", "F7"], skipped: ["F6"] });
  });
});

describe("runParallelFeatures (sprint): delivered features are never re-driven", () => {
  it("skips a delivered feature (shown done), drives the rest, and records each new delivery", async () => {
    const driven: string[] = [];
    const recorded: string[] = [];
    let last: LaneManifest | undefined;
    const code = await runParallelFeatures({
      projectDir: dir,
      phase: "sprint",
      featureIds: ["F5", "F6", "F7"],
      cap: 3,
      delivered: ["F6"],
      onDelivered: (id) => recorded.push(id),
      driveInLane: async (spec) => {
        driven.push(spec.featureId);
      },
      write: () => {},
      writeManifest: (m) => {
        last = JSON.parse(JSON.stringify(m));
      },
    });
    expect(code).toBe(0);
    expect(driven.sort()).toEqual(["F5", "F7"]);
    expect(recorded.sort()).toEqual(["F5", "F7"]);
    expect(last?.lanes.map((l) => [l.featureId, l.status])).toEqual([
      ["F5", "ok"],
      ["F6", "ok"],
      ["F7", "ok"],
    ]);
  });

  it("a failed lane is NOT recorded as delivered", async () => {
    const recorded: string[] = [];
    await runParallelFeatures({
      projectDir: dir,
      phase: "sprint",
      featureIds: ["F5", "F7"],
      cap: 2,
      onDelivered: (id) => recorded.push(id),
      driveInLane: async (spec) => {
        if (spec.featureId === "F5") throw new Error("boom");
      },
      write: () => {},
      writeManifest: () => {},
    });
    expect(recorded).toEqual(["F7"]);
  });
});

describe("runParallelFeatures (sprint): a raise-to-HIL lane is `waiting`, not `fail`", () => {
  it("a lane that raised to the human reads waiting (awaiting you); a real error reads fail; neither is delivered", async () => {
    const { LaneRaisedToHilError } = await import("../../consort/experiment/parallel-features");
    const recorded: string[] = [];
    let last: LaneManifest | undefined;
    await runParallelFeatures({
      projectDir: dir,
      phase: "sprint",
      featureIds: ["F5", "F7"],
      cap: 2,
      onDelivered: (id) => recorded.push(id),
      driveInLane: async (spec) => {
        if (spec.featureId === "F5") throw new LaneRaisedToHilError("feature F5: RAISED TO HIL – deploy-verify");
        throw new Error("feature F7: drive exited 2");
      },
      write: () => {},
      writeManifest: (m) => {
        last = JSON.parse(JSON.stringify(m));
      },
    });
    expect(last?.lanes.map((l) => [l.featureId, l.status])).toEqual([
      ["F5", "waiting"],
      ["F7", "fail"],
    ]);
    expect(recorded).toEqual([]);
  });
});
