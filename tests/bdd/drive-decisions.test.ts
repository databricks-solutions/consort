// Unit tests for the pure drive decisions extracted from bin/consort/drive.cli.ts.
import { describe, it, expect } from "vitest";
import {
  claimedBranchPrep,
  gatedStopWhen,
  pendingGateOf,
  pendingInputOf,
  stepResultOf,
} from "../../consort/orchestrator/drive/drive-decisions.js";
import type { RunDriverResult } from "../../consort/orchestrator/drive/orchestrator-run.js";
import type { WorkflowAction } from "../../consort/orchestrator/drive/orchestrator-drive.js";
import { reportParallelSprintAggregate, claimFailureReason } from "../../bin/consort/drive.cli.js";
import { CliEffectError } from "../../consort/orchestrator/drive/claude-runner.js";
import type { SprintLaneOutcome } from "../../consort/experiment/parallel-features.js";

const nonGate = { kind: "noop" } as unknown as WorkflowAction;
const result = (over: Partial<RunDriverResult>): RunDriverResult => ({ ...over }) as unknown as RunDriverResult;

describe("gatedStopWhen", () => {
  it("returns the base predicate unchanged when not interactive", () => {
    const base = () => true;
    expect(gatedStopWhen(base, false)).toBe(base);
  });

  it("interactive: ORs the base predicate, so a true base still stops", () => {
    const stop = gatedStopWhen(() => true, true)!;
    expect(stop(nonGate)).toBe(true);
  });

  it("interactive: a non-gate action with a false base does not stop", () => {
    const stop = gatedStopWhen(() => false, true)!;
    expect(stop(nonGate)).toBe(false);
  });

  it("interactive with no base still returns a predicate (false for a non-gate action)", () => {
    const stop = gatedStopWhen(undefined, true);
    expect(typeof stop).toBe("function");
    expect(stop!(nonGate)).toBe(false);
  });
});

describe("pendingGateOf / pendingInputOf", () => {
  it("are undefined when the run did not stop at the bound", () => {
    const r = result({ stoppedAtBound: false, stoppedAt: nonGate });
    expect(pendingGateOf(r)).toBeUndefined();
    expect(pendingInputOf(r)).toBeUndefined();
  });

  it("are undefined when there is no stoppedAt action", () => {
    const r = result({ stoppedAtBound: true, stoppedAt: undefined });
    expect(pendingGateOf(r)).toBeUndefined();
    expect(pendingInputOf(r)).toBeUndefined();
  });
});

describe("stepResultOf", () => {
  it("passes escalated/escalation through and derives the pending halts", () => {
    const escalation = { kind: "raise-to-hil", reason: "blocked", source: "test" } as const;
    const r = result({ stoppedAtBound: false, escalated: true, escalation });
    const step = stepResultOf(r);
    expect(step.escalated).toBe(true);
    expect(step.escalation).toBe(escalation);
    expect(step.pendingGate).toBeUndefined();
    expect(step.pendingInput).toBeUndefined();
  });
});

