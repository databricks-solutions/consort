import { describe, it, expect } from "vitest";
import {
  approveEnactFromNext,
  driveArgsForPhase,
  resumeDriveArgs,
  runParallelFeatures,
  runParallelSprintInteractive,
  parallelOpportunity,
  PARALLEL_PHASES,
} from "../../consort/experiment/parallel-features";
import type { FeatureLaneSpec } from "../../consort/experiment/feature-lane-coordinator";
import type { LaneManifest } from "../../consort/experiment/lane-manifest";

// The parallel coordinator behind `consort-drive --parallel`. design|build|deploy run ONE phase-bound
// drive per lane; sprint chains phases via consort-next's derived state (a feature drive MUST name
// its phase, so a bare --feature is refused). The real lane spawn is live-only; these pin the pure logic.

describe("PARALLEL_PHASES", () => {
  it("is exactly design|build|deploy|sprint", () => {
    expect([...PARALLEL_PHASES]).toEqual(["design", "build", "deploy", "sprint"]);
  });
});

describe("driveArgsForPhase (single phase-bound drive)", () => {
  it("design|build|deploy are ALWAYS phase-bound via --only (a bare --feature is refused by the drive)", () => {
    for (const phase of ["design", "build", "deploy"]) {
      expect(driveArgsForPhase(phase, "F2-stock-adjustment")).toEqual([
        "consort-drive", "--feature", "F2-stock-adjustment", "--only", phase, "--gates", "proxy",
      ]);
    }
  });
});

describe("resumeDriveArgs (sprint phase chaining keyed on engine state)", () => {
  it("keys on the NEXT ACTION's lane: a story back in DESIGN under derived_phase=build resumes --only design", () => {
    // Action Tracker F7: S1's reflect revise-routed to the test-strategist (a design action) while the
    // feature's derived_phase stayed "build"; `--only build` stopped on it and the lane failed "stuck".
    const next = {
      state: { coarse_phase: "feature", derived_phase: "build" },
      awaiting_human: false,
      primary_action: { kind: "revise-route", lane: "design" },
    };
    expect(resumeDriveArgs(next, "F7")).toEqual(["consort-drive", "--feature", "F7", "--only", "design", "--gates", "proxy"]);
  });
  it("after a design pass the unbounded next action is the build dispatch -> --only build (never --only design again)", () => {
    // Action Tracker F5: S4 re-designed + approved; the stop-state's resume enact still echoed --only design,
    // so the coordinator re-ran design and failed the lane "stuck". The unbounded next action is a dispatch.
    const next = {
      state: { coarse_phase: "feature", derived_phase: "build" },
      primary_action: { kind: "dispatch", lane: "build" },
      options: [{ enact: { bin: "consort-drive", args: ["--feature", "F5", "--only", "design"] } }],
    };
    expect(resumeDriveArgs(next, "F5")).toEqual(["consort-drive", "--feature", "F5", "--only", "build", "--gates", "proxy"]);
  });
  it("a coarse / deploy / promote next action -> --only deploy; a done lane -> nothing to run", () => {
    for (const lane of ["coarse", "deploy", "promote"]) {
      expect(resumeDriveArgs({ state: { coarse_phase: "feature", derived_phase: "complete" }, primary_action: { kind: "x", lane } }, "F5"))
        .toEqual(["consort-drive", "--feature", "F5", "--only", "deploy", "--gates", "proxy"]);
    }
    // Lane "done" falls through to the derived mapping: a merged feature's wrap-up (coarse promote) still
    // runs under --only deploy, and a raise-to-hil reaches the drive (exit 3 -> a `waiting` lane).
    expect(resumeDriveArgs({ state: { coarse_phase: "promote" }, primary_action: { kind: "done", lane: "done" } }, "F6"))
      .toEqual(["consort-drive", "--feature", "F6", "--only", "deploy", "--gates", "proxy"]);
    expect(resumeDriveArgs({ state: { coarse_phase: "feature", derived_phase: "build" }, primary_action: { kind: "raise-to-hil", lane: "done" } }, "F7"))
      .toEqual(["consort-drive", "--feature", "F7", "--only", "build", "--gates", "proxy"]);
  });
  it("derived_phase=build -> --only build", () => {
    const next = { state: { coarse_phase: "feature", derived_phase: "build" }, awaiting_human: false };
    expect(resumeDriveArgs(next, "F2")).toEqual(["consort-drive", "--feature", "F2", "--only", "build", "--gates", "proxy"]);
  });
  it("derived_phase=design -> --only design (from-scratch sprint)", () => {
    expect(resumeDriveArgs({ state: { coarse_phase: "feature", derived_phase: "design" } }, "F2")).toEqual([
      "consort-drive", "--feature", "F2", "--only", "design", "--gates", "proxy",
    ]);
  });
  it("derived_phase=complete -> --only deploy", () => {
    expect(resumeDriveArgs({ state: { coarse_phase: "feature", derived_phase: "complete" } }, "F2")).toEqual([
      "consort-drive", "--feature", "F2", "--only", "deploy", "--gates", "proxy",
    ]);
  });
  it("coarse_phase=deploy -> --only deploy", () => {
    expect(resumeDriveArgs({ state: { coarse_phase: "deploy", derived_phase: null } }, "F2")).toEqual([
      "consort-drive", "--feature", "F2", "--only", "deploy", "--gates", "proxy",
    ]);
  });
  it("coarse_phase=done -> null (feature flow finished)", () => {
    expect(resumeDriveArgs({ state: { coarse_phase: "done", derived_phase: "complete" } }, "F2")).toBeNull();
  });
  it("coarse_phase=promote -> --only deploy (the merge is still owed; deploy's bound carries promote)", () => {
    expect(resumeDriveArgs({ state: { coarse_phase: "promote", derived_phase: "complete" } }, "F2")).toEqual([
      "consort-drive", "--feature", "F2", "--only", "deploy", "--gates", "proxy",
    ]);
  });
  it("FRESH feature (coarse=feature, derived=null) -> --only design (start the design breakdown)", () => {
    // A request-stage feature whose pipeline doesn't exist yet: the serial/interactive loop must START
    // design here, else it throws "no phase drive to run" (the live interactive-sprint bug).
    expect(resumeDriveArgs({ state: { coarse_phase: "feature", derived_phase: null }, awaiting_human: false }, "F4")).toEqual([
      "consort-drive", "--feature", "F4", "--only", "design", "--gates", "proxy",
    ]);
  });
});

