// Pure drive decision helpers, extracted from bin/consort/drive.cli.ts so the CLI
// entrypoint stays a thin arg-parse + dispatch and these decisions are unit-tested in
// the consort/ layer (logic belongs in the service layer, not the entrypoint). No side
// effects: each is a pure function of a driver result or a stopWhen predicate.
import { isHitlGateAction, isHumanInputAction, type WorkflowAction } from "./orchestrator-drive.js";
import type { RunDriverResult, RunDriverOptions } from "./orchestrator-run.js";
import type { DriveStepResult } from "../../intake/orchestrator-sprint.js";

/** Wrap a base stopWhen so an interactive run ALSO stops where the human provides an
 *  input artifact (the PO's feature-requests at author-requests) or a HITL gate parks,
 *  the same transitions the Human Proxy performs headless. Non-interactive returns the
 *  base unchanged. */
export function gatedStopWhen(
  base: RunDriverOptions["stopWhen"],
  interactive: boolean,
): RunDriverOptions["stopWhen"] {
  if (!interactive) return base;
  return (a) => (base?.(a) ?? false) || isHitlGateAction(a) || isHumanInputAction(a);
}

/** The HITL gate a bounded run halted at (interactive mode), or undefined. */
export function pendingGateOf(r: RunDriverResult): WorkflowAction | undefined {
  return r.stoppedAtBound && r.stoppedAt && isHitlGateAction(r.stoppedAt) ? r.stoppedAt : undefined;
}

/** The HUMAN-INPUT stop a bounded run halted at (interactive mode), the PO's
 *  `author-requests`, or undefined. gatedStopWhen halts here so the human supplies the
 *  feature-request(s); it is NOT an approval gate, so pendingGateOf misses it. Surfacing
 *  it separately is why interactive `--plan-only` no longer misreports a PO pause
 *  (nothing produced) as "plan gate approved" (Finding 5). */
export function pendingInputOf(r: RunDriverResult): WorkflowAction | undefined {
  return r.stoppedAtBound && r.stoppedAt && isHumanInputAction(r.stoppedAt) ? r.stoppedAt : undefined;
}

/** Map a driver result to the sprint's DriveStepResult. Carries BOTH halt kinds: a clean
 *  interactive pause (pendingGate) AND a raise-to-HIL (escalated), so the sprint
 *  orchestrator stops on either instead of counting an escalated feature "complete" and
 *  advancing (which then trips the next claim's already-claimed guard). Mirrors the
 *  single-feature drive's escalated/pendingGate handling. */
export function stepResultOf(r: RunDriverResult): DriveStepResult {
  return {
    pendingGate: pendingGateOf(r),
    pendingInput: pendingInputOf(r),
    escalated: r.escalated,
    escalation: r.escalation,
  };
}

/** Step 0 for an already-claimed feature: does the drive check out its paired branch and prep that
 *  branch's DB (orphan-stamp heal + pre-build migrate)? Not once the promotion is MERGED: the merge
 *  released the paired branch (its Lakebase side is deleted), so re-checking it out trips the
 *  post-checkout hook's "no matching Lakebase pair" refusal and the DB prep targets a deleted branch.
 *  Only the post-merge wrap-up is left, which needs the branch NAME, not the branch. */
export function claimedBranchPrep(scmState: string | undefined): { checkout: boolean; dbPrep: boolean } {
  const merged = scmState === "merged";
  return { checkout: !merged, dbPrep: !merged };
}

/** Does the sprint loop claim a feature in the MAIN checkout before driving it? Only on the headless
 *  path, which drives in the main worktree. An interactive sprint drives each feature in its persistent
 *  lane, and the lane claims inside its own worktree: a main-checkout claim checks the feature branch
 *  out in main, so the lane's `git worktree add <path> <branch>` is refused ("already checked out"). */
export function sprintClaimsInMainCheckout(interactive: boolean): boolean {
  return !interactive;
}
