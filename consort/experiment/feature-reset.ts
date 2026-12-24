// feature-reset: return ONE feature to "not started" so a parallel sprint re-drives it from design, while
// keeping everything already accepted. The kit's one door for this (it replaced ad-hoc teardown scripts,
// one of which deleted a DELIVERED feature's lane mirror, the only copy of its turn timeline).
//
// It removes exactly this feature's own run state, found from the kit's records, never by name patterns:
//   - the feature's kept lane worktree (findKeptLaneWorktree);
//   - its Lakebase subtree, leaf-first: the feature branch (featureBranchName) and every branch forked from
//     it (experiment branches, their ephemeral verify children), by the parent links Lakebase reports;
//     a node with a git branch is deleted paired (Lakebase + local + remote git), the rest Lakebase-only;
//   - its lane mirror (laneRecordDir);
//   - its lane manifest entry, returned to `pending` (the dashboard reads the last run's outcome from it).
// It refuses a DELIVERED feature (merged, recorded in a sprint's delivered.json) and refuses while a drive
// is running. It never touches the parent tier, other features, or the delivery record.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { featureBranchName, sanitizeFeatureSlug } from "@databricks-solutions/lakebase-scm-utils/lakebase";
import { findKeptLaneWorktree } from "./feature-lane.js";
import { laneRecordDir, startedLaneEntry } from "./lane-manifest.js";
import { readDeliveredFeatures } from "./sprint-delivery.js";
import { ARTIFACT_ROOT, findFeatureDir } from "../config/consort-paths.js";

/** The parts of a Lakebase branch the reset reads (listBranches' LakebaseBranchInfo). */
export interface BranchNode {
  nameLeaf: string;
  sourceBranchId?: string;
}

export interface FeatureResetPlan {
  featureId: string;
  /** Why the reset is refused (delivered, a live drive); absent when it may proceed. */
  refused?: string;
  worktree?: string;
  /** Lakebase branches to delete, leaf-first (children before parents). */
  lakebaseBranches: string[];
  /** Of those, the ones with a git branch (deleted paired: Lakebase + local + remote git). */
  pairedBranches: string[];
  /** Git branches of this feature with no Lakebase branch left (deleted git-only). */
  gitOnlyBranches: string[];
  laneMirror?: string;
  /** The feature's lane manifest entry has run state to return to `pending`. */
  laneEntry?: true;
}

/** The sprints that record this feature as delivered. */
export function deliveredIn(consortDir: string, featureId: string): string[] {
  const dir = join(consortDir, "sprints");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((s) => readDeliveredFeatures(consortDir, s).includes(featureId));
}