describe("approveEnactFromNext (a halt's approve command is the CURRENT gate, from the fresh snapshot)", () => {
  it("returns the approve enact from the fresh consort-next snapshot's options", () => {
    // After S1 is approved and the lane advances, the FRESH snapshot's approve option names S2 — the
    // halt must report THAT, not the last-written on-disk next.json (which still said S1 and trapped
    // the human re-approving an already-cleared gate).
    const next = {
      awaiting_human: true,
      primary_action: { kind: "approve-gate", describe: "GATE spec APPROVED" },
      options: [
        { enact: null }, // a non-enact option (e.g. "hold") must not break extraction
        { enact: { bin: "consort-approve-gate", args: ["--feature", "F2", "--story", "S2-reject-negative-adjustment", "--approver", "<you>"] } },
      ],
    };
    expect(approveEnactFromNext(next)).toEqual({
      bin: "consort-approve-gate",
      args: ["--feature", "F2", "--story", "S2-reject-negative-adjustment", "--approver", "<you>"],
    });
  });

  it("returns null when no approve-gate option is offered (a non-gate HIL)", () => {
    expect(approveEnactFromNext({ awaiting_human: true, options: [{ enact: { bin: "consort-drive", args: [] } }] })).toBeNull();
    expect(approveEnactFromNext({ awaiting_human: true })).toBeNull();
  });
});

