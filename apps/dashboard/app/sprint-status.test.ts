import { describe, it, expect } from "vitest";
import { mergeLaneStatus, mergeLaneVitals, sharedLogEventKeeper } from "./sprint-status";
import type { AgentState, DashboardState } from "@/lib/types";
import type { ParallelView } from "./SprintTracks";

// A minimal agent carrying the fields the vitals merge reads (role/status/lastTs + the cumulative
// numerics + issues); the rest is defaulted so a fixture states only what it cares about.
function ag(p: Partial<AgentState> & { role: AgentState["role"] }): AgentState {
  return {
    status: "idle",
    work: null,
    phase: null,
    story: null,
    model: null,
    cost: 0,
    tokens: 0,
    turns: 0,
    lastTs: null,
    issues: [],
    turnStartTs: null,
    sessionActive: null,
    ...p,
  } as AgentState;
}

// A minimal DashboardState carrying only what the Status rollup reads (features + stories). The rest is
// cast through `unknown` so the test states what it depends on rather than hand-building every field.
function stateWith(
  features: { id: string; done?: boolean; active?: boolean }[],
  stories: { feature: string; id: string; status?: string; stage?: string }[],
): DashboardState {
  return { features, stories } as unknown as DashboardState;
}

// Fill the fixed 5-key testByStatus shape from a partial.
function tbs(p: Partial<{ pending: number; red: number; green: number; refactored: number; skipped: number }> = {}) {
  return { pending: 0, red: 0, green: 0, refactored: 0, skipped: 0, ...p };
}

// A minimal DashboardState carrying the vitals-projection fields.
function vitalsState(v: {
  lane?: string;
  agents?: AgentState[];
  totalTokens?: number;
  totalCost?: number;
  progress?: Partial<DashboardState["progress"]>;
}): DashboardState {
  return {
    lane: v.lane ?? "idle",
    agents: v.agents ?? [],
    totalTokens: v.totalTokens ?? 0,
    totalCost: v.totalCost ?? 0,
    progress: {
      testTotal: 0,
      testByStatus: tbs(),
      testDone: 0,
      testPct: 0,
      testsHistorical: false,
      testsUnavailable: true,
      storiesDone: 0,
      storiesTotal: 0,
      ...v.progress,
    },
  } as unknown as DashboardState;
}

function viewWith(lanes: { featureId: string; state: DashboardState | null; status?: string }[]): ParallelView {
  return {
    phase: "sprint",
    cap: 1,
    startedAt: "",
    union: { startTs: null, endTs: null },
    lanes: lanes.map((l) => ({ featureId: l.featureId, status: l.status ?? "running", error: null, available: true, firstTs: null, lastTs: null, state: l.state })),
  };
}

