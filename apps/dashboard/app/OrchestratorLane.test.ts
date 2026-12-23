import { describe, it, expect } from "vitest";
import { storyGateStatus } from "./OrchestratorLane";
import type { AgentLogEvent } from "@/lib/types";

// A minimal event factory — only the fields storyGateStatus reads (event, message, metadata).
const ev = (event: string, message: string, metadata?: Record<string, unknown>): AgentLogEvent => ({
  timestamp: "2026-01-01T00:00:00Z",
  level: "info",
  role: "orchestrator",
  event,
  message,
  metadata,
});

describe("storyGateStatus", () => {
  it("infers earlier gates as approved once a later one is reached, and stays at the current gate", () => {
    // The kit rarely logs gate.approved, so we infer: reaching acceptance means plan+spec passed.
    const events = [
      ev("gate.surfaced", "", { gate: "plan" }),
      ev("gate.surfaced", "", { gate: "spec", story: "S3" }),
      ev("gate.surfaced", "", { gate: "acceptance", story: "S3" }),
    ];
    const s = storyGateStatus(events, "S3");
    expect(s.plan).toBe("approved"); // a later gate was reached → passed
    expect(s.spec).toBe("approved"); // acceptance reached → spec passed (the missing gate.approved)
    expect(s.acceptance).toBe("pending"); // the run is parked here
    expect(s.deploy).toBeUndefined(); // not reached → upcoming
    expect(s.promote).toBeUndefined();
  });

  it("resets per story: another story's gate events don't leak in", () => {
    // S1 reached acceptance, but for S3 only spec has surfaced — S1's events must not mark S3 further.
    const events = [
      ev("gate.surfaced", "", { gate: "spec", story: "S1" }),
      ev("gate.surfaced", "", { gate: "acceptance", story: "S1" }),
      ev("gate.surfaced", "", { gate: "spec", story: "S3" }),
    ];
    const s = storyGateStatus(events, "S3");
    expect(s.spec).toBe("pending"); // S3's spec is the latest reached → pending (not approved by S1)
    expect(s.acceptance).toBeUndefined(); // S3 has not reached acceptance
  });
});

describe("unfoldedLaneStatus: a queued feature shows its own status, not the running feature's", () => {
  // Action Tracker serial sprint: selecting F2/F3/F4 (queued, no lane corpus yet) showed F1's focus.
  it("reads a pending lane as queued and not started; other statuses use the lane label", async () => {
    const { unfoldedLaneStatus } = await import("./OrchestratorLane");
    expect(unfoldedLaneStatus("pending")).toBe("queued · not started yet");
    expect(unfoldedLaneStatus("fail")).toBe("stopped on an error");
    expect(unfoldedLaneStatus("ok")).toBe("done");
  });
});

describe("failedLaneDetail (a lane that stopped on an error with no escalation)", () => {
  it("shows the coordinator's error for a failed lane with no blocker", async () => {
    const { failedLaneDetail } = await import("./OrchestratorLane");
    const error = 'feature F5-priority consort-drive --feature F5-priority --only deploy --gates proxy exited 1';
    expect(failedLaneDetail({ status: "fail", error }, 0)).toBe(error);
  });

  it("defers to a blocker, and is null for a lane that did not fail", async () => {
    const { failedLaneDetail } = await import("./OrchestratorLane");
    expect(failedLaneDetail({ status: "fail", error: "x" }, 1)).toBeNull();
    expect(failedLaneDetail({ status: "running", error: null }, 0)).toBeNull();
    expect(failedLaneDetail(null, 0)).toBeNull();
  });
});
