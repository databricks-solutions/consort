// Rebase-and-revise: integrate a COMPLETED feature onto a parent tier that moved on while it was built.
//
// Features built in parallel lanes fork the parent (e.g. staging) at claim time. When a sibling merges
// first, the later feature was built and verified against an older parent, and the first place the two
// ever met was the PR's CI (Action Tracker sprint 2: F7's PR conflicted with F6's merge, then split the
// alembic heads, then failed 10 client tests that passed in each feature alone). So when the feature's
// last story is accepted, BEFORE its feature deploy:
//   1. squash-rebase the branch onto the parent (one commit; Consort's own files resolve by rule),
//   2. real code conflicts go to the Navigator (assess-rebase) and the Driver (revise-rebase),
//   3. re-point the feature's unshipped migrations onto the parent's head (one linear chain),
//   4. re-fork the feature's Lakebase branch from the parent (it carried the OLD chain), so the
//      feature deploy that follows verifies the INTEGRATED code on the INTEGRATED schema.
// The feature deploy's full suite is then the integration verify; its failures take the feature-level
// `integration` self-heal (deploy.ts). State lives in features/<F>/integration.json (one owner).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  createFeaturePairedBranch,
  deleteBranch,
  finishSquashRebase,
  listBranches,
  readWorkflowState,
  squashRebaseOntoParent,
  writeWorkflowState,
} from "@databricks-solutions/lakebase-scm-utils/lakebase";
import { findFeatureDir, featureDeployEvidenceJson, featureDeployReverifyMarkerJson } from "../config/consort-paths.js";
import { clearDeployVerifyAssessMarker } from "../smells/deploy-verify-assess.js";
import { readProjectInstance } from "./deploy.js";

export interface IntegrationDirective {
  file: string;
  directive: string;
}

export interface IntegrationMarker {
  version: 1;
  feature_id: string;
  parent: string;
  parent_sha: string;
  /** up-to-date: the parent had not moved. integrated: rebased (+ migrations + DB re-forked).
   *  conflict: real conflicts await the Navigator/Driver. */
  status: "up-to-date" | "integrated" | "conflict";
  /** The HEAD this marker describes (an `integrated` marker for an older HEAD is stale). */
  head?: string;
  conflicts?: string[];
  resolved?: string[];
  backup_ref?: string;
  migrations_rectified?: string[];
  migration_merge?: string;
  lakebase_branch_uid?: string;
  /** The Navigator's assess-rebase turn ran; directives = its per-file resolution plan. */
  assessed?: boolean;
  directives?: IntegrationDirective[];
  /** The Driver's revise-rebase turn ran (the integrate step then finishes the rebase). */
  revised?: boolean;
  at: string;
}

export function integrationMarkerPath(consortDir: string, featureId: string): string | undefined {
  const dir = findFeatureDir(consortDir, featureId);
  return dir ? join(dir, "integration.json") : undefined;
}

export function integrationDirectivesPath(consortDir: string, featureId: string): string | undefined {
  const dir = findFeatureDir(consortDir, featureId);
  return dir ? join(dir, "integration-directives.json") : undefined;
}

export function readIntegrationMarker(consortDir: string, featureId: string): IntegrationMarker | undefined {
  const p = integrationMarkerPath(consortDir, featureId);
  if (!p || !existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as IntegrationMarker;
  } catch {
    return undefined;
  }
}

function writeIntegrationMarker(consortDir: string, m: IntegrationMarker): void {
  const p = integrationMarkerPath(consortDir, m.feature_id);
  if (!p) throw new Error(`integrate: no feature dir for ${m.feature_id}`);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
}

/** The derived integration state the drive routes on (pure read of the marker). */
export function integrationState(consortDir: string, featureId: string): {
  needed: boolean;
  assessEligible: boolean;
  revisePending: boolean;
  blocked: boolean;
} {
  const m = readIntegrationMarker(consortDir, featureId);
  if (!m) return { needed: true, assessEligible: false, revisePending: false, blocked: false };
  if (m.status !== "conflict") return { needed: false, assessEligible: false, revisePending: false, blocked: false };
  const directives = m.directives ?? [];
  return {
    // The Driver revised: the integrate step finishes the rebase.
    needed: m.revised === true,
    assessEligible: m.assessed !== true,
    revisePending: m.assessed === true && directives.length > 0 && m.revised !== true,
    // The Navigator assessed but could not plan a resolution: a human decides.
    blocked: m.assessed === true && directives.length === 0,
  };
}

function headSha(projectDir: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectDir, encoding: "utf8" }).trim();
}

/** Delete a Lakebase branch's descendants (experiment + ephemeral verify children) depth-first. */
async function dropDescendants(instance: string, branch: string, all: { nameLeaf?: string; sourceBranchId?: string }[]): Promise<void> {
  for (const c of all.filter((b) => b.sourceBranchId === branch && b.nameLeaf)) {
    await dropDescendants(instance, c.nameLeaf as string, all);
    try {
      await deleteBranch({ instance, branch: c.nameLeaf as string });
    } catch {
      /* best-effort: a child already reaped is fine */
    }
  }
}

/**
 * Re-fork the feature's Lakebase branch from the parent: the old one carries the PRE-rebase migration
 * chain, so after the migrations are re-pointed it is the wrong substrate. The feature deploy's
 * pre-serve migrate then applies the feature's migrations on top of the parent's schema.
 */