describe("mergeLaneStatus", () => {
  it("returns the base unchanged when there is no parallel view (serial / non-parallel run)", () => {
    const base = stateWith([{ id: "F1", done: true }], [{ feature: "F1", id: "S1", status: "done" }]);
    expect(mergeLaneStatus(base, null)).toBe(base);
  });

  it("surfaces a lane's in-progress feature + stories that the MAIN fold is missing (the bug)", () => {
    // The main project fold has no F4 work (it runs in the lane), so the rollup was empty of it.
    const base = stateWith([], []);
    const laneState = stateWith(
      [{ id: "F4-outbound-pick", active: true }],
      [
        { feature: "F4-outbound-pick", id: "S1-pick-stock", status: "done", stage: "done" },
        { feature: "F4-outbound-pick", id: "S2-reject-overcommit", status: "awaiting-gate" },
      ],
    );
    const merged = mergeLaneStatus(base, viewWith([{ featureId: "F4-outbound-pick", state: laneState }]));
    expect(merged.features.map((f) => f.id)).toEqual(["F4-outbound-pick"]);
    expect(merged.features[0].active).toBe(true);
    expect(merged.stories.map((s) => s.id)).toEqual(["S1-pick-stock", "S2-reject-overcommit"]);
  });

  it("the lane WINS for its own feature/story (live source of truth), de-duped by id / feature+id", () => {
    // A stale main entry for the same feature must not shadow the lane's fresher one.
    const base = stateWith(
      [{ id: "F4-outbound-pick", active: false }],
      [{ feature: "F4-outbound-pick", id: "S1-pick-stock", status: "designing" }],
    );
    const laneState = stateWith(
      [{ id: "F4-outbound-pick", active: true }],
      [{ feature: "F4-outbound-pick", id: "S1-pick-stock", status: "done", stage: "done" }],
    );
    const merged = mergeLaneStatus(base, viewWith([{ featureId: "F4-outbound-pick", state: laneState }]));
    expect(merged.features).toHaveLength(1);
    expect(merged.features[0].active).toBe(true); // lane's value, not the stale main one
    expect(merged.stories).toHaveLength(1);
    expect(merged.stories[0].status).toBe("done"); // lane wins
  });

  it("keeps the main's OWN features/stories alongside the lanes' (a feature the main still tracks)", () => {
    const base = stateWith([{ id: "F1", done: true }], [{ feature: "F1", id: "S1", status: "done" }]);
    const laneState = stateWith([{ id: "F4", active: true }], [{ feature: "F4", id: "S1", status: "building" }]);
    const merged = mergeLaneStatus(base, viewWith([{ featureId: "F4", state: laneState }]));
    expect(merged.features.map((f) => f.id).sort()).toEqual(["F1", "F4"]);
    // F1/S1 and F4/S1 are DISTINCT (keyed by feature+id), so both survive.
    expect(merged.stories.map((s) => `${s.feature}:${s.id}`).sort()).toEqual(["F1:S1", "F4:S1"]);
  });

  it("tolerates a lane whose corpus has not folded yet (state null)", () => {
    const base = stateWith([{ id: "F1" }], []);
    const merged = mergeLaneStatus(base, viewWith([{ featureId: "F4", state: null }]));
    expect(merged.features.map((f) => f.id)).toEqual(["F1"]);
    expect(merged.stories).toEqual([]);
  });
});