describe("parallelOpportunity (the engine hands the orchestrator the path, no guessing)", () => {
  it("null when 0 or 1 feature is ready", () => {
    expect(parallelOpportunity({})).toBeNull();
    expect(parallelOpportunity({ F2: "build" })).toBeNull();
  });

  it("2+ features at the same ready phase -> the one-door parallel enact for that phase", () => {
    const opp = parallelOpportunity({ F2: "build", F3: "build", F4: "design" });
    expect(opp).toEqual({
      ready_phase: "build",
      features: ["F2", "F3"],
      enact: { bin: "consort-drive", args: ["--parallel", "--features", "F2,F3", "--only", "build"] },
    });
  });

  it("prefers the LOWEST phase when two phases each have 2+ (parallel design before parallel build)", () => {
    const opp = parallelOpportunity({ F2: "design", F3: "design", F4: "build", F5: "build" });
    expect(opp?.ready_phase).toBe("design");
    expect(opp?.features).toEqual(["F2", "F3"]);
  });

  it("null when every ready feature is at a DIFFERENT phase (no alignment to parallelize)", () => {
    expect(parallelOpportunity({ F2: "design", F3: "build", F4: "deploy" })).toBeNull();
  });
});

describe("runParallelFeatures (fan-out + results, hermetic via injected lane runner)", () => {
  it("runs every feature, reports a per-feature table, returns 0 when all OK", async () => {
    const seen: string[] = [];
    const out: string[] = [];
    const code = await runParallelFeatures({
      projectDir: "/proj",
      phase: "build",
      featureIds: ["F2-x", "F3-y", "F4-z"],
      cap: 3,
      driveInLane: async (spec: FeatureLaneSpec) => {
        seen.push(spec.featureId);
      },
      write: (s) => out.push(s),
    });
    expect(code).toBe(0);
    expect(new Set(seen)).toEqual(new Set(["F2-x", "F3-y", "F4-z"]));
    const text = out.join("");
    expect(text).toContain("=== Parallel build results ===");
    expect(text).toMatch(/F2-x: OK/);
    expect(text).toContain("3/3 succeeded");
  });

  it("is failure-isolated and returns 1 when a lane fails", async () => {
    const out: string[] = [];
    const code = await runParallelFeatures({
      projectDir: "/proj",
      phase: "sprint",
      featureIds: ["F2", "F3", "F4"],
      cap: 2,
      driveInLane: async (spec: FeatureLaneSpec) => {
        if (spec.featureId === "F3") throw new Error("boom on F3");
      },
      write: (s) => out.push(s),
    });
    expect(code).toBe(1);
    const text = out.join("");
    expect(text).toMatch(/F3: FAIL \(boom on F3\)/);
    expect(text).toMatch(/F2: OK/);
    expect(text).toMatch(/F4: OK/);
    expect(text).toContain("2/3 succeeded");
  });

  it("publishes a lane manifest tracking each feature pending → running → ok/fail (the dashboard swimlane signal)", async () => {
    const snapshots: LaneManifest[] = [];
    await runParallelFeatures({
      projectDir: "/proj",
      phase: "build",
      featureIds: ["F2-stock-adjustment", "F3-inbound-receipt"],
      cap: 2,
      driveInLane: async (spec: FeatureLaneSpec) => {
        if (spec.featureId === "F3-inbound-receipt") throw new Error("boom F3");
      },
      write: () => {},
      writeManifest: (m) => snapshots.push(structuredClone(m)),
    });
    // first snapshot is published BEFORE any lane runs — all pending
    expect(snapshots[0].phase).toBe("build");
    expect(snapshots[0].cap).toBe(2);
    expect(snapshots[0].lanes.every((l) => l.status === "pending")).toBe(true);
    // the final snapshot carries each lane's terminal status + error, failure-isolated
    const final = snapshots[snapshots.length - 1];
    const byId = Object.fromEntries(final.lanes.map((l) => [l.featureId, l]));
    expect(byId["F2-stock-adjustment"].status).toBe("ok");
    expect(byId["F3-inbound-receipt"].status).toBe("fail");
    expect(byId["F3-inbound-receipt"].error).toMatch(/boom F3/);
    // each lane carries its deterministic mirror dir under the MAIN .consort (survives teardown)
    expect(byId["F2-stock-adjustment"].recordDir).toContain("/proj/.consort/lanes/f2-stock-adjustment");
    // running was observed for both before they terminated
    expect(snapshots.some((s) => s.lanes.some((l) => l.status === "running"))).toBe(true);
  });

  it("derives the feature branch name as feature-<id-lowercased>", async () => {
    const branches: string[] = [];
    await runParallelFeatures({
      projectDir: "/proj",
      phase: "build",
      featureIds: ["F2-Stock-Adjustment"],
      cap: 1,
      driveInLane: async (spec: FeatureLaneSpec) => {
        branches.push(spec.featureBranch);
      },
      write: () => {},
    });
    expect(branches).toEqual(["feature-f2-stock-adjustment"]);
  });

  it("SERIAL (cap 1): HALTS on the first feature error, holds the rest, and RAISES TO HITL (exit 3)", async () => {
    const seen: string[] = [];
    const out: string[] = [];
    const code = await runParallelFeatures({
      projectDir: "/proj",
      phase: "sprint",
      featureIds: ["F1", "F2", "F3", "F4"],
      cap: 1,
      driveInLane: async (spec: FeatureLaneSpec) => {
        seen.push(spec.featureId);
        if (spec.featureId === "F1") throw new Error("missing input nfrs on F1");
      },
      write: (s) => out.push(s),
    });
    // Serial failure RAISES TO HITL (exit 3), never the isolated-aggregate exit 1.
    expect(code).toBe(3);
    // Stopped at F1: F2/F3/F4 were NEVER started (no blowing past the error to the next feature).
    expect(seen).toEqual(["F1"]);
    const text = out.join("");
    expect(text).toContain("RAISED TO HITL");
    expect(text).toMatch(/HALTED on F1/);
    expect(text).toMatch(/reason: missing input nfrs on F1/);
    expect(text).toMatch(/held \(not started[^)]*\): F2, F3, F4/);
  });
});

