// The `done` wrap-up in a parallel LANE. The Action Tracker sprint-2 replay: F6 merged + schema confirmed,
// then its lane's `done` ran `git checkout -f staging` — but `staging` is checked out by the MAIN worktree,
// so git refused ("already used by worktree", exit 128) and a fully shipped lane was reported FAILED.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandsForAction, isLinkedWorktree, type DriveEffectsConfig } from "../../consort/orchestrator/drive/orchestrator-effects";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

function dir(kind: "lane" | "main"): string {
  const d = mkdtempSync(join(tmpdir(), `done-${kind}-`));
  made.push(d);
  if (kind === "lane") writeFileSync(join(d, ".git"), "gitdir: /repo/.git/worktrees/feature-lane-f6\n"); // linked worktree
  else mkdirSync(join(d, ".git")); // the main worktree
  return d;
}
const cfg = (projectDir: string): DriveEffectsConfig => ({
  projectDir, consortDir: join(projectDir, ".consort"), featureId: "F6-owner-filter", runner: { async run() {} },
  modelForRole: () => "sonnet", approver: "human-proxy", deployTarget: "local", uiTrack: false,
  parentBranch: "staging", featureBranch: "feature-f6-owner-filter",
} as DriveEffectsConfig);

describe("done wrap-up: lane-aware parent landing", () => {
  it("detects a linked worktree by its .git FILE", () => {
    expect(isLinkedWorktree(dir("lane"))).toBe(true);
    expect(isLinkedWorktree(dir("main"))).toBe(false);
  });

  it("in a LANE it detaches to origin/<parent> and never checks out the main worktree's branch", () => {
    const cmds = commandsForAction({ kind: "done" } as never, cfg(dir("lane")));
    const flat = JSON.stringify(cmds);
    expect(flat).toContain("git checkout -f --detach 'origin/staging'");
    expect(cmds.some((c) => c.kind === "cli" && c.bin === "git" && c.args.join(" ") === "checkout -f staging")).toBe(false);
  });

  it("in the MAIN worktree it keeps the named parent checkout + fast-forward", () => {
    const cmds = commandsForAction({ kind: "done" } as never, cfg(dir("main")));
    expect(cmds.some((c) => c.kind === "cli" && c.bin === "git" && c.args.join(" ") === "checkout -f staging")).toBe(true);
    expect(JSON.stringify(cmds)).toContain("git merge --ff-only 'origin/staging'");
  });
});
