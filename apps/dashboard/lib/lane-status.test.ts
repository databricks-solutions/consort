// A lane `fail` is the lane's drive erroring (the run stopped), not a raise to the human. A genuine raise
// (a HITL gate or an escalation) is `waiting`. The dashboard read every `fail` as "raised to you" – on
// Action Tracker sprint 2 that showed F5/F7 as raised to the user when the coordinator itself had
// mis-bounded their drives (next.json: awaiting_human false).
import { describe, it, expect } from "vitest";
import { laneStatusLabel } from "./lane-status";

describe("laneStatusLabel", () => {
  it("a failed lane reads 'stopped on an error', never 'raised to you'", () => {
    expect(laneStatusLabel("fail")).toBe("stopped on an error");
    expect(laneStatusLabel("fail")).not.toMatch(/raised to you/i);
  });
  it("a lane paused awaiting a human reads 'waiting'", () => {
    expect(laneStatusLabel("waiting")).toBe("waiting");
  });
  it("the remaining statuses", () => {
    expect(laneStatusLabel("pending")).toBe("queued");
    expect(laneStatusLabel("running")).toBe("running");
    expect(laneStatusLabel("ok")).toBe("done");
  });
});
