// consort-reset-feature: return one feature to "not started" for a re-drive, keeping all accepted work. It
// replaced ad-hoc teardown scripts (Action Tracker sprint 2), one of which deleted a DELIVERED feature's lane
// mirror, the only copy of its turn timeline, and swept Lakebase branches by "anything but the tiers".

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeFeatureReset, featureSubtree, planFeatureReset } from "../../consort/experiment/feature-reset";
import { resetLaneEntry } from "../../consort/experiment/lane-manifest";

let root: string;
let consort: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "feature-reset-"));
  consort = join(root, ".consort");
  mkdirSync(join(consort, "sprints", "sprint-2"), { recursive: true });
  writeFileSync(
    join(consort, "sprints", "sprint-2", "delivered.json"),
    JSON.stringify({ version: 1, sprint: "sprint-2", features: [{ id: "F6-owner-filter", delivered_at: "t", source: "lane-done" }] }),
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// The real F5 shape from the Lakebase branch list: feature -> experiment -> ephemeral verify child.
const BRANCHES = [
  { nameLeaf: "experiment-s3-high-needs-owner-exp1-vrfy-5515533-29577e", sourceBranchId: "experiment-s3-high-needs-owner-exp1" },
  { nameLeaf: "experiment-s3-high-needs-owner-exp1", sourceBranchId: "feature-f5-priority" },
  { nameLeaf: "feature-f5-priority", sourceBranchId: "staging" },
  { nameLeaf: "feature-f6-owner-filter", sourceBranchId: "staging" },
  { nameLeaf: "staging", sourceBranchId: "production" },
  { nameLeaf: "production" },
];

describe("featureSubtree", () => {
  it("is the feature branch and everything forked from it, children first; never a sibling or a tier", () => {
    expect(featureSubtree("feature-f5-priority", BRANCHES)).toEqual([
      "experiment-s3-high-needs-owner-exp1-vrfy-5515533-29577e",
      "experiment-s3-high-needs-owner-exp1",
      "feature-f5-priority",
    ]);
    expect(featureSubtree("feature-f9-none", BRANCHES)).toEqual([]);
  });
});

describe("planFeatureReset", () => {
  it("pairs a branch with git when a git branch exists, Lakebase-only otherwise", () => {
    const plan = planFeatureReset({
      projectDir: root,
      consortDir: consort,
      featureId: "F5-priority",
      branches: BRANCHES,
      gitBranches: ["staging", "feature-f5-priority", "experiment-s3-high-needs-owner-exp1"],
    });
    expect(plan.refused).toBeUndefined();
    expect(plan.lakebaseBranches).toHaveLength(3);
    expect(plan.pairedBranches).toEqual(["experiment-s3-high-needs-owner-exp1", "feature-f5-priority"]);
  });

  it("REFUSES a delivered feature (its merge and lane mirror are accepted work)", () => {
    const plan = planFeatureReset({ projectDir: root, consortDir: consort, featureId: "F6-owner-filter", branches: BRANCHES, gitBranches: [] });
    expect(plan.refused).toMatch(/delivered \(sprint sprint-2\)/);
  });

  it("REFUSES while a drive is running", () => {
    writeFileSync(join(consort, "drive.pid"), JSON.stringify({ pid: process.pid }));
    const plan = planFeatureReset({ projectDir: root, consortDir: consort, featureId: "F5-priority", branches: BRANCHES, gitBranches: [] });
    expect(plan.refused).toMatch(/drive is running/);
  });

  it("keeps the lane mirror in the plan only when it exists", () => {
    mkdirSync(join(consort, "lanes", "f5-priority"), { recursive: true });
    const plan = planFeatureReset({ projectDir: root, consortDir: consort, featureId: "F5-priority", branches: BRANCHES, gitBranches: [] });
    expect(plan.laneMirror).toBe(join(consort, "lanes", "f5-priority"));
  });
});

describe("executeFeatureReset", () => {
  it("removes the worktree first, then branches leaf-first, then the mirror; a refused plan does nothing", async () => {
    const calls: string[] = [];
    const d = deps(calls);
    const plan = {
      featureId: "F5-priority",
      worktree: "/lanes/f5",
      lakebaseBranches: ["exp-vrfy", "exp", "feature-f5-priority"],
      pairedBranches: ["exp", "feature-f5-priority"],
      gitOnlyBranches: [],
      laneMirror: "/m/f5",
    };
    const r = await executeFeatureReset(plan, d);
    expect(calls).toEqual(["worktree /lanes/f5", "lakebase exp-vrfy", "paired exp", "paired feature-f5-priority", "mirror /m/f5"]);
    expect(r.failed).toEqual([]);
    calls.length = 0;
    const refused = await executeFeatureReset({ ...plan, refused: "delivered" }, d);
    expect(calls).toEqual([]);
    expect(refused.failed[0]).toMatch(/refused/);
  });

  it("deletes a git-only branch with git alone (its Lakebase branch is gone), then returns the lane to pending", async () => {
    // Action Tracker: after lakebase-scm-abandon-feature removed F1's Lakebase branch, the reset sent its leftover
    // git branch through the paired delete and failed ("Branch not found in instance").
    const calls: string[] = [];
    const r = await executeFeatureReset(
      { featureId: "F1-meetings", lakebaseBranches: [], pairedBranches: [], gitOnlyBranches: ["feature-f1-meetings"], laneEntry: true },
      { ...deps(calls), deletePaired: async () => { throw new Error('Lakebase delete failed: Branch "feature-f1-meetings" not found'); } },
    );
    expect(calls).toEqual(["git feature-f1-meetings", "lane F1-meetings"]);
    expect(r.failed).toEqual([]);
  });
});

function deps(calls: string[]) {
  return {
    removeWorktree: (p: string) => void calls.push(`worktree ${p}`),
    deletePaired: async (b: string) => (calls.push(`paired ${b}`), []),
    deleteLakebase: async (b: string) => void calls.push(`lakebase ${b}`),
    deleteGit: (b: string) => void calls.push(`git ${b}`),
    removeMirror: (p: string) => void calls.push(`mirror ${p}`),
    resetLaneEntry: (f: string) => void calls.push(`lane ${f}`),
  };
}

describe("the lane manifest entry", () => {
  const manifest = (lanes: unknown[]) => {
    mkdirSync(join(consort, "parallel"), { recursive: true });
    writeFileSync(join(consort, "parallel", "lanes.json"), JSON.stringify({ startedAt: "t", phase: "sprint", cap: 1, lanes }));
  };
  const failed = { featureId: "F1-meetings", status: "fail", recordDir: "/r/f1", startedAt: "t", endedAt: "t", error: "Command failed: git worktree add" };
  const pending = { featureId: "F2-action-items", status: "pending", recordDir: "/r/f2" };

  it("is planned for reset only when the feature's lane ran", () => {
    manifest([failed, pending]);
    const plan = (featureId: string) => planFeatureReset({ projectDir: root, consortDir: consort, featureId, branches: [], gitBranches: [] });
    expect(plan("F1-meetings").laneEntry).toBe(true);
    expect(plan("F2-action-items").laneEntry).toBeUndefined();
  });

  it("returns to pending (status, times and error dropped), leaving the other lanes as they were", () => {
    manifest([failed, pending]);
    resetLaneEntry(root, "F1-meetings");
    const m = JSON.parse(readFileSync(join(consort, "parallel", "lanes.json"), "utf8"));
    expect(m.lanes).toEqual([{ featureId: "F1-meetings", status: "pending", recordDir: "/r/f1" }, pending]);
  });
});