describe("mergeLaneVitals", () => {
  it("returns the base unchanged with no parallel view", () => {
    const base = vitalsState({ progress: { testTotal: 5 } });
    expect(mergeLaneVitals(base, null)).toBe(base);
  });

  it("surfaces the single lane's test counts the main state is missing (cap-1 — the top-dash bug)", () => {
    // Main state: feature-status returned nothing → testsUnavailable, zero counts.
    const base = vitalsState({});
    const lane = vitalsState({
      lane: "build",
      agents: [ag({ role: "driver", turns: 12 }), ag({ role: "navigator", turns: 9 })],
      totalTokens: 4000,
      totalCost: 1.25,
      progress: {
        testTotal: 20,
        testByStatus: tbs({ green: 8, red: 2, pending: 10 }),
        testsUnavailable: false,
        testsHistorical: true,
        storiesDone: 1,
        storiesTotal: 2,
      },
    });
    const v = mergeLaneVitals(base, viewWith([{ featureId: "F4", state: lane }]));
    expect(v.progress.testTotal).toBe(20);
    expect(v.progress.testByStatus).toEqual(tbs({ green: 8, red: 2, pending: 10 }));
    expect(v.progress.testDone).toBe(8); // green + refactored
    expect(v.progress.testPct).toBe(40);
    expect(v.progress.testsUnavailable).toBe(false); // the lane HAS counts
    expect(v.progress.storiesDone).toBe(1);
    expect(v.progress.storiesTotal).toBe(2);
    expect(v.agents.reduce((s, a) => s + a.turns, 0)).toBe(21);
    expect(v.totalTokens).toBe(4000);
    expect(v.lane).toBe("build"); // the running lane's phase (drives BuildLane active)
  });

  it("sums across a cap-N fan-out and stays available if ANY lane has counts", () => {
    const base = vitalsState({});
    const l1 = vitalsState({ totalTokens: 1000, progress: { testTotal: 10, testByStatus: tbs({ green: 10 }), testsUnavailable: false, storiesDone: 2, storiesTotal: 2 } });
    const l2 = vitalsState({ totalTokens: 500, progress: { testTotal: 6, testByStatus: tbs({ green: 1, red: 5 }), testsUnavailable: false, storiesDone: 0, storiesTotal: 1 } });
    const v = mergeLaneVitals(base, viewWith([{ featureId: "F2", state: l1 }, { featureId: "F3", state: l2 }]));
    expect(v.progress.testTotal).toBe(16);
    expect(v.progress.testByStatus).toEqual(tbs({ green: 11, red: 5 }));
    expect(v.progress.storiesDone).toBe(2);
    expect(v.progress.storiesTotal).toBe(3);
    expect(v.totalTokens).toBe(1500);
    expect(v.progress.testsUnavailable).toBe(false);
  });

  it("stays unavailable only when NO lane has counts, and no-ops on all-null lane states", () => {
    const base = vitalsState({ progress: { testsUnavailable: true } });
    const allUnavail = mergeLaneVitals(base, viewWith([{ featureId: "F4", state: vitalsState({}) }]));
    expect(allUnavail.progress.testsUnavailable).toBe(true);
    const nullLanes = mergeLaneVitals(base, viewWith([{ featureId: "F4", state: null }]));
    expect(nullLanes).toBe(base);
  });

  it("folds the SAME role across lanes to ONE entry (the duplicate-React-key bug: 'two children with the same key, navigator')", () => {
    // Each lane runs its own navigator/driver; a naive concat gives repeated roles, and the CostBar keys
    // by role → React warns once per duplicate. The merge must yield exactly one row per role, summing.
    const base = vitalsState({});
    const l1 = vitalsState({
      agents: [ag({ role: "navigator", status: "working", lastTs: "2026-12-15T10:00:00Z", cost: 1, tokens: 100, turns: 3 }), ag({ role: "driver", cost: 2, tokens: 200, turns: 4 })],
    });
    const l2 = vitalsState({
      agents: [ag({ role: "navigator", status: "idle", lastTs: "2026-12-15T09:00:00Z", cost: 0.5, tokens: 50, turns: 1 }), ag({ role: "driver", cost: 3, tokens: 300, turns: 5 })],
    });
    const v = mergeLaneVitals(base, viewWith([{ featureId: "F2", state: l1 }, { featureId: "F3", state: l2 }]));
    const roles = v.agents.map((a) => a.role);
    expect(roles).toEqual([...new Set(roles)]); // no duplicate keys
    const nav = v.agents.find((a) => a.role === "navigator");
    expect(nav).toBeDefined();
    expect(nav?.cost).toBeCloseTo(1.5); // summed across lanes
    expect(nav?.tokens).toBe(150);
    expect(nav?.turns).toBe(4);
    expect(nav?.status).toBe("working"); // the liveliest contributor owns the presentational fields
    const driver = v.agents.find((a) => a.role === "driver");
    expect(driver?.tokens).toBe(500);
  });
});

describe("sharedLogEventKeeper (serial-sprint lanes share one event log)", () => {
  it("keeps a tagged event only under its own feature, and an untagged one once", () => {
    const keep = sharedLogEventKeeper();
    const f4 = { timestamp: "t1", event: "reasoning", role: "driver", message: "m", metadata: { feature_id: "F4-edit" } };
    const untagged = { timestamp: "t2", event: "drive.start", role: "orchestrator", message: "go" };
    const emptyTag = { timestamp: "t3", event: "drive.tick", role: "orchestrator", message: "", metadata: { feature_id: "" } };
    const kept = ["F1-meetings", "F2-action-items", "F3-status", "F4-edit"].flatMap((f) =>
      [f4, untagged, emptyTag].filter((e) => keep(f, e)).map((e) => `${f}:${e.timestamp}`),
    );
    expect(kept).toEqual(["F1-meetings:t2", "F1-meetings:t3", "F4-edit:t1"]);
  });
});
