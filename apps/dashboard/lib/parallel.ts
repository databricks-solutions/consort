// Parallel multi-lane view: fold EACH lane's synced corpus to a shared WALL-CLOCK playhead.
//
// A `consort-drive --parallel` fan-out mirrors each lane's foldable `.consort` (agent-log + turns +
// next.json) to `<main>/.consort/lanes/<feature>` (feature-lane.ts sync). Each such dir is a corpus
// the dashboard's ReplaySource already folds — so one lane == one ReplaySource. To show "where every
// lane was at time t", we fold each lane's events with `timestamp <= t`; t === null folds to the live
// edge. The union of all lanes' event timestamps gives the shared transport's [start, end] range.

import { ReplaySource } from "./sources/replay";
import { readLaneManifest } from "./consort";
import type { DashboardState } from "./types";

export interface LaneView {
  featureId: string;
  /** Coordinator-reported lifecycle: pending | running | ok | fail (from the manifest). */
  status: string;
  /** The coordinator's failure/escalation reason for a `fail` lane (from the manifest `error`), so the
   *  board surfaces WHY a lane stopped instead of a bare "blocked". Null for a non-failed lane. */
  error: string | null;
  /** False until the lane's corpus has a readable agent-log + turns/index.json (before its first turn). */
  available: boolean;
  firstTs: string | null;
  lastTs: string | null;
  /** The lane's board folded to the playhead, or null when not yet foldable. */
  state: DashboardState | null;
}

export interface ParallelView {
  phase: string;
  cap: number;
  startedAt: string;
  /** The shared transport range — min/max event timestamp across all lanes (null before any event). */
  union: { startTs: string | null; endTs: string | null };
  lanes: LaneView[];
}

/** Fold ONE lane's corpus (at `recordDir`) to wall-clock `tMs` (ms since epoch), or the live edge
 *  when `tMs === null`. `status`/`featureId` ride through from the manifest for the swimlane header.
 *  `sharedCorpus`: the corpus records SEVERAL features (a headless serial sprint drives them all in the
 *  main worktree), so the board is folded PINNED to this lane's feature and its time range is that
 *  feature's own events, not the whole run. */
export function foldLaneAt(
  recordDir: string,
  featureId: string,
  status: string,
  tMs: number | null,
  error: string | null = null,
  sharedCorpus = false,
): LaneView {
  const src = new ReplaySource(recordDir, /* volatile */ true);
  if (!src.available()) {
    return { featureId, status, error, available: false, firstTs: null, lastTs: null, state: null };
  }
  const events = src.events();
  const own = sharedCorpus ? events.filter((e) => eventMentionsFeature(e, featureId)) : events;
  const firstTs = own[0]?.timestamp ?? null;
  const lastTs = own[own.length - 1]?.timestamp ?? null;
  // Wall-clock playhead → this lane's event prefix: the count of events at or before t. Live (null) =
  // the whole log. Events with an unparseable timestamp are kept (never silently drop a lane's step).
  const upTo =
    tMs === null
      ? undefined
      : events.filter((e) => {
          const et = Date.parse(e.timestamp);
          return !Number.isFinite(et) || et <= tMs;
        }).length;
  // `getState` (the fold) does NOT attach the `source` meta — that is added by the /api/state route.
  // A lane card's agent drill-down needs `source.correlation.latestTurnByStep` to resolve which turn a
  // step opens, so attach the same meta here (scoped to the same playhead `upTo`), mirroring the route.
  const state = src.getState(upTo, sharedCorpus ? featureId : null);
  state.source = {
    mode: src.mode,
    describe: src.describe(),
    capabilities: [...src.capabilities],
    availableModes: [],
    note: null,
    correlation: src.correlationSummary?.(upTo) ?? null,
    correspondence: src.correspondenceSummary?.(upTo) ?? null,
    fidelity: null,
  };
  return { featureId, status, error, available: true, firstTs, lastTs, state };
}

/** Build the whole parallel view at wall-clock `tMs` (null = live), or null when no parallel run is
 *  active (no manifest). Every lane is folded to the SAME instant — that is the shared scrubber. */
export function buildParallelView(tMs: number | null): ParallelView {
  const m = readLaneManifest();
  if (!m) {
    // No fan-out manifest yet (planning, or before a lane is cut) — still ONE board. Return an empty
    // view so SprintTracks renders the planning pills with no feature rows, rather than a separate board.
    return { phase: "planning", cap: 1, startedAt: "", union: { startTs: null, endTs: null }, lanes: [] };
  }
  const lanes = m.lanes.map((l) => foldLaneAt(l.recordDir, l.featureId, l.status, tMs, l.error ?? null, l.sharedCorpus === true));
  const stamps = lanes
    .flatMap((l) => [l.firstTs, l.lastTs])
    .filter((s): s is string => !!s)
    .map((s) => Date.parse(s))
    .filter((n) => Number.isFinite(n));
  const union = {
    startTs: stamps.length ? new Date(Math.min(...stamps)).toISOString() : null,
    endTs: stamps.length ? new Date(Math.max(...stamps)).toISOString() : null,
  };
  return { phase: m.phase, cap: m.cap, startedAt: m.startedAt, union, lanes };
}

/** A lane's OWN events. A real lane's corpus is its own; a `sharedCorpus` lane (a serial sprint, every
 *  feature recording into the main `.consort`) keeps only the events that name its feature, so the
 *  consolidated sprint log shows each event ONCE, under the feature it belongs to. */
export function laneOwnEvents<E extends { metadata?: unknown; message?: unknown }>(
  lane: { featureId: string; sharedCorpus?: boolean },
  events: E[],
): E[] {
  return lane.sharedCorpus ? events.filter((e) => eventMentionsFeature(e, lane.featureId)) : events;
}

/** Whether an event belongs to `featureId` in a corpus several features share: its metadata names the
 *  feature, or its message names the feature's id. */
function eventMentionsFeature(e: { metadata?: unknown; message?: unknown }, featureId: string): boolean {
  const meta = (e.metadata ?? {}) as Record<string, unknown>;
  if (meta.feature_id === featureId || meta.feature === featureId) return true;
  return typeof e.message === "string" && e.message.includes(featureId);
}

/** The corpus to read a lane's TURNS from. A real lane reads its own mirrored corpus. A
 *  `sharedCorpus` lane (a headless serial sprint, whose recordDir is the main project's `.consort`)
 *  IS the main project, so its turns come from the main source, which reads a live-index turn's
 *  produced files (app code included) from the project at HEAD; the mirror reader cannot. */
export function laneTurnSource<S>(laneId: string | null, main: S): S | ReplaySource {
  const lane = laneMirror(laneId);
  return lane ? new ReplaySource(lane.recordDir, /* volatile */ true) : main;
}

/** The lane entry for `laneId` only when it is a REAL lane mirror (`.consort/lanes/<slug>`, its artifacts
 *  under `recorded-artifacts/`). A SHARED-corpus lane (a serial sprint: every lane records into the main
 *  `.consort`) and an unknown id return undefined: read the main project. The one place every lane-aware
 *  route asks "is this a mirror?", so none can read a shared lane as a mirror again. */
export function laneMirror(laneId: string | null): { featureId: string; recordDir: string } | undefined {
  if (!laneId) return undefined;
  const lane = readLaneManifest()?.lanes.find((l) => l.featureId === laneId);
  return lane && !lane.sharedCorpus ? lane : undefined;
}
