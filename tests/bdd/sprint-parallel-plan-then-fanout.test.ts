// `consort-drive --sprint sprint-2 --parallel` on a sprint whose backlog was not yet committed (Action
// Tracker sprint 2): planning ran, the proxy committed F5-F7, and the drive then fell through to the SERIAL
// loop and built F5 alone, F6/F7 pending. Planning is serial by nature; the fan-out must follow it in the
// SAME invocation.

import { describe, it, expect } from "vitest";
import { planThenFanOutSprint } from "../../consort/experiment/parallel-features";

describe("planThenFanOutSprint", () => {
  it("planning completes -> fans the committed backlog out in the same invocation", async () => {
    const calls: string[] = [];
    const code = await planThenFanOutSprint({
      drivePlanning: async () => (calls.push("plan"), {}),
      onPlanningPaused: () => (calls.push("paused"), 0),
      fanOut: async () => (calls.push("fanOut"), 0),
    });
    expect(calls).toEqual(["plan", "fanOut"]);
    expect(code).toBe(0);
  });

  it("a planning gate pause ends the invocation without fanning out", async () => {
    let fanned = false;
    const code = await planThenFanOutSprint({
      drivePlanning: async () => ({ pendingGate: { gate: "backlog" } }),
      onPlanningPaused: () => 0,
      fanOut: async () => ((fanned = true), 0),
    });
    expect(fanned).toBe(false);
    expect(code).toBe(0);
  });

  it("requests the PO must author end the invocation non-zero", async () => {
    const code = await planThenFanOutSprint({
      drivePlanning: async () => ({ pendingInput: { kind: "requests" } }),
      onPlanningPaused: () => 2,
      fanOut: async () => 0,
    });
    expect(code).toBe(2);
  });

  it("a lone-feature sprint (nothing to fan out) returns undefined: the caller drives it serially", async () => {
    expect(
      await planThenFanOutSprint({ drivePlanning: async () => ({}), onPlanningPaused: () => 0, fanOut: async () => undefined }),
    ).toBeUndefined();
  });
});
