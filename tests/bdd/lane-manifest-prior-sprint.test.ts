// A sprint entering its run must not leave the board on the PREVIOUS sprint's lanes: Action Tracker sprint 2
// planned under sprint 1's F1-F4 manifest, so the dashboard showed four finished features and no new activity.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPriorSprintLaneManifest, laneManifestPath, writeLaneManifest } from "../../consort/experiment/lane-manifest";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lane-prior-"));
  writeLaneManifest(dir, {
    startedAt: "t",
    phase: "sprint",
    cap: 1,
    lanes: ["F1-meetings", "F2-action-items"].map((featureId) => ({ featureId, status: "ok" as const, recordDir: "r" })),
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("clearPriorSprintLaneManifest", () => {
  it("clears a manifest whose lanes are none of this sprint's features (a new sprint's planning)", () => {
    expect(clearPriorSprintLaneManifest(dir, [])).toBe(true);
    expect(existsSync(laneManifestPath(dir))).toBe(false);
  });

  it("keeps the manifest of the sprint being resumed", () => {
    expect(clearPriorSprintLaneManifest(dir, ["F2-action-items", "F9"])).toBe(false);
    expect(existsSync(laneManifestPath(dir))).toBe(true);
  });

  it("no manifest is a no-op", () => {
    rmSync(laneManifestPath(dir));
    expect(clearPriorSprintLaneManifest(dir, [])).toBe(false);
  });
});
