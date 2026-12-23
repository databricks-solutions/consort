// spec-defect-reopen: the build lane's bounded go-back to the design lane when the Navigator assesses a
// GREEN failure as a SPEC-DEFECT (the failing test or its NFR is wrong, not the code). The Driver
// cannot fix a wrong test and the test-list is frozen in-build, so the story returns to the design
// role the Navigator named and rebuilds on a fresh experiment:
//
//   1. commit the experiment's pending code onto the experiment branch (so the switch is clean),
//   2. check out the feature branch (the reopen lands its design artifacts there),
//   3. tear down the experiment's paired branch (Lakebase + git),
//   4. reopenStoryFromRole (reverts that role's output + downstream, carries the Navigator's on-disk
//      remedy as the re-author brief, resets the pipeline entry to designing),
//   5. count the reopen, so the drive bounds the loop (SPEC_DEFECT_REOPEN_CAP) and then raises.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutPaired } from "@databricks-solutions/lakebase-scm-utils/lakebase";
import { storyResolved } from "../config/consort-paths.js";
import { commitExperimentCode } from "../pipeline/cycle-record.js";
import { discardExperimentBranch } from "./experiment-lifecycle.js";
import { realExperimentOps } from "./experiment-merge.js";
import type { ExperimentBranchOps } from "./experiment-lifecycle.js";
import { reopenStoryFromRole, DESIGN_LANE_ORDER, type DesignLaneRole, type ReopenResult } from "../gates/reopen-story.js";

/** Automatic spec-defect reopens per story before the drive raises to the HIL instead. */
export const SPEC_DEFECT_REOPEN_CAP = 2;

const COUNTER_FILE = "spec-defect-reopens.json";

/** How many automatic spec-defect reopens this story has had (0 when none). */
export function specDefectReopenCount(consortDir: string, feature: string, story: string): number {
  const p = join(storyResolved(consortDir, feature, story), COUNTER_FILE);
  if (!existsSync(p)) return 0;
  try {
    const n = (JSON.parse(readFileSync(p, "utf8")) as { count?: unknown }).count;
    return typeof n === "number" && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** The Navigator's `fromRole` as a design-lane role (the test-list owner when absent or unknown). */
export function specDefectDesignRole(fromRole: string | undefined): DesignLaneRole {
  return (DESIGN_LANE_ORDER as string[]).includes(fromRole ?? "") ? (fromRole as DesignLaneRole) : "test-strategist";
}

export interface SpecDefectReopenArgs {
  consortDir: string;
  projectDir: string;
  featureId: string;
  storyId: string;
  experimentSlug: string;
  instance: string;
  featureBranch: string;
  fromRole: string | undefined;
  reason?: string;
}

export interface SpecDefectReopenDeps {
  ops?: ExperimentBranchOps;
  commitCode?: (projectDir: string, message: string) => Promise<unknown>;
  /** Return to the feature branch AND re-pair .env with its Lakebase branch (default: git checkout +
   *  the substrate's checkoutPaired, the post-checkout hook's .env sync). */
  checkout?: (projectDir: string, branch: string) => void | Promise<void>;
  now?: () => Date;
}

export async function reopenStoryForSpecDefect(args: SpecDefectReopenArgs, deps: SpecDefectReopenDeps = {}): Promise<ReopenResult & { role: DesignLaneRole; count: number }> {
  const role = specDefectDesignRole(args.fromRole);
  await (deps.commitCode ?? commitExperimentCode)(args.projectDir, `spec-defect: commit pending experiment work for ${args.storyId} before the design reopen`);
  // Back on the feature branch, .env must point at the FEATURE's Lakebase branch before the experiment
  // branch is discarded: a bare `git checkout` left .env on the deleted experiment branch, and the next
  // build's pre-build migrate died "branch id not found" (Action Tracker F5/S4, a parallel lane).
  await (deps.checkout ?? checkoutFeatureBranchPaired)(args.projectDir, args.featureBranch);
  await discardExperimentBranch(
    {
      consortDir: args.consortDir,
      projectDir: args.projectDir,
      featureId: args.featureId,
      storyId: args.storyId,
      experimentSlug: args.experimentSlug,
      instance: args.instance,
    },
    deps.ops ?? realExperimentOps,
  );
  const result = reopenStoryFromRole(args.consortDir, args.featureId, args.storyId, role, { now: deps.now, reason: args.reason });
  const count = specDefectReopenCount(args.consortDir, args.featureId, args.storyId) + 1;
  writeFileSync(join(storyResolved(args.consortDir, args.featureId, args.storyId), COUNTER_FILE), JSON.stringify({ count }, null, 2) + "\n");
  return { ...result, role, count };
}

/** git checkout the feature branch, then re-pair .env with its Lakebase branch (checkoutPaired). */
async function checkoutFeatureBranchPaired(projectDir: string, branch: string): Promise<void> {
  execFileSync("git", ["-C", projectDir, "checkout", branch], { stdio: "ignore" });
  const r = await checkoutPaired({ cwd: projectDir, branch });
  if (r.warnings.length > 0) process.stderr.write(`spec-defect reopen: .env re-pair warnings: ${r.warnings.join("; ")}\n`);
}
