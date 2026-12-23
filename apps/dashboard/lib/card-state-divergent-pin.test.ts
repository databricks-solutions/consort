// A DIVERGENT pin (board filtered to a feature the run is NOT on) must not glow the RUN's live step: that
// step belongs to the feature the run IS on. The Action Tracker replay: the F1 row (pinned F1 on the main
// corpus) flashed F2's `driver repair` because foldViewOf carried the run's laneCurrent onto F1's board.
import { describe, it, expect } from "vitest";
import { foldViewOf, locusFocus } from "./card-state";
import type { DashboardState } from "./types";

const base = (over: Partial<DashboardState>): DashboardState =>
  ({
    focus: { kind: "step", lane: "build", step: "b-repair" },
    topology: { laneCurrent: { lane: "build", step: "b-repair" }, reachedThisPass: [], approvedGatesAtPlayhead: [], laneGate: null },
    gates: [],
    atLive: true,
    phase: "build",
    pinnedFeature: null,
    ...over,
  }) as unknown as DashboardState;

describe("foldViewOf on a divergent pin", () => {
  it("drops the run's live step: no step locus on a board pinned to a feature the run is not on", () => {
    const v = foldViewOf(base({ pinnedFeature: "F1-meetings" }));
    expect(v.liveStep).toBeNull();
    expect(locusFocus(v).kind).not.toBe("step");
  });

  it("keeps the live step at the natural playhead (no pin): the running feature's board still glows", () => {
    const v = foldViewOf(base({ pinnedFeature: null }));
    expect(v.liveStep).toBe("b-repair");
  });

  it("keeps a gate locus on a divergent pin (gates are scoped to the pinned feature)", () => {
    const v = foldViewOf(base({ pinnedFeature: "F1-meetings", focus: { kind: "gate", gate: "promote", status: "surfaced" } as DashboardState["focus"] }));
    expect(v.focus.kind).toBe("gate");
  });
});
