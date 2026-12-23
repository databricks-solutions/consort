// consort-reset-feature: return one feature to "not started" for a re-drive, keeping all accepted work. It
// replaced ad-hoc teardown scripts (Action Tracker sprint 2), one of which deleted a DELIVERED feature's lane
// mirror, the only copy of its turn timeline, and swept Lakebase branches by "anything but the tiers".

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeFeatureReset, featureSubtree, planFeatureReset } from "../../consort/experiment/feature-reset";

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
    const deps = {
      removeWorktree: (p: string) => void calls.push(`worktree ${p}`),
      deletePaired: async (b: string) => (calls.push(`paired ${b}`), []),
      deleteLakebase: async (b: string) => void calls.push(`lakebase ${b}`),
      removeMirror: (p: string) => void calls.push(`mirror ${p}`),
    };
    const plan = {
      featureId: "F5-priority",
      worktree: "/lanes/f5",
      lakebaseBranches: ["exp-vrfy", "exp", "feature-f5-priority"],
      pairedBranches: ["exp", "feature-f5-priority"],
      gitOnlyBranches: [],
      laneMirror: "/m/f5",
    };
    const r = await executeFeatureReset(plan, deps);
    expect(calls).toEqual(["worktree /lanes/f5", "lakebase exp-vrfy", "paired exp", "paired feature-f5-priority", "mirror /m/f5"]);
    expect(r.failed).toEqual([]);
    calls.length = 0;
    const refused = await executeFeatureReset({ ...plan, refused: "delivered" }, deps);
    expect(calls).toEqual([]);
    expect(refused.failed[0]).toMatch(/refused/);
  });
});