async function reforkFeatureBranch(projectDir: string, instance: string, branch: string, parent: string): Promise<string | undefined> {
  const all = (await listBranches({ instance })) as { nameLeaf?: string; sourceBranchId?: string }[];
  await dropDescendants(instance, branch, all);
  try {
    await deleteBranch({ instance, branch });
  } catch {
    /* absent already: fork fresh */
  }
  const r = await createFeaturePairedBranch({ instance, branch, parentBranch: parent, cwd: projectDir, createGitBranch: false, syncEnv: true });
  return (r.branch as { uid?: string }).uid;
}

export interface IntegrateResult {
  status: IntegrationMarker["status"];
  message: string;
}

/** Run the integrate step for the feature (idempotent per HEAD). */
export async function integrateParent(args: {
  projectDir: string;
  consortDir: string;
  featureId: string;
  now?: () => Date;
}): Promise<IntegrateResult> {
  const now = (args.now ?? (() => new Date()))().toISOString();
  const ws = readWorkflowState(args.projectDir);
  if (!ws?.branch || !ws.parent_branch) throw new Error("integrate: the SCM workflow state names no feature branch / parent");
  const branch = ws.branch;
  const parent = ws.parent_branch;
  const instance = readProjectInstance(args.projectDir) ?? ws.project_id;
  if (!instance) throw new Error("integrate: no Lakebase project id (LAKEBASE_PROJECT_ID / workflow-state project_id)");
  const prior = readIntegrationMarker(args.consortDir, args.featureId);
  const message = `integrate: rebase ${args.featureId} onto ${parent}`;

  let outcome;
  if (prior?.status === "conflict") {
    if (prior.revised !== true) throw new Error("integrate: conflicts are awaiting the Navigator/Driver (assess-rebase, revise-rebase)");
    outcome = await finishSquashRebase({
      projectDir: args.projectDir,
      parentRef: `origin/${parent}`,
      parentSha: prior.parent_sha,
      backupRef: prior.backup_ref,
      message,
      resolved: prior.resolved,
    });
  } else {
    outcome = await squashRebaseOntoParent({ projectDir: args.projectDir, parent, message });
  }

  if (outcome.kind === "up-to-date") {
    writeIntegrationMarker(args.consortDir, { version: 1, feature_id: args.featureId, parent, parent_sha: outcome.parentSha, status: "up-to-date", head: headSha(args.projectDir), at: now });
    return { status: "up-to-date", message: `${branch} already contains ${parent}; nothing to integrate.` };
  }
  if (outcome.kind === "conflict") {
    writeIntegrationMarker(args.consortDir, {
      version: 1,
      feature_id: args.featureId,
      parent,
      parent_sha: outcome.parentSha,
      status: "conflict",
      conflicts: outcome.files,
      resolved: outcome.resolved,
      backup_ref: outcome.backupRef,
      at: now,
    });
    return { status: "conflict", message: `rebasing ${branch} onto ${parent} left conflicts in: ${outcome.files.join(", ")} (routing assess-rebase).` };
  }
  const uid = await reforkFeatureBranch(args.projectDir, instance, branch, parent);
  if (uid) writeWorkflowState(args.projectDir, { ...ws, lakebase_branch_uid: uid });
  // The feature deploy must run again on the integrated code: clear its prior evidence + self-heal state.
  for (const p of [featureDeployEvidenceJson(args.consortDir, args.featureId), featureDeployReverifyMarkerJson(args.consortDir, args.featureId)]) {
    rmSync(p, { force: true });
  }
  clearDeployVerifyAssessMarker(args.consortDir, args.featureId, undefined);
  writeIntegrationMarker(args.consortDir, {
    version: 1,
    feature_id: args.featureId,
    parent,
    parent_sha: outcome.parentSha,
    status: "integrated",
    head: headSha(args.projectDir),
    resolved: outcome.resolved,
    backup_ref: outcome.backupRef,
    migrations_rectified: outcome.migrationsRectified,
    ...(outcome.migrationMerge ? { migration_merge: outcome.migrationMerge } : {}),
    ...(uid ? { lakebase_branch_uid: uid } : {}),
    ...(prior?.directives ? { directives: prior.directives, assessed: true, revised: true } : {}),
    at: now,
  });
  const mig = outcome.migrationsRectified.length > 0 ? `; re-pointed ${outcome.migrationsRectified.join(", ")} onto the ${parent} head` : "";
  return { status: "integrated", message: `rebased ${branch} onto ${parent} (${outcome.parentSha.slice(0, 8)})${mig}; re-forked its Lakebase branch from ${parent}.` };
}

/** Post-turn finalize for the Navigator's assess-rebase: record its directives (empty => a human decides). */
export function markRebaseAssessed(consortDir: string, featureId: string): IntegrationMarker {
  const m = readIntegrationMarker(consortDir, featureId);
  if (!m || m.status !== "conflict") throw new Error("integrate: no pending rebase conflict to assess");
  const p = integrationDirectivesPath(consortDir, featureId);
  let directives: IntegrationDirective[] = [];
  try {
    const d = JSON.parse(readFileSync(p as string, "utf8")) as { directives?: IntegrationDirective[] };
    directives = (d.directives ?? []).filter((x) => x && typeof x.file === "string" && typeof x.directive === "string");
  } catch {
    directives = [];
  }
  const next = { ...m, assessed: true, directives };
  writeIntegrationMarker(consortDir, next);
  return next;
}

/** Post-turn finalize for the Driver's revise-rebase: the integrate step then finishes the rebase. */
export function markRebaseRevised(consortDir: string, featureId: string): IntegrationMarker {
  const m = readIntegrationMarker(consortDir, featureId);
  if (!m || m.status !== "conflict" || !m.assessed) throw new Error("integrate: no assessed rebase conflict to revise");
  const next = { ...m, revised: true };
  writeIntegrationMarker(consortDir, next);
  return next;
}