// The INTERACTIVE parallel sprint (plan item E): fan out concurrently, each lane halts at its OWN HITL
// gate, and the coordinator AGGREGATES the per-lane outcomes (done / halted / fail) rather than driving
// everything to done (the proxy fan-out). A halt is a clean resumable pause (NOT a failure); a lane
// throwing is recorded `fail` and never aborts the others. Hermetic via an injected per-feature drive.
describe("runParallelSprintInteractive (interactive fan-out + per-lane gate aggregation)", () => {
  it("aggregates each lane's outcome (done / halted-at-gate / fail) in input order, failure-isolated", async () => {
    const snapshots: LaneManifest[] = [];
    const outcomes = await runParallelSprintInteractive({
      projectDir: "/proj",
      featureIds: ["F2", "F3", "F4"],
      cap: 2,
      persistentPathFor: (id) => `/tmp/lane-${id}`,
      laneMirrorDirFor: (id) => `/proj/.consort/lanes/${id}`,
      writeManifest: (m) => snapshots.push(structuredClone(m)),
      driveInLane: async (spec: FeatureLaneSpec) => {
        if (spec.featureId === "F2") return { outcome: { done: true }, laneDir: "/tmp/lane-F2" };
        if (spec.featureId === "F3")
          return {
            outcome: {
              haltedAtGate: true,
              describe: "GATE spec APPROVED",
              approve: { bin: "consort-approve-gate", args: ["--feature", "F3", "--story", "S1", "--approver", "<you>"] },
            },
            laneDir: "/tmp/lane-F3",
          };
        throw new Error("boom F4");
      },
    });

    const byId = Object.fromEntries(outcomes.map((o) => [o.featureId, o]));
    expect(byId.F2.kind).toBe("done");
    expect(byId.F3).toMatchObject({ kind: "halted", describe: "GATE spec APPROVED", laneDir: "/tmp/lane-F3" });
    expect(byId.F3.approve).toEqual({ bin: "consort-approve-gate", args: ["--feature", "F3", "--story", "S1", "--approver", "<you>"] });
    expect(byId.F4).toMatchObject({ kind: "fail", error: "boom F4" });
    // aggregate preserves the input feature order (reads naturally in the report)
    expect(outcomes.map((o) => o.featureId)).toEqual(["F2", "F3", "F4"]);

    // manifest: first snapshot all pending; final carries each terminal status. A HALTED lane reads
    // "waiting" (paused awaiting a human — NOT "running", since the drive is not working it; the
    // dashboard shows the specific gate from the lane mirror fold).
    expect(snapshots[0].phase).toBe("sprint");
    expect(snapshots[0].cap).toBe(2);
    expect(snapshots[0].lanes.every((l) => l.status === "pending")).toBe(true);
    const final = Object.fromEntries(snapshots[snapshots.length - 1].lanes.map((l) => [l.featureId, l]));
    expect(final.F2.status).toBe("ok");
    expect(final.F3.status).toBe("waiting");
    expect(final.F4.status).toBe("fail");
    expect(final.F4.error).toMatch(/boom F4/);
    // each lane carries its deterministic mirror dir
    expect(final.F2.recordDir).toContain("/proj/.consort/lanes/f2");
  });

  it("classifies a RAISED-TO-HIL lane as kind 'hil' + manifest status 'waiting' (resumable, NOT fail)", async () => {
    // A lane whose drive raised to HIL (exit 3) is a RESUMABLE escalation, not a hard failure — the
    // lane is kept alive and the manifest marks it `waiting` (so the dashboard reads it as paused
    // awaiting a human + folds its board with the escalation turn red), never `fail`/`running`.
    const snapshots: LaneManifest[] = [];
    const outcomes = await runParallelSprintInteractive({
      projectDir: "/proj",
      featureIds: ["F2"],
      cap: 1,
      persistentPathFor: (id) => `/tmp/lane-${id}`,
      laneMirrorDirFor: (id) => `/proj/.consort/lanes/${id}`,
      writeManifest: (m) => snapshots.push(structuredClone(m)),
      driveInLane: async () => ({
        outcome: { raisedToHil: true, describe: "spec-defect: T23 asserts over the shared table" },
        laneDir: "/tmp/lane-F2",
      }),
    });
    expect(outcomes[0]).toMatchObject({ featureId: "F2", kind: "hil", describe: "spec-defect: T23 asserts over the shared table", laneDir: "/tmp/lane-F2" });
    const final = Object.fromEntries(snapshots[snapshots.length - 1].lanes.map((l) => [l.featureId, l]));
    expect(final.F2.status).toBe("waiting");
  });

  it("drives each lane in its OWN persistent worktree + branch feature-<id> (the resume substrate)", async () => {
    const seen: { featureId: string; featureBranch: string }[] = [];
    await runParallelSprintInteractive({
      projectDir: "/proj",
      featureIds: ["F2-Stock-Adjustment", "F3-inbound-receipt"],
      cap: 2,
      persistentPathFor: (id) => `/tmp/wt-${id}`,
      writeManifest: () => {},
      driveInLane: async (spec: FeatureLaneSpec) => {
        seen.push({ featureId: spec.featureId, featureBranch: spec.featureBranch });
        return { outcome: { done: true }, laneDir: `/tmp/wt-${spec.featureId}` };
      },
    });
    expect(new Set(seen.map((s) => s.featureBranch))).toEqual(
      new Set(["feature-f2-stock-adjustment", "feature-f3-inbound-receipt"]),
    );
  });

  it("SERIAL (cap 1): HALTS on a lane failure, leaving later features NEVER STARTED (kind 'held', not 'fail')", async () => {
    const seen: string[] = [];
    const snapshots: LaneManifest[] = [];
    const outcomes = await runParallelSprintInteractive({
      projectDir: "/proj",
      featureIds: ["F1", "F2", "F3"],
      cap: 1,
      persistentPathFor: (id) => `/tmp/lane-${id}`,
      writeManifest: (m) => snapshots.push(structuredClone(m)),
      driveInLane: async (spec: FeatureLaneSpec) => {
        seen.push(spec.featureId);
        if (spec.featureId === "F1") throw new Error("boom on F1");
        return { outcome: { done: true }, laneDir: `/tmp/lane-${spec.featureId}` };
      },
    });
    // Stopped at F1: F2/F3 were never driven.
    expect(seen).toEqual(["F1"]);
    expect(outcomes[0]).toMatchObject({ featureId: "F1", kind: "fail" });
    // F2/F3 are HELD (not started), never a spurious fail/"blocked".
    expect(outcomes[1]).toEqual({ featureId: "F2", kind: "held" });
    expect(outcomes[2]).toEqual({ featureId: "F3", kind: "held" });
    // The manifest leaves the held lanes 'pending' (the dashboard shows them queued, not failed).
    const final = Object.fromEntries(snapshots[snapshots.length - 1].lanes.map((l) => [l.featureId, l]));
    expect(final.F1.status).toBe("fail");
    expect(final.F2.status).toBe("pending");
    expect(final.F3.status).toBe("pending");
  });
});