/** True while the project's recorded drive process is alive. */
export function driveRunning(consortDir: string): boolean {
  try {
    const pid = (JSON.parse(readFileSync(join(consortDir, "drive.pid"), "utf8")) as { pid?: number }).pid;
    if (typeof pid !== "number") return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The feature branch and every branch forked from it, ordered leaf-first (post-order). */
export function featureSubtree(root: string, branches: BranchNode[]): string[] {
  const children = new Map<string, string[]>();
  for (const b of branches) {
    if (!b.sourceBranchId) continue;
    children.set(b.sourceBranchId, [...(children.get(b.sourceBranchId) ?? []), b.nameLeaf]);
  }
  if (!branches.some((b) => b.nameLeaf === root)) return [];
  const out: string[] = [];
  const visit = (n: string): void => {
    for (const c of children.get(n) ?? []) visit(c);
    out.push(n);
  };
  visit(root);
  return out;
}

/** Plan the reset (pure over its inputs, so the dry-run and the tests see exactly what would happen). */
export function planFeatureReset(args: {
  projectDir: string;
  consortDir: string;
  featureId: string;
  branches: BranchNode[];
  /** Local + remote git branch names that exist. */
  gitBranches: string[];
}): FeatureResetPlan {
  const { projectDir, consortDir, featureId } = args;
  const delivered = deliveredIn(consortDir, featureId);
  const refused =
    delivered.length > 0
      ? `${featureId} is delivered (sprint ${delivered.join(", ")}): its merge and lane mirror are accepted work`
      : driveRunning(consortDir)
        ? "a drive is running; stop it first (consort-drive --stop)"
        : undefined;
  const root = featureBranchName(sanitizeFeatureSlug(featureId));
  const lakebaseBranches = featureSubtree(root, args.branches);
  const git = new Set(args.gitBranches);
  const pairedBranches = lakebaseBranches.filter((b) => git.has(b));
  // Git branches of this feature whose Lakebase branch is already gone: the feature branch itself, and
  // any experiment branch the feature's lane cut (recorded in its pipeline) that still exists in git.
  const experimentBranches = laneExperimentBranches(projectDir, consortDir, featureId);
  const gitOnlyBranches = [root, ...experimentBranches].filter((b) => git.has(b) && !lakebaseBranches.includes(b));
  const worktree = findKeptLaneWorktree(projectDir, featureId);
  const mirror = laneRecordDir(projectDir, featureId);
  return {
    featureId,
    ...(refused ? { refused } : {}),
    ...(worktree ? { worktree } : {}),
    lakebaseBranches,
    pairedBranches,
    gitOnlyBranches: [...new Set(gitOnlyBranches)],
    ...(existsSync(mirror) ? { laneMirror: mirror } : {}),
    ...(startedLaneEntry(projectDir, featureId) ? { laneEntry: true as const } : {}),
  };
}

/** The experiment branches the feature's lane cut, from its pipeline's recorded experiments (the kept lane
 *  worktree's corpus, else the main corpus). */
function laneExperimentBranches(projectDir: string, consortDir: string, featureId: string): string[] {
  const lane = findKeptLaneWorktree(projectDir, featureId);
  const out = new Set<string>();
  for (const base of [lane ? join(lane, ARTIFACT_ROOT) : undefined, consortDir]) {
    if (!base) continue;
    const fdir = findFeatureDir(base, featureId);
    if (!fdir) continue;
    try {
      const p = JSON.parse(readFileSync(join(fdir, "pipeline.json"), "utf8")) as {
        stories?: Record<string, { experiment?: { branch?: string } }>;
      };
      for (const s of Object.values(p.stories ?? {})) if (s.experiment?.branch) out.add(s.experiment.branch);
    } catch {
      /* no pipeline yet: nothing recorded */
    }
  }
  return [...out];
}

export interface FeatureResetDeps {
  removeWorktree: (path: string) => void;
  /** Lakebase + local + remote git. */
  deletePaired: (branch: string) => Promise<string[]>;
  /** Lakebase only (an ephemeral branch with no git side). */
  deleteLakebase: (branch: string) => Promise<void>;
  /** Git only, local + remote (its Lakebase branch is already gone). */
  deleteGit: (branch: string) => void;
  removeMirror: (path: string) => void;
  resetLaneEntry: (featureId: string) => void;
}

/** Perform a planned reset. Each step is attempted; failures are returned, never thrown. */
export async function executeFeatureReset(plan: FeatureResetPlan, deps: FeatureResetDeps): Promise<{ done: string[]; failed: string[] }> {
  if (plan.refused) return { done: [], failed: [`refused: ${plan.refused}`] };
  const done: string[] = [];
  const failed: string[] = [];
  const attempt = async (label: string, f: () => unknown | Promise<unknown>): Promise<void> => {
    try {
      const warnings = await f();
      if (Array.isArray(warnings) && warnings.length > 0) failed.push(`${label}: ${warnings.join("; ")}`);
      else done.push(label);
    } catch (e) {
      failed.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  // The worktree first: its checked-out branch cannot be deleted while it exists.
  if (plan.worktree) await attempt(`removed lane worktree ${plan.worktree}`, () => deps.removeWorktree(plan.worktree as string));
  for (const b of plan.lakebaseBranches) {
    await attempt(
      plan.pairedBranches.includes(b) ? `deleted ${b} (Lakebase + git)` : `deleted ${b} (Lakebase)`,
      () => (plan.pairedBranches.includes(b) ? deps.deletePaired(b) : deps.deleteLakebase(b)),
    );
  }
  for (const b of plan.gitOnlyBranches) await attempt(`deleted git branch ${b}`, () => deps.deleteGit(b));
  if (plan.laneMirror) await attempt(`removed lane mirror ${plan.laneMirror}`, () => deps.removeMirror(plan.laneMirror as string));
  if (plan.laneEntry) await attempt(`returned ${plan.featureId}'s lane to pending`, () => deps.resetLaneEntry(plan.featureId));
  return { done, failed };
}
