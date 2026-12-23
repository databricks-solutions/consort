// Action Tracker F5/S1 (parallel lane): the GREEN assess routed a spec-defect reopen, the `--only build` leaf
// stopped before it (lane "design"), the `--only design` leaf found nothing (the design sub-machine never
// derives a reopen), and the coordinator failed the lane: phase "design" did not advance (stuck). The reopen
// is the build lane's own go-back, so the build bound performs it.

import { describe, it, expect } from "vitest";
import { actionLane } from "../../consort/orchestrator/drive/orchestrator-drive";
import { driverBoundOptions } from "../../consort/orchestrator/drive/orchestrator-run";
import { resumeDriveArgs } from "../../consort/experiment/parallel-features";

const reopen = { kind: "reopen-spec-defect" as const, story: "S1", fromRole: "test-strategist", reason: "spec-defect on AC1" };

describe("reopen-spec-defect in a bounded parallel lane", () => {
  it("is a build-lane action, so the --only build drive performs it instead of stopping", () => {
    expect(actionLane(reopen)).toBe("build");
    expect(driverBoundOptions("build").stopWhen?.(reopen)).toBe(false);
  });

  it("the lane chain resumes it with --only build (never the design leaf that cannot derive it)", () => {
    const next = {
      state: { coarse_phase: "feature", derived_phase: "build" },
      primary_action: { kind: "reopen-spec-defect", lane: actionLane(reopen) },
    } as unknown as Parameters<typeof resumeDriveArgs>[0];
    expect(resumeDriveArgs(next, "F5-priority")).toEqual(["consort-drive", "--feature", "F5-priority", "--only", "build", "--gates", "proxy"]);
  });
});
