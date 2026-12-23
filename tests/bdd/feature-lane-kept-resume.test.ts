// A re-run must RESUME a kept lane. The Action Tracker sprint-2 replay: F6/F7 lanes ended non-clean and
// were kept; the re-run mkdtemp'd NEW worktrees and `git worktree add feature-f6-…` failed because the
// kept worktree still had that branch checked out (F5's kept tree was on its experiment branch, so F5
// silently restarted from scratch in a second tree).
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { findKeptLaneWorktree, withFeatureLane } from "../../consort/experiment/feature-lane";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

function repo(): string {
  const r = mkdtempSync(join(tmpdir(), "kept-lane-repo-"));
  made.push(r);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: r, stdio: "ignore" });
  g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  g("commit", "--allow-empty", "-q", "-m", "init"); g("branch", "feature-f6-owner-filter");
  return r;
}

describe("kept-lane resume", () => {
  it("findKeptLaneWorktree finds a registered lane worktree for the feature by its lane prefix", () => {
    const r = repo();
    const lane = join(realpathSync(tmpdir()), `feature-lane-f6-owner-filter-${Date.now()}`);
    made.push(lane);
    execFileSync("git", ["worktree", "add", "-q", lane, "feature-f6-owner-filter"], { cwd: r, stdio: "ignore" });
    expect(realpathSync(findKeptLaneWorktree(r, "F6-owner-filter")!)).toBe(realpathSync(lane));
    expect(findKeptLaneWorktree(r, "F7-overdue-view")).toBeUndefined();
  });

  it("withFeatureLane REUSES the kept lane (no new worktree add, no re-claim)", async () => {
    const kept = mkdtempSync(join(tmpdir(), "feature-lane-f6-owner-filter-"));
    made.push(kept);
    mkdirSync(join(kept, ".lakebase"), { recursive: true });
    let added = 0, claimed = 0, ranIn = "";
    await withFeatureLane(
      {
        projectDir: "/proj", featureId: "F6-owner-filter", featureBranch: "feature-f6-owner-filter",
        findKeptLane: () => kept,
        addWorktree: () => { added++; },
        claimFeature: async () => { claimed++; },
        removeWorktree: () => {}, isProjectTrusted: () => false, setLaneTrust: () => {},
      } as never,
      async (ctx) => { ranIn = ctx.cwd; },
    );
    expect(ranIn).toBe(kept);
    expect(added).toBe(0);
    expect(claimed).toBe(0);
  });
});
