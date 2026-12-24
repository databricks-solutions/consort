import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sprintClaimsInMainCheckout } from "../../consort/orchestrator/drive/drive-decisions.js";
import { withFeatureLane } from "../../consort/experiment/feature-lane.js";

// An interactive serial sprint drives each feature in a persistent lane, and the lane claims the feature
// inside its own worktree. The sprint loop used to ALSO claim in the main checkout first, which checked the
// feature branch out there, so the lane's `git worktree add <path> <branch>` was refused on every run
// (Action Tracker sprint 1: "Command failed: git worktree add … feature-f1-meetings", RAISED TO HITL).

describe("sprintClaimsInMainCheckout: who claims a sprint feature", () => {
  it("headless: the sprint loop claims in the main checkout (it drives there)", () => {
    expect(sprintClaimsInMainCheckout(false)).toBe(true);
  });

  it("interactive: the persistent lane claims in its own worktree, not the main checkout", () => {
    expect(sprintClaimsInMainCheckout(true)).toBe(false);
  });
});

describe("a persistent lane against a real git repo", () => {
  let root: string;
  let main: string;
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
  const branch = "feature-f1-meetings";
  const lane = (persistentPath: string) =>
    withFeatureLane(
      {
        projectDir: main,
        featureId: "F1-meetings",
        featureBranch: branch,
        baseRef: git(main, "rev-parse", "HEAD"),
        persistentPath,
        // the lane's own claim: create the feature branch from the lane's detached HEAD
        claimFeature: ({ cwd }) => void git(cwd, "checkout", "-q", "-b", branch),
        isProjectTrusted: () => false,
        setLaneTrust: () => {},
        stopServers: () => {},
      },
      (ctx) => git(ctx.cwd, "branch", "--show-current"),
    );

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sprint-claim-"));
    main = join(root, "main");
    execFileSync("git", ["init", "-q", "-b", "staging", main]);
    git(main, "config", "user.email", "t@example.com");
    git(main, "config", "user.name", "t");
    writeFileSync(join(main, "README.md"), "x\n");
    git(main, "add", "README.md");
    git(main, "commit", "-q", "-m", "init");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is refused when the main checkout already holds the feature branch (the old main-checkout claim)", async () => {
    git(main, "checkout", "-q", "-b", branch);
    await expect(lane(join(root, "lane"))).rejects.toThrow(/git worktree add/);
  });

  it("provisions and claims in its own worktree when the main checkout stays on its tier", async () => {
    expect(await lane(join(root, "lane"))).toBe(branch);
    expect(git(main, "branch", "--show-current")).toBe("staging");
  });
});
