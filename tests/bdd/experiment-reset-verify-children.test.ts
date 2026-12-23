// A `--reset-stale-branch` re-cut must actually fork CLEAN. Action Tracker F7: a stopped drive left an
// ephemeral verify child (`experiment-s2-…-exp1-vrfy-<nonce>`) on the stale experiment branch; Lakebase
// refuses to delete a branch that has children, the best-effort drop swallowed that, and the "fresh" fork
// would have reused the stale branch with its old schema. The re-cut now drops the `-vrfy-` children first.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "os";
import { join } from "path";

const createPairedBranch = vi.fn();
const deletePairedBranch = vi.fn();

vi.mock("@databricks-solutions/lakebase-scm-utils/lakebase", () => ({
  createPairedBranch: (...args: unknown[]) => createPairedBranch(...args),
  deletePairedBranch: (...args: unknown[]) => deletePairedBranch(...args),
  deleteBranch: vi.fn(),
  listBranches: vi.fn(),
}));

import { cutExperiment } from "../../consort/experiment/experiment";
import { dropEphemeralVerifyChildren } from "../../consort/smells/ephemeral-verify";

let tdd: string;
let proj: string;
beforeEach(() => {
  tdd = mkdtempSync(join(tmpdir(), "tdd-vrfy-"));
  proj = mkdtempSync(join(tmpdir(), "proj-vrfy-"));
  createPairedBranch.mockReset();
  deletePairedBranch.mockReset();
});
afterEach(() => {
  rmSync(tdd, { recursive: true, force: true });
  rmSync(proj, { recursive: true, force: true });
});

describe("dropEphemeralVerifyChildren", () => {
  it("drops only the -vrfy- children of THAT branch (matched by parent; a truncated name still matches)", async () => {
    const removed: string[] = [];
    const dropped = await dropEphemeralVerifyChildren("inst", "experiment-s4-imported-default-priority-exp1", {
      list: async () => [
        { nameLeaf: "experiment-s4-imported-default-priority-exp-vrfy-3309634-7d70d0", sourceBranchId: "experiment-s4-imported-default-priority-exp1" },
        { nameLeaf: "experiment-s2-overdue-empty-state-exp1-vrfy-2615184-4170ef", sourceBranchId: "experiment-s2-overdue-empty-state-exp1" },
        { nameLeaf: "experiment-s4-imported-default-priority-exp1", sourceBranchId: "feature-f5-priority" },
        { nameLeaf: "some-other-child", sourceBranchId: "experiment-s4-imported-default-priority-exp1" },
      ],
      remove: async (_i, b) => {
        removed.push(b);
      },
    });
    expect(dropped).toEqual(["experiment-s4-imported-default-priority-exp-vrfy-3309634-7d70d0"]);
    expect(removed).toEqual(dropped);
  });
});

describe("cutExperiment --reset-stale-branch drops leftover verify children BEFORE the stale branch", () => {
  it("children first, then the stale branch, then the fresh fork", async () => {
    execFileSync("git", ["init", "-q", "-b", "feature-x"], { cwd: proj });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: proj });
    const order: string[] = [];
    deletePairedBranch.mockImplementation(async () => {
      order.push("drop-stale");
    });
    createPairedBranch.mockImplementation(async () => {
      order.push("fork");
      return { branch: { name: "projects/inst/branches/exp1", state: "READY" }, gitBranch: "exp1", gitBranchCreated: true, envSynced: true, warnings: [] };
    });
    await cutExperiment(
      {
        instance: "inst",
        consortDir: tdd,
        projectDir: proj,
        featureId: "F1",
        storyId: "S1",
        experimentSlug: "exp1",
        branch: "exp1",
        parentBranch: "feature-x",
        resetStaleBranch: true,
      },
      {
        dropVerifyChildren: async (_i, parent) => {
          order.push(`drop-children:${parent}`);
          return [];
        },
      },
    );
    expect(order).toEqual(["drop-children:exp1", "drop-stale", "fork"]);
  });
});
