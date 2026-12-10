// Unit tests for the pure drive decisions extracted from bin/consort/drive.cli.ts.
import { describe, it, expect } from "vitest";
import {
  gatedStopWhen,
  pendingGateOf,
  pendingInputOf,
  stepResultOf,
} from "../../consort/orchestrator/drive/drive-decisions.js";
import type { RunDriverResult } from "../../consort/orchestrator/drive/orchestrator-run.js";
import type { WorkflowAction } from "../../consort/orchestrator/drive/orchestrator-drive.js";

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
