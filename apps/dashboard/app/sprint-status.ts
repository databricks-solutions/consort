// The left-pane Status rollup's data merge for a PARALLEL run.
//
// A sprint's feature work runs inside each lane's own mirror corpus (surfaced via /api/parallel), so
// the MAIN board fold (/api/state) has none of it. Without this merge the Status rollup is empty of the
// in-progress stories during a sprint — nothing shows, nothing to click. Overlay each lane's folded
// features + stories onto the main Status state: the lane is the live source of truth for ITS OWN
// feature, so a lane entry WINS (dedup features by id, stories by feature+id). A merged story clicks
// through to the test lightbox, whose tests come from the consolidated lane timeline (already
// feature+story scoped), so this is the only wiring the rollup needs.
//
// Pure + separate from page.tsx (a Next route file may export only the page default, so a named export
// there fails the page-type check) — and so it is unit-testable directly.

import type { AgentState, AgentStatus, DashboardState } from "@/lib/types";
import type { ParallelView } from "./SprintTracks";

// A fan-out sprint runs the SAME role (navigator, driver, …) once PER LANE, so a naive concat of every
// lane's agents yields N entries sharing a role — and the CostBar/legend key by role, so React warns
// "two children with the same key" once per duplicate (a cap-3 sprint = ~36 of them). Fold agents to ONE
// row per role: sum the cumulative numerics (cost/tokens/turns) and union issues, and carry the
// presentational fields (status/work/phase/model/…) from the LIVELIEST contributor for that role.
const STATUS_RANK: Record<AgentStatus, number> = { working: 4, issue: 3, waiting: 2, "on-deck": 1, idle: 0 };

function aggregateAgentsByRole(groups: AgentState[][]): AgentState[] {
  const byRole = new Map<AgentState["role"], AgentState>();
  for (const group of groups) {
    for (const a of group) {
      const prev = byRole.get(a.role);
      if (!prev) {
        byRole.set(a.role, { ...a });
        continue;
      }
      // The liveliest row (higher status rank, then later lastTs) owns the presentational fields.
      const aMoreLive =
        STATUS_RANK[a.status] > STATUS_RANK[prev.status] ||
        (STATUS_RANK[a.status] === STATUS_RANK[prev.status] && (a.lastTs ?? "") > (prev.lastTs ?? ""));
      const live = aMoreLive ? a : prev;
      byRole.set(a.role, {
        ...live,
        cost: prev.cost + a.cost,
        tokens: prev.tokens + a.tokens,
        turns: prev.turns + a.turns,
        issues: [...prev.issues, ...a.issues],
      });
    }
  }
  return [...byRole.values()];
}

export function mergeLaneStatus(base: DashboardState, view: ParallelView | null): DashboardState {
  if (!view) return base;
  const features = new Map(base.features.map((f) => [f.id, f]));
  const stories = new Map(base.stories.map((s) => [`${s.feature}:${s.id}`, s]));
  for (const lane of view.lanes) {
    const ls = lane.state;
    if (!ls) continue;
    for (const f of ls.features) features.set(f.id, f);
    for (const s of ls.stories) stories.set(`${s.feature}:${s.id}`, s);
  }
  return { ...base, features: [...features.values()], stories: [...stories.values()] };
}

// The run-vitals / BuildLane card reads run-level test health + stories + turns + tokens from the main
// state — all empty during a sprint (the work runs in the lanes), which renders "unavailable —
// feature-status not responding". Aggregate those fields across the lanes so the card reflects the
// sprint: EXACT for a cap-1 lane (the single lane's numbers), summed for a cap-N fan-out. Only the
// vitals-projection fields are overlaid (progress / lane / agents / totalTokens / totalCost); everything
// else (pinnedFeature, source, ...) stays the base's. No-op without a parallel view.
export function mergeLaneVitals(base: DashboardState, view: ParallelView | null): DashboardState {
  if (!view) return base;
  const laneStates = view.lanes.map((l) => l.state).filter((s): s is DashboardState => !!s);
  if (laneStates.length === 0) return base;

  // testByStatus is a FIXED 5-key shape (not an open record) — accumulate into all keys.
  const testByStatus = { pending: 0, red: 0, green: 0, refactored: 0, skipped: 0 };
  const STATUS_KEYS = Object.keys(testByStatus) as (keyof typeof testByStatus)[];
  let testTotal = 0;
  let storiesDone = 0;
  let storiesTotal = 0;
  let totalTokens = 0;
  let totalCost = 0;
  let anyHistorical = false;
  let anyAvailable = false;
  for (const ls of laneStates) {
    const p = ls.progress;
    testTotal += p.testTotal ?? 0;
    for (const k of STATUS_KEYS) testByStatus[k] += p.testByStatus?.[k] ?? 0;
    storiesDone += p.storiesDone ?? 0;
    storiesTotal += p.storiesTotal ?? 0;
    if (p.testsHistorical) anyHistorical = true;
    if (!p.testsUnavailable) anyAvailable = true;
    totalTokens += ls.totalTokens ?? 0;
    totalCost += ls.totalCost ?? 0;
  }
  // One row per role across the base + every lane (the CostBar + legend key by role).
  const agents = aggregateAgentsByRole([base.agents, ...laneStates.map((ls) => ls.agents)]);
  const testDone = testByStatus.green + testByStatus.refactored;
  // Current phase for the BuildLane active/complete reading: the first still-running lane's phase, else
  // the base's (e.g. all lanes done → the base/overall lane).
  const runningLane = view.lanes.find((l) => l.status === "running" && l.state)?.state ?? null;
  return {
    ...base,
    lane: runningLane?.lane ?? base.lane,
    agents,
    totalTokens,
    totalCost,
    progress: {
      ...base.progress,
      testTotal,
      testByStatus,
      testDone,
      testPct: testTotal ? Math.round((testDone / testTotal) * 100) : 0,
      testsHistorical: anyHistorical,
      testsUnavailable: !anyAvailable,
      storiesDone,
      storiesTotal,
    },
  };
}

/** The consolidated log's dedup for lanes that share ONE event log (a serial sprint): each lane returns every
 *  feature's events, so keep an event only under the feature it is tagged with (`metadata.feature_id`), and
 *  an untagged (or empty-tagged) one only the first time it is seen. A real parallel lane's events carry its own feature, so
 *  this keeps them all. Returns a stateful predicate for one merge pass. */
export function sharedLogEventKeeper(): (
  featureId: string,
  e: { timestamp?: unknown; event?: unknown; role?: unknown; message?: unknown; metadata?: unknown },
) => boolean {
  const seenUntagged = new Set<string>();
  return (featureId, e) => {
    const tagged = ((e.metadata ?? {}) as Record<string, unknown>).feature_id;
    if (typeof tagged === "string" && tagged.length > 0) return tagged === featureId;
    const key = `${String(e.timestamp)}|${String(e.event)}|${String(e.role ?? "")}|${String(e.message ?? "")}`;
    if (seenUntagged.has(key)) return false;
    seenUntagged.add(key);
    return true;
  };
}