describe("reportParallelSprintAggregate (interactive /sprint --parallel: per-lane gate aggregation)", () => {
  it("prints each lane's gate (lane-scoped approve), done lanes, failures; exit 0 when none failed", () => {
    const out: string[] = [];
    const outcomes: SprintLaneOutcome[] = [
      { featureId: "F2", kind: "done" },
      {
        featureId: "F3",
        kind: "halted",
        describe: "GATE spec APPROVED",
        approve: { bin: "consort-approve-gate", args: ["--feature", "F3", "--story", "S1", "--approver", "<you>"] },
        laneDir: "/tmp/lane-F3",
      },
    ];
    const code = reportParallelSprintAggregate(outcomes, (s) => out.push(s));
    const text = out.join("");
    expect(code).toBe(0); // halt is a clean, resumable pause
    expect(text).toContain("F2: done");
    expect(text).toContain("F3: GATE awaiting approval – GATE spec APPROVED");
    // the approve command is LANE-SCOPED (--project-dir <laneDir>), so the approval lands in the lane
    expect(text).toContain("consort-approve-gate --feature F3 --story S1 --approver <you> --project-dir /tmp/lane-F3");
    expect(text).toContain("1 at a gate, 0 raised to HIL, 1 done, 0 failed");
  });

  it("reports a RAISED-TO-HIL lane as a resumable escalation (reopen + re-author), exit 0 (not a failure)", () => {
    const out: string[] = [];
    const code = reportParallelSprintAggregate(
      [
        { featureId: "F2", kind: "done" },
        { featureId: "F3", kind: "hil", describe: "spec-defect: T23 asserts over the shared table", laneDir: "/tmp/lane-F3" },
      ],
      (s) => out.push(s),
    );
    const text = out.join("");
    expect(code).toBe(0); // a raise-to-HIL is resumable, NOT a failure
    expect(text).toContain("F3: RAISED TO HIL – spec-defect: T23 asserts over the shared table");
    expect(text).toContain("reopen the story + re-author");
    expect(text).toContain("1 raised to HIL");
    expect(text).not.toContain("F3: FAILED");
  });

  it("RAISES TO HITL (exit 3) when any lane FAILED, and still reports the halted/done lanes", () => {
    const out: string[] = [];
    const code = reportParallelSprintAggregate(
      [
        { featureId: "F2", kind: "halted", describe: "acceptance", approve: null, laneDir: "/tmp/lane-F2" },
        { featureId: "F4", kind: "fail", error: "boom" },
      ],
      (s) => out.push(s),
    );
    const text = out.join("");
    // A real feature error is a Raise-to-HITL stop (exit 3), never a routine isolated exit 1.
    expect(code).toBe(3);
    expect(text).toContain("F4: FAILED (boom)");
    expect(text).toContain("RAISED TO HITL – F4 failed");
    // a null approve enact falls back to the generic lane-scoped command
    expect(text).toContain("consort-approve-gate --feature F2 --approver <you> --project-dir /tmp/lane-F2");
    expect(text).toContain("1 at a gate, 0 raised to HIL, 0 done, 1 failed");
  });

  it("reports a HELD lane (serial halt, never started) as held, NOT 'blocked'; exit 0 when nothing failed", () => {
    const out: string[] = [];
    const code = reportParallelSprintAggregate(
      [
        { featureId: "F1", kind: "done" },
        { featureId: "F2", kind: "halted", describe: "acceptance", approve: null, laneDir: "/tmp/lane-F2" },
        { featureId: "F3", kind: "held" },
      ],
      (s) => out.push(s),
    );
    const text = out.join("");
    expect(code).toBe(0); // held is not a failure
    expect(text).toContain("F3: held (not started");
    expect(text).not.toContain("F3: FAILED");
    expect(text).toContain("1 held (not started)");
  });
});

describe("claimFailureReason (a failed feature claim names the substrate's cause, not 'lk exited 3')", () => {
  it("extracts the substrate --json error.message from the captured output", () => {
    const err = new CliEffectError(
      "/p/scripts/lk",
      3,
      'some log line\n{"ok":false,"error":{"code":"substrate-failure","message":"Working tree has uncommitted changes; refusing to fork from staging (they would be carried onto the new branch). Commit or stash first."}}',
    );
    expect(claimFailureReason(err)).toBe(
      "Working tree has uncommitted changes; refusing to fork from staging (they would be carried onto the new branch). Commit or stash first.",
    );
  });

  it("falls back to the last output line when there is no JSON error", () => {
    expect(claimFailureReason(new CliEffectError("lk", 1, "first\nfatal: not a git repository"))).toBe("fatal: not a git repository");
  });

  it("falls back to the bare error message when nothing was captured", () => {
    expect(claimFailureReason(new CliEffectError("lk", 3))).toBe("lk exited 3");
    expect(claimFailureReason(new Error("boom"))).toBe("boom");
  });
});

describe("claimedBranchPrep (Step 0 for an already-claimed feature)", () => {
  it("a MERGED feature skips the paired-branch checkout + branch-DB prep (the merge released the branch)", () => {
    // Action Tracker F6: re-running the sprint after PR #5 merged re-checked-out feature-f6-owner-filter, the
    // post-checkout hook refused it ("no matching Lakebase pair"), and the lane failed before its wrap-up.
    expect(claimedBranchPrep("merged")).toEqual({ checkout: false, dbPrep: false });
  });
  it("every in-flight state checks out the branch and preps its DB", () => {
    for (const s of ["feature-claimed", "pr-open", "ci-green", undefined]) {
      expect(claimedBranchPrep(s)).toEqual({ checkout: true, dbPrep: true });
    }
  });
});
