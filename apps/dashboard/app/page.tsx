"use client";

import { useEffect, useRef, useState } from "react";
import { useFoldedState } from "./useFoldedState";
import { Transport } from "./Transport";
import type { ActivityTimeline, ActivityLine, TimelineTurn } from "./AgentLogReplay";
import { WorkflowGraph } from "./WorkflowGraph";
import { LaneGraph } from "./LaneGraph";
import { DrilldownPanel, type DrilldownTarget, type DrilldownReveal } from "./DrilldownPanel";
import { BacklogPanel } from "./BacklogPanel";
import { FeatureStatusSection } from "./FeatureStatusSection";
import { StoryTestsLightbox } from "./StoryTestsLightbox";
import { OrchestratorLane } from "./OrchestratorLane";
import { SprintTracks, type ParallelView } from "./SprintTracks";
import { mergeLaneStatus, mergeLaneVitals, sharedLogEventKeeper } from "./sprint-status";
import { DriftBanner, SidePane, modeFromUrl } from "./board-parts";
import { ActivityDock } from "./ActivityDock";
import { useTheme } from "./useTheme";
import { pollSerially } from "./poll-serially";
import type { DashboardState, AgentLogEvent } from "@/lib/types";
import { RECENT_EVENT_TAIL } from "@/lib/reducer";
import { cardState, viewCtxOf } from "@/lib/card-inputs";
import { colorForRole, font, radius } from "@/lib/theme";
import { isOuterLoopStep } from "@/lib/topology";

// The usage UNIT shown for the run's compute: token counts (default) or dollar cost. Toggled by
// the header "usage:" control; drives both the run-vitals metric and the per-agent contribution bar.
type CostMode = "tokens" | "cost";

// Merge N parallel-lane timelines into ONE consolidated sprint timeline, ordered by WALL-CLOCK at the
// TURN level: each turn's lines stay contiguous (so the step panel's start/count still work), the
// turns interleave by `tsStart`, and every line + turn is tagged with its feature. Crossing a turn
// boundary on the scrubber therefore moves to the next chronological turn – which may be another
// feature, badged `[Fn]` – exactly the "follow the playhead's current turn" model.
function mergeLaneTimelines(perLane: { featureId: string; tl: ActivityTimeline }[]): ActivityTimeline {
  type Block = { tsStart: string | null; turn: TimelineTurn; lines: ActivityLine[] };
  const blocks: Block[] = [];
  for (const { featureId, tl } of perLane) {
    for (const t of tl.turns) {
      const lines = tl.lines.slice(t.startLine, t.startLine + t.lineCount).map((l) => ({ ...l, featureId }));
      blocks.push({ tsStart: t.tsStart, turn: { ...t, featureId }, lines });
    }
  }
  blocks.sort((a, b) => (Date.parse(a.tsStart ?? "") || 0) - (Date.parse(b.tsStart ?? "") || 0));
  const lines: ActivityLine[] = [];
  const turns: TimelineTurn[] = [];
  for (const b of blocks) {
    const startLine = lines.length;
    for (const l of b.lines) lines.push({ ...l, idx: lines.length });
    turns.push({ ...b.turn, startLine, lineCount: b.lines.length });
  }
  for (let i = 0; i < turns.length; i++) turns[i].tsEnd = turns[i + 1]?.tsStart ?? turns[i].tsStart;
  return { total: lines.length, lines, turns };
}

// Merge N lanes' raw event logs into ONE consolidated recent tail, each event tagged with its feature,
// filtered to the wall-clock playhead (events at or before it; all of them at the live edge) and cut to
// the recent tail – the shape the EventTicker renders, so the agent-log stream shows every feature's
// events interleaved, `[Fn]`-tagged, scrubbing with the one playhead. `recentTurns` is the aligned turn
// ordinal per event (from each lane's timeline, which pairs event→turn) – null where an event begins no
// turn – so the ticker shows the clickable `#N` that opens that lane's turn.
function mergeLaneEvents(
  laneEvents: { featureId: string; events: AgentLogEvent[] }[],
  laneTimelines: { featureId: string; tl: ActivityTimeline }[],
  playheadMs: number | null,
  featureFilter: string | null,
): { events: AgentLogEvent[]; recentTurns: (number | null)[] } {
  // Per feature: the turn-START event index → that turn's ordinal (the `#N` marker position). Only a
  // REAL recorded turn-start earns a `#N`: a segment with a `label` is that turn's OWN agent, whereas a
  // woven milestone (a test-strategist/deploy event folded into a neighbour's turn) has label=null and
  // carries the ENCLOSING turn's ordinal – tagging it would put `#6` on a test-strategist row while
  // `/api/turn/6` opens the enclosing navigator turn (the reported mismatch). First segment per ordinal.
  const ordByFeature = new Map<string, Map<number, number>>();
  for (const { featureId, tl } of laneTimelines) {
    const m = new Map<number, number>();
    const seen = new Set<number>();
    for (const t of tl.turns) {
      if (t.eventIndex == null || t.label == null || seen.has(t.ordinal)) continue;
      seen.add(t.ordinal);
      m.set(t.eventIndex, t.ordinal);
    }
    ordByFeature.set(featureId, m);
  }
  const all: { e: AgentLogEvent; ord: number | null }[] = [];
  // In a serial sprint every lane shares ONE event log, so each lane returns every feature's events. Keep
  // each event once, under the feature it belongs to: skip an event tagged with ANOTHER feature, and keep
  // an untagged one only the first time it is seen. (A real parallel lane's events carry its own feature,
  // so this is a no-op there.) The original index `i` is kept, so the `#N` turn markers still line up.
  const keep = sharedLogEventKeeper();
  for (const { featureId, events } of laneEvents) {
    if (featureFilter && featureId !== featureFilter) continue; // the feature-filter toggle
    const m = ordByFeature.get(featureId);
    events.forEach((e, i) => {
      if (!keep(featureId, e)) return;
      // An event tagged with no feature (sprint planning, the orchestrator's own beats) belongs to no
      // lane: show it unbadged and open its turn from the main corpus, never under whichever lane came first.
      const tagged = ((e.metadata ?? {}) as Record<string, unknown>).feature_id;
      const own = typeof tagged === "string" && tagged.length > 0 ? featureId : undefined;
      all.push({ e: { ...e, featureId: own } as AgentLogEvent, ord: own ? (m?.get(i) ?? null) : null });
    });
  }
  const scoped =
    playheadMs == null
      ? all
      : all.filter(({ e }) => {
          const t = Date.parse(e.timestamp);
          return !Number.isFinite(t) || t <= playheadMs;
        });
  scoped.sort((a, b) => (Date.parse(a.e.timestamp) || 0) - (Date.parse(b.e.timestamp) || 0));
  const tail = scoped.slice(-RECENT_EVENT_TAIL);
  return { events: tail.map((x) => x.e), recentTurns: tail.map((x) => x.ord) };
}

export default function Home() {
  // `at` drives time travel: null follows the live edge, a number pins the fold there.
  const [at, setAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(5);
  // Scrub granularity (the Transport toggle). "lines" (default) walks the flattened agent-log —
  // tool actions + every milestone event as finer steps, turns as checkpoints — the readable view.
  // "events" walks the RAW event log, one position per recorded event with NO exceptions, so a run
  // can be replayed event-by-event end to end. Both drive the SAME board fold; the toggle only
  // changes which index the scrubber steps.
  const [granularity, setGranularity] = useState<"events" | "lines">("lines");
  // The flattened agent-log timeline (per-turn tool actions + reasoning). The ONE event scrubber picks
  // the active turn; the event-log pane shows THAT turn's lines (see activeTurn below). No separate
  // line scrubber — the event playhead is the single control.
  const [timeline, setTimeline] = useState<ActivityTimeline | null>(null);
  // The ONE playhead the transport scrubs: a position in the flattened agent-step timeline. The
  // board's event playhead (`at`) follows — it's set to the active turn's eventIndex as the line
  // playhead crosses turns — so the single scrubber moves both the step panel and the board.
  const [lineAt, setLineAt] = useState(0);
  // True while the line playhead is pinned to the newest step (the live edge). A manual scrub BACK
  // drops it; scrubbing to the end restores it. Lets the timeline poll auto-advance only when the
  // user is following live, not when they've scrubbed back to review.
  const followLineEdge = useRef(true);
  // null = let the server pick. Otherwise an explicit choice, from the mode switch or from
  // `?mode=` on the page URL — the latter so a replay board is linkable and screenshottable,
  // which is how this gap was noticed: driving the page with ?mode=replay silently showed live.
  // Read once as the initial value rather than kept in sync, since the switch owns it after.
  // Lazy initializer, so `window` is touched on first render rather than at module import.
  const [mode, setMode] = useState<"live" | "replay" | null>(() =>
    typeof window === "undefined" ? null : modeFromUrl(window.location.search),
  );

  // The pinned feature (FeatureSwitcher). Null follows the playhead's own feature. A FILTER,
  // not a seek: pinning never moves `at`, so the transport stays put and the pin just re-scopes
  // which feature the board shows.
  const [pinned, setPinned] = useState<string | null>(null);

  // The board folds to the scrubber in REAL TIME: at the live edge this is the server `/api/state`
  // fold; when scrubbed (`at !== null`) it folds the raw event log on the CLIENT each render, so the
  // board moves WITH the agent-steps during a drag instead of only repainting when the drag stops.
  const { state, connected, lastUpdatedAt } = useFoldedState(1000, at, mode, pinned);

  // POLL the flattened agent-step timeline (not a one-shot) so a LIVE run's new turns/steps keep
  // appearing and the scrubber's total grows — otherwise the line scrubber freezes at the empty/stale
  // total it had at load. While following the live edge, the playhead tracks the newest step; once the
  // user scrubs back, `followLineEdge` is false and the playhead holds where they left it.
  // The lane feature ids of the active parallel fan-out (stable key for the effect below). When
  // present, the timeline is the CONSOLIDATED merge of the lanes' timelines (feature-tagged); else the
  // single main corpus. Derived each render; the join is the effect's dependency so it only re-subscribes
  // when the lane set changes, not on every poll.
  const parallelKey = state?.parallel?.lanes.map((l) => l.featureId).join(",") ?? "";
  useEffect(() => {
    let alive = true;
    const accept = (t: ActivityTimeline) => {
      if (!alive) return;
      setTimeline((prev) => (prev && prev.total === t.total && prev.lines.length === t.lines.length ? prev : t));
      if (followLineEdge.current) setLineAt(t.total); // pinned to the newest step
    };
    const pull = () => {
      const features = parallelKey ? parallelKey.split(",") : [];
      if (features.length > 0) {
        // Consolidated sprint log: fetch each lane's timeline and merge by wall-clock (mergeLaneTimelines),
        // so the event steps show every feature's agents interleaved, each badged with its feature.
        return Promise.all(
          features.map((f) =>
            fetch(`/api/activity-timeline?lane=${encodeURIComponent(f)}`)
              .then((r) => r.json())
              .then((d: { available?: boolean } & ActivityTimeline) => ({ featureId: f, d })),
          ),
        )
          .then((results) => {
            if (!alive) return;
            const perLane = results.filter((r) => r.d?.available).map((r) => ({ featureId: r.featureId, tl: r.d as ActivityTimeline }));
            setLaneTimelines(perLane); // kept raw too, for the event-log's per-lane event→turn ordinals
            if (perLane.length > 0) accept(mergeLaneTimelines(perLane));
          })
          .catch(() => {
            /* best-effort */
          });
      }
      setLaneTimelines((prev) => (prev.length === 0 ? prev : [])); // non-parallel: no per-lane timelines
      const q = mode ? `?mode=${mode}` : "";
      return fetch(`/api/activity-timeline${q}`)
        .then((r) => r.json())
        .then((d: { available?: boolean } & ActivityTimeline) => {
          if (!alive) return;
          if (d.available) {
            // Only swap the timeline object when it ACTUALLY GREW/CHANGED (see accept): a fresh reference
            // re-renders the whole board, pure jank while scrubbing a static run; a LIVE run still updates.
            accept(d);
          } else {
            setTimeline((prev) => (prev === null ? prev : null));
          }
        })
        .catch(() => {
          /* best-effort */
        });
    };
    const stop = pollSerially(pull, 2000);
    return () => {
      alive = false;
      stop();
    };
  }, [mode, parallelKey]);

  // Each lane's raw event log, for the CONSOLIDATED agent-log stream (merged + feature-tagged below).
  // Polled only during a fan-out (keyed on the lane set); empty otherwise, so a non-parallel project's
  // event log is the single-corpus stream exactly as before.
  const [laneEvents, setLaneEvents] = useState<{ featureId: string; events: AgentLogEvent[] }[]>([]);
  // The raw per-lane timelines (kept alongside the merged one), so the consolidated event log can map
  // each event to its lane turn ordinal for the clickable `#N`.
  const [laneTimelines, setLaneTimelines] = useState<{ featureId: string; tl: ActivityTimeline }[]>([]);
  // The consolidated event log's feature filter: null = All (every lane interleaved), else show only
  // that feature's events. The chip row lives in the dock's event log (EventTicker).
  const [logFeatureFilter, setLogFeatureFilter] = useState<string | null>(null);
  // Reset the filter if the fan-out's lane set changes, so a filter on a feature that left can't leave
  // the log stuck empty.
  useEffect(() => {
    setLogFeatureFilter(null);
  }, [parallelKey]);
  useEffect(() => {
    const features = parallelKey ? parallelKey.split(",") : [];
    if (features.length === 0) {
      setLaneEvents((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let alive = true;
    const pull = () =>
      Promise.all(
        features.map((f) =>
          fetch(`/api/events?lane=${encodeURIComponent(f)}`)
            .then((r) => r.json())
            .then((d: { events?: AgentLogEvent[] }) => ({ featureId: f, events: d?.events ?? [] })),
        ),
      )
        .then((res) => {
          if (alive) setLaneEvents(res);
        })
        .catch(() => {
          /* best-effort */
        });
    const stop = pollSerially(pull, 2000);
    return () => {
      alive = false;
      stop();
    };
  }, [parallelKey]);

  const [costMode, setCostMode] = useState<CostMode>("tokens");
  // The ONE open drill-down, if any. Null = closed. A tagged union over the three things a click
  // can open — a recorded turn (transcript + files), a live artifact (one file at HEAD), or a
  // lifecycle step's deliverables — so there is one open-state and one panel instead of three. All
  // are mutually exclusive now: opening any closes the others, which is the "one surface" the merge
  // was missing (before, a step panel and a turn panel could be open at once, in two places).
  const [drilldown, setDrilldown] = useState<DrilldownTarget | null>(null);
  // When the open drill-down targets a parallel LANE's corpus (opened from the consolidated event log's
  // `#N`), this names that feature so the panel reads `?lane=`; null for a main-corpus drill-down.
  const [drilldownLane, setDrilldownLane] = useState<string | null>(null);
  // The test-list rail (right side) + the test selected within it, lifted here so the bottom dock can
  // render that test's table capture. The dock's height is resizable (drag its top edge).
  const [openStory, setOpenStory] = useState<{ feature: string; story: string } | null>(null);
  const [selectedTestId, setSelectedTestId] = useState<string | null>(null);
  const [dockHeight, setDockHeight] = useState(320);
  // The drawer is ALWAYS mounted (offscreen when closed) so it can slide in on transform, matching
  // the reference dashboard's `#panel` → `.open`. `shownTarget` trails `drilldown` so the panel's
  // content stays rendered THROUGH the slide-out animation instead of vanishing the instant it's
  // closed — it only clears when a new target replaces it.
  const [shownTarget, setShownTarget] = useState<DrilldownTarget | null>(null);
  useEffect(() => {
    if (drilldown) setShownTarget(drilldown);
  }, [drilldown]);
  // The event-log pane (right side) is collapsible: open = shares space with the board (the main
  // column flexes narrower), collapsed = a slim rail so the board reclaims the width. Never an
  // overlay — it's a flex sibling of the board, not a floating layer.
  const [logOpen, setLogOpen] = useState(true);
  // The planning backlog is the LEFT-side collapsible pull-out (mirrors the event log on the right).
  // Default collapsed — it's reference material you pull out when planning, not always-on like the log.
  const [backlogOpen, setBacklogOpen] = useState(false);
  // The single panel is a FIXED right-side drawer (see its render below), so it's already in the
  // viewport wherever you are — clicking a lifecycle node up top or a ticker row far down both
  // answer in place, next to what you clicked. No scroll-into-view: that used to yank the page to a
  // panel docked under the event stream, which is exactly the awkward jump we're removing.

  // Scrubbing closes a turn/artifact drill-down, but NOT a step one.
  //
  // A turn/artifact panel is a window onto a MOMENT in the run, so it must obey the reducer's rule
  // "a scrubbed-back board cannot leak state from the future". Left open across a scrub it broke
  // exactly that: with turn 113 open, dragging to event 40 left the header reading "viewing event
  // 40 of 421" while the panel still showed turn 113's prompt and its 12 produced files. Closing on
  // ANY scrub rather than only when out of range: "still in range" is decidable only from the
  // recentTurns pairings, empty at many playheads, so the precise rule would sometimes hide a
  // turn legitimately in the past. Reopening is one click from a ticker row, offered only when honest.
  //
  // A STEP target is timeline-INDEPENDENT — a recorded deliverable is the same at every playhead —
  // so it deliberately survives a scrub, preserving StepOutputsPanel's old behavior now that the
  // three panels share one open-state.
  const scrubTo = (next: number | null) => {
    setAt(next);
    setDrilldown((cur) => (cur && cur.kind === "step" ? cur : null));
    setDrilldownLane(null); // a scrubbed-closed turn drops its lane scope too
  };
  // Gate on the CAPABILITY, not on `mode === "replay"`, so a future source with a turns corpus
  // gets the panel for free and a replay source that somehow lacks one doesn't offer dead rows. In a
  // fan-out the MAIN corpus is empty (no transcripts), but the LANE mirrors each have a turns corpus,
  // so the consolidated event log IS drillable – `parallelKey` lifts the gate for the merged stream.
  const canDrillDown = (state?.source?.capabilities.includes("transcripts") ?? false) || !!parallelKey;
  // Gate on the capability, not the mode: both live and replay declare planningBacklog, and a
  // future source that has planning artifacts gets the panel for free.
  const canShowBacklog = state?.source?.capabilities.includes("planningBacklog") ?? false;
  // Live's shallower drill-down: HEAD content for an artifact.written path. Only offered when the
  // source can't do the richer turn panel — otherwise a replay board would show both affordances.
  const canOpenArtifact = !canDrillDown && (state?.source?.capabilities.includes("artifactContent") ?? false);
  // The single scrubber scrubs agent-STEP lines; the board's event playhead `at` follows the turn the
  // current line is in (its recorded eventIndex) so the board reflects the active turn. At the end,
  // `at` = null (follow live). Within one turn the eventIndex is constant, so the board only re-folds
  // when the line playhead crosses into the next turn — the steps in between just reveal.
  const lineToEventAt = (n: number): number | null => {
    if (!timeline || n >= timeline.total) return null;
    const idx = n - 1;
    // Each line carries the event-log index it maps to (an event line → that event; a tool-step → its
    // turn's event). Fold EXACTLY there so scrubbing onto a stage line (Verify, Green, a gate, a
    // deploy) moves the board precisely onto that event and lights it. Carry back over any line
    // without an index so a gap holds the board rather than snapping it to the live edge. +1 because
    // fold's `upTo` is EXCLUSIVE — the slice must INCLUDE the mapped event.
    for (let i = Math.min(idx, timeline.lines.length - 1); i >= 0; i--) {
      const ev = timeline.lines[i]?.eventIndex;
      if (ev != null) return ev + 1;
    }
    return null;
  };
  const onLineChange = (n: number) => {
    setLineAt(n);
    // At/after the end → follow the live edge (poll auto-advances); scrubbed back → hold here.
    followLineEdge.current = timeline ? n >= timeline.total : true;
    setAt(lineToEventAt(n));
  };
  // Clock readout for the scrubber. The scrubber walks the ONE unified timeline (event lines + agent
  // activity lines together), so the clock must read the time at that line. `topology.atTimestamp` is
  // EVENT-granular and snaps to the live edge whenever a line maps to no event (lineToEventAt → null),
  // so using it makes the clock show only the latest turn's time, never the scrubbed position's. Read
  // the line's OWN time instead: lines carry a `tsLine` only where the log stamped one (event lines /
  // turn boundaries), so carry BACK to the nearest earlier stamped line (within a turn that's the
  // turn's event time; it advances as the playhead crosses into later turns), falling back to the
  // containing turn's start.
  const lineTimestamp = (n: number): string | null => {
    if (!timeline) return null;
    const idx = Math.min(Math.max(n - 1, 0), timeline.lines.length - 1);
    for (let i = idx; i >= 0; i--) {
      const ts = timeline.lines[i]?.tsLine;
      if (ts) return ts;
    }
    const turn = timeline.turns.find((t) => n >= t.startLine && n < t.startLine + t.lineCount);
    return turn?.tsStart ?? timeline.turns[0]?.tsStart ?? null;
  };
  // The MAIN transport's wall-clock at the playhead (null while following the live edge). ONE
  // definition, shared by the SprintTracks board, the Status rollup's lane fold, and the dock clock.
  const playheadTs = timeline && lineAt < timeline.total ? lineTimestamp(lineAt) : null;

  // ONE source for the parallel lane fold – the SprintTracks board AND the left-pane Status rollup read
  // it, so the two never disagree about where each lane is. `live` polls the edge (roster + latest
  // positions); `scrubbed` re-folds at the main playhead instant. Resolve to scrubbed when the board is
  // scrubbed back, else live. Gated on a parallel run (a lane manifest), so a plain project never polls.
  // ONE board for every run: always fold the parallel view (serial/planning = an empty/one-lane view).
  const [parallelLive, setParallelLive] = useState<ParallelView | null>(null);
  const [parallelScrubbed, setParallelScrubbed] = useState<ParallelView | null>(null);
  useEffect(() => {
    let alive = true;
    const pull = () =>
      fetch("/api/parallel")
        .then((r) => r.json())
        .then((v: ParallelView | null) => {
          if (alive) setParallelLive(v);
        })
        .catch(() => {});
    const stop = pollSerially(pull, 1500);
    return () => {
      alive = false;
      stop();
    };
  }, []);
  useEffect(() => {
    if (!playheadTs) {
      setParallelScrubbed(null);
      return;
    }
    let alive = true;
    fetch(`/api/parallel?at=${encodeURIComponent(playheadTs)}`)
      .then((r) => r.json())
      .then((v: ParallelView | null) => {
        if (alive) setParallelScrubbed(v);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [playheadTs]);
  const parallelView = (playheadTs ? parallelScrubbed ?? parallelLive : parallelLive) ?? {
    phase: "planning",
    cap: 1,
    startedAt: "",
    union: { startTs: null, endTs: null },
    lanes: [],
  };
  // When the open story's feature is a parallel LANE, its authored tests + table captures live in the
  // lane's mirrored corpus, not the main project – so the story-tests / story-tables reads must target
  // that lane. Null for a main-corpus story (the reads stay on the project `.consort/`).
  const openStoryLane =
    openStory && parallelView?.lanes.some((l) => l.featureId === openStory.feature) ? openStory.feature : null;
  // The test the dock table shows: the pinned one (a clicked bubble) OR — when nothing is pinned —
  // the test ACTIVE at the playhead, so scrubbing auto-follows the table through each test without a
  // re-click. "Active" = the latest revealed `test` line, SCOPED to the open story's feature+story
  // (test ids recur per story/feature, so an unscoped pick would jump to another story's same id).
  const activeTestAtPlayhead = (() => {
    if (!timeline || !openStory) return null;
    let id: string | null = null;
    for (const l of timeline.lines) {
      if (l.kind !== "test" || !l.testId || l.idx >= lineAt) continue;
      if ((l.storyId ?? "") !== (openStory.story ?? "") || (l.featureId ?? "") !== (openStory.feature ?? "")) continue;
      id = l.testId;
    }
    return id;
  })();
  const effectiveTestId = selectedTestId ?? activeTestAtPlayhead;
  // Has the scrubber reached the dock test's step? The table must stay empty until the playhead
  // arrives at it — a wall-clock gate can't tell verify tests apart (they share ~one instant), so
  // gate on the test's OWN latest line being revealed, the same model that lights the bubble. Scoped
  // by feature+story (ids recur). No per-test line in this corpus (or a test that never ran) → not
  // gated (show at HEAD). The auto-followed active test is reached by construction.
  const effectiveTestReached = (() => {
    if (!timeline || !effectiveTestId || !openStory) return true;
    const idxs = timeline.lines
      .filter(
        (l) =>
          l.kind === "test" &&
          l.testId === effectiveTestId &&
          (l.storyId ?? "") === (openStory.story ?? "") &&
          (l.featureId ?? "") === (openStory.feature ?? ""),
      )
      .map((l) => l.idx);
    if (idxs.length === 0) return true;
    return Math.max(...idxs) < lineAt;
  })();
  // Step-output drill-down on the WorkflowGraph. Capability-gated like the others, so a source
  // without recorded deliverables simply renders non-clickable nodes.
  const canShowStepOutputs = state?.source?.capabilities.includes("stepOutputs") ?? false;
  // Opening a lane STEP's drill-down: the LATEST turn credited to THAT step within the scrubber
  // window (a role spans several steps — navigator does red/review/assess/reflect — so this opens
  // the step you clicked, not the role's latest turn overall). Resolvable within RECENT_EVENT_TAIL.
  // When the step owns no turn in the window — an EARLY step viewed from a late playhead, e.g. the
  // product-owner's intake/author-requests turns (ordinals 0/3/13) seen from the live edge, well
  // outside the tail — fall back to the role's latest turn (latestTurnByRole is whole-corpus, so it
  // still finds it). For a single-purpose role like the product-owner that IS the step's turn; only
  // a multi-step role clicked far out of window can land on a sibling step, which still beats a
  // blank shell. Last resort is the ROLE shell (its lifecycle-step deliverables).
  // Resolve a lane card to ITS OWN step's turn, WHOLE-CORPUS (not just the recent-events window) and
  // precise to the round's story — via the server-aligned `latestTurnByStep` ("<step>|<story>"). This
  // replaces the old window resolver + whole-corpus `latestTurnByRole` fallback, which was role-keyed and
  // story-blind: it bled a sibling step/round (S3's ux card showed S2's ux turn), AND it could not reach
  // a turn that scrolled out of the window (the #0 breakdown, or an early story's spec from a late
  // playhead). An OUTER-LOOP step (the "break into stories" breakdown) is per-feature + story-less, so it
  // keys under `<step>|`; an inner-loop step keys under `<step>|<active story>`. With no active story (a
  // completed run at the live edge) an inner step falls back to its LATEST round's turn.
  const stepTurnOrdinal = (stepId: string): number | undefined => {
    if (!state) return undefined;
    const map = state.source?.correlation?.latestTurnByStep ?? {};
    const outer = isOuterLoopStep(stepId);
    const activeStory = outer ? null : state.stories?.find((s) => s.active)?.id ?? null;
    if (outer || activeStory != null) return map[`${stepId}|${activeStory ?? ""}`];
    // No active story (completed run): the step's latest reached turn across any story.
    let best: number | undefined;
    for (const [k, ord] of Object.entries(map)) {
      if (k.startsWith(`${stepId}|`) && (best === undefined || ord > best)) best = ord;
    }
    return best;
  };

  const onOpenRole = (role: string, stepId: string) => {
    if (!state) return;
    const ord = canDrillDown ? stepTurnOrdinal(stepId) : undefined;
    // Tag the target with the originating topology step so the panel can be frontier-gated (see
    // revealFor): the step id survives even when it resolves to a turn ordinal.
    const target: DrilldownTarget = ord != null ? { kind: "turn", ord, fromStep: stepId } : { kind: "role", role, fromStep: stepId };
    // TOGGLE, mirroring the workflow-graph nodes: clicking the SAME card whose panel is already open
    // slides it back out. Same target = the same turn ordinal, or the same role's shell.
    setDrilldown((cur) => {
      const same =
        cur != null &&
        ((target.kind === "turn" && cur.kind === "turn" && cur.ord === target.ord) ||
          (target.kind === "role" && cur.kind === "role" && cur.role === target.role));
      return same ? null : target;
    });
  };

  // Frontier reveal for a topology card click, by the pass-scoped TRAVERSAL (what the DAG actually
  // followed this iteration), recomputed from the current playhead so a cell flips as the run — or
  // the scrubber — advances:
  //   the playhead's lit step            -> "prompt-only" (prompt only, until it completes)
  //   traversed earlier THIS pass        -> "full"
  //   not traversed this pass            -> "none" (uninvoked), even if it ran in a PRIOR loop
  // `reachedThisPass` resets at the loop's first-step re-entry (b-refactor→b-red / a new story), so
  // at the start of a new cycle every later node reads "none" — nothing stale shown ahead. A
  // non-topology open (no fromStep) is never gated.
  // The playhead's lit step → "prompt-only" (until it completes). Otherwise "full" iff this step has a
  // turn for the round in view (same whole-corpus, step+story resolver as onOpenRole, so they agree) —
  // else "none" (the "hasn't run at the current position" body): a step not reached at the playhead, OR
  // reached this round but a no-turn projection / skipped role. Never a sibling step's or round's turn.
  const revealFor = (t: DrilldownTarget | null): DrilldownReveal => {
    const stepId = t && (t.kind === "turn" || t.kind === "role") ? t.fromStep : undefined;
    if (!stepId || !state) return "full";
    if (state.topology.laneCurrent?.step === stepId) return "prompt-only";
    return stepTurnOrdinal(stepId) != null ? "full" : "none";
  };

  // A drill-down is "dock-origin" when it was opened from the bottom event-log (a turn/artifact #N
  // with NO topology `fromStep` tag). Those rise in the bottom SHEET above the dock — co-located with
  // the #N you clicked. Everything else (a topology step/role, or a turn opened from a lane card) is
  // "board-origin" and opens in the right-edge DRAWER, so the sheet never rises over the topology you
  // just clicked in (and you can keep selecting other lane turns while it's open).
  const isDockOrigin = (t: DrilldownTarget | null): boolean =>
    !!t && (t.kind === "turn" || t.kind === "artifact") && !(t.kind === "turn" && t.fromStep);

  // Prev/next turn stepping from inside the panel: re-target the drill-down to the adjacent turn
  // ordinal (preserving `fromStep`, so the panel stays in the SAME surface). Does NOT touch the
  // playhead — stepping inspects turns without rewinding the board (and so can't trip scrubTo's close).
  // The order follows the EVENT LOG, not the activity-timeline (which is segmented by actor/topology):
  // the distinct turn ordinals in `correlation.recentTurns` (aligned to the event stream, oldest→
  // newest), so ◀/▶ walk turns in the exact order the event log lists them — the surface the #N was
  // clicked in. Deduped in event order; NOT sorted by ordinal (which would reimpose a non-log order).
  const turnOrds = (() => {
    const seen = new Set<number>();
    const out: number[] = [];
    // When the open drill-down is a LANE turn (opened from the consolidated log), ◀/▶ must walk THAT
    // lane's recorded turns (its real turn-starts, in order) – the main corpus is empty in a fan-out,
    // so its `recentTurns` is empty and the arrows would no-op. Otherwise walk the main stream.
    if (drilldownLane) {
      const tl = laneTimelines.find((l) => l.featureId === drilldownLane)?.tl;
      for (const t of tl?.turns ?? []) {
        if (t.label != null && !seen.has(t.ordinal)) {
          seen.add(t.ordinal);
          out.push(t.ordinal);
        }
      }
      return out;
    }
    for (const ord of state?.source?.correlation?.recentTurns ?? []) {
      if (typeof ord === "number" && !seen.has(ord)) {
        seen.add(ord);
        out.push(ord);
      }
    }
    return out;
  })();
  const stepTurn = (delta: number) =>
    setDrilldown((cur) => {
      if (!cur || cur.kind !== "turn") return cur;
      const i = turnOrds.indexOf(cur.ord);
      const ni = i + delta;
      if (i < 0 || ni < 0 || ni >= turnOrds.length) return cur;
      return { ...cur, ord: turnOrds[ni] };
    });
  const turnBounds = (t: DrilldownTarget | null): { hasPrev: boolean; hasNext: boolean } => {
    if (!t || t.kind !== "turn") return { hasPrev: false, hasNext: false };
    const i = turnOrds.indexOf(t.ord);
    return { hasPrev: i > 0, hasNext: i >= 0 && i < turnOrds.length - 1 };
  };
  // Which surface each drill-down belongs to. `shownTarget` (trailing) drives the rendered content so
  // it stays up through the slide-out; `drilldown` (live) drives whether the surface is open.
  const sheetTarget = isDockOrigin(shownTarget) ? shownTarget : null; // bottom sheet (dock #N)
  const drawerTarget = shownTarget && !isDockOrigin(shownTarget) ? shownTarget : null; // right drawer (topology)
  const sheetOpen = drilldown !== null && isDockOrigin(drilldown);
  const drawerOpen = drilldown !== null && !isDockOrigin(drilldown);

  return (
    <main style={{ minHeight: "100vh", background: "var(--surface-page)", padding: `24px 28px ${dockHeight + 82}px`, fontFamily: font.sans }}>
      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        @keyframes softpulse { 0%,100% { box-shadow: 0 0 0 0 rgba(0,0,0,0); } 50% { box-shadow: 0 0 18px 2px currentColor; opacity: 0.92; } }
        /* A pure-opacity flash for the active lane-header dot — box-shadow glows get clipped by the
           lane card's overflow:hidden, but opacity is never clipped, so the light actually blinks. */
        @keyframes lightflash { 0%,100% { opacity: 1; } 50% { opacity: 0.25; } }
        /* SVG elements ignore box-shadow, so the lane-step cards pulse via an animatable drop-shadow
           (glows in currentColor). Stacked drop-shadows at the peak make the glow read strongly; it
           is the ONLY cue for the active step, so it must be unmistakable. Visible on SVG. */
        @keyframes glowpulse {
          0%,100% { filter: drop-shadow(0 0 1px currentColor); }
          50% { filter: drop-shadow(0 0 3px currentColor) drop-shadow(0 0 5px currentColor); }
        }
      `}</style>

      <Header
        state={state ? cardState(state, "header", viewCtxOf(state)) : null}
        connected={connected}
        lastUpdatedAt={lastUpdatedAt}
        costMode={costMode}
        setCostMode={setCostMode}
        onMode={(m) => {
          // Switching source resets the playhead: an event index means nothing across two
          // different runs, and carrying it over would silently show a corpus at a live run's
          // position. Stop playback too, so the board doesn't start scrubbing a new source.
          setAt(null);
          setPlaying(false);
          // ...and close any open drill-down: a turn ordinal / artifact path / recorded step
          // deliverable is all as source-specific as an event index.
          setDrilldown(null);
          setDrilldownLane(null);
          // ...and drop any feature pin: a feature id is as run-specific as an event index, so
          // carrying F1 from a live run onto a replay corpus would pin nothing (or the wrong
          // thing). The fold would drop a stale id anyway; clearing it keeps the control honest.
          setPinned(null);
          setMode(m);
        }}
      />

      {!state ? (
        <Placeholder message="Connecting to /api/state…" />
      ) : !state.ok ? (
        <Placeholder message={state.error || "No Consort run found."} error />
      ) : (
        <>
          {/* Three-column flex row: the planning-backlog pull-out (left), the board (centre, flex:1),
              and the event-log pane (right). Both side panes are collapsible flex siblings — never
              overlays — so opening either makes the board share horizontal space. `stretch` runs
              each pane the full length of the board column. */}
          <div style={{ display: "flex", alignItems: "stretch" }}>
            {canShowBacklog ? (
              <SidePane side="left" title="Backlog · planning · status" width={360} open={backlogOpen} onToggle={() => setBacklogOpen((o) => !o)}>
                <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "10px 12px", display: "flex", flexDirection: "column", gap: 18 }}>
                  <BacklogPanel mode={state.source?.mode ?? null} />
                  {/* Status rollup — folded board state (features + their stories), separated from the
                      static planning sections above by a divider. Also the feature SELECTOR: pin the
                      board to a feature (or follow the run) from here — moved off the header. */}
                  <div style={{ borderTop: `1px solid var(--border-default)`, paddingTop: 16 }}>
                    <FeatureStatusSection
                      state={mergeLaneStatus(cardState(state, "featureStatusSection", viewCtxOf(state)), parallelView)}
                      pinned={pinned}
                      onPin={setPinned}
                      openStory={openStory}
                      onOpenStory={(feature, story) => {
                        setOpenStory({ feature, story });
                        setSelectedTestId(null);
                      }}
                    />
                  </div>
                </div>
              </SidePane>
            ) : null}
            <div style={{ flex: 1, minWidth: 0 }}>
          {state.waiting ? <WaitingBanner waiting={state.waiting} /> : null}
          <DriftBanner correlation={state.source?.correlation ?? null} />
          {/* The scrum-master / orchestrator coordination status — its latest dispatch + recent gate
              activity — replacing the old fidelity ("not recording") banner. */}
          {/* Two-card row in a fixed 2-column space: the orchestrator (left) and the run vitals —
              active tests + completed stories + turns (right). Grid stretch keeps both cards level. */}
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.5fr) minmax(0, 1fr)", gap: 12, marginBottom: 12 }}>
            <OrchestratorLane
              state={cardState(state, "orchestrator", viewCtxOf(state))}
              lanes={parallelView ? parallelView.lanes.map((l) => ({ featureId: l.featureId, status: l.status, state: l.state, error: l.error })) : undefined}
            />
            {(() => {
              // The run-vitals card consumes ONE `vitals` projection (BuildLane + the inline metrics +
              // the mount's lane test), so the whole card gets its data through the map. For a sprint
              // the run's tests/stories/turns/tokens live in the lanes (the main state is empty, which
              // read as "feature-status not responding"), so merge the lanes' vitals in first.
              const v = cardState(mergeLaneVitals(state, parallelView), "vitals", viewCtxOf(state));
              return (
            <div style={{ background: "var(--surface-card)", borderRadius: radius.card, padding: "16px 20px", border: `1px solid var(--border-default)`, display: "flex", flexDirection: "column", gap: 16, justifyContent: "center", containerType: "inline-size", minWidth: 0 }}>
              {/* Active tests (red vs green) — the run's live test health. */}
              <BuildLane state={v} active={v.lane === "build"} complete={v.lane === "complete"} />
              {/* Completed · Turns · Tokens vitals. The row wraps + each metric shrinks (minWidth:0),
                  and the fonts are container-reactive (cqi off the card above) so they never spill out
                  of the card when the window narrows. */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: "clamp(8px, 2cqi, 28px)", borderTop: `1px solid var(--border-default)`, paddingTop: 12, minWidth: 0 }}>
                <Metric label="Completed" value={`${v.progress.storiesDone}/${v.progress.storiesTotal}`} />
                <Metric label="Turns" value={`${v.agents.reduce((sum, a) => sum + a.turns, 0)}`} />
                {/* Compute usage next to turns: token count (default) or $ cost, per the usage toggle. */}
                <Metric label={costMode === "cost" ? "Cost" : "Tokens"} value={costMode === "cost" ? `$${v.totalCost.toFixed(2)}` : fmtTokens(v.totalTokens)} />
              </div>
            </div>
              );
            })()}
          </div>

          {/* Agent steps is a first-class section at the top of the event-log pane (AgentLogReplay in
              LogPane): the ONE active turn's steps, revealed line-by-line with the scrubber. The
              driver-only ticker was removed. */}

          {/* Per-agent contribution bar — tokens (default) or $ cost, matching the usage toggle. */}
          <div style={{ background: "var(--surface-card)", border: `1px solid var(--border-default)`, borderRadius: radius.card, padding: "12px 16px", marginBottom: 12 }}>
            <CostBar state={cardState(mergeLaneVitals(state, parallelView), "costBar", viewCtxOf(state))} mode={costMode} />
          </div>

          {/* THE feature-development board: one track per feature (1..N), driven by the MAIN
              transport's playhead – no separate scrubber. The tracks ARE the view; a focused track
              expands into that feature's full lifecycle + inter-agent detail. When the run emits a lane
              manifest (`state.parallel` – a sprint / fan-out, and eventually EVERY drive once serial
              routes through cap-1 lanes), the tracks replace the single-feature graphs entirely. A lone
              pre-migration drive with no manifest still shows the single-feature board below. */}
          {/* ONE board, always – the by-feature SprintTracks. Serial/planning is the same board with
              an empty/one-lane view (planning shown as pills; feature rows fill in). No serial variant. */}
          <SprintTracks
            view={parallelView}
            playheadTs={playheadTs}
            pinned={pinned}
            onFocus={setPinned}
            mainState={state}
            onOpenRole={onOpenRole}
          />

          {/* Planning / backlog moved to the LEFT-side pull-out pane (see the flex row above). */}
          {/* The "Current State" role-card grid was removed: the lanes + lifecycle graph already show
              each role's activity, and a role's turn opens from the lane's role-bearing steps. */}
          {/* The bottom "Open issues" section was removed as redundant with the Orchestrator status
              card, which now folds the top blocker's source/reason/resolver in on an escalation. */}
            </div>
            {/* The test-list RAIL (bubbles) is a FLEX SIBLING of the board — opening it NARROWS the
                board and re-flows the centre rather than overlaying the topology, exactly like the old
                event-log pane did. The selected test's table capture renders in the bottom dock. Its
                width matches the left Backlog/planning/status pane so the two side columns read as a pair. */}
            {openStory
              ? (() => {
                  // The live run's feature (the ONE run position) vs the story being viewed. When they
                  // differ (pinned / scrubbed / a past feature), the lightbox hard-labels its live-only
                  // bits — the lakebase-branch chip and live pass/fail — as the LIVE run's, not this story's.
                  const liveFeature = state.runPosition.feature;
                  const viewedIsLive = state.atLive && openStory.feature === liveFeature;
                  // Has the viewed story's feature shipped as of the playhead? `features[].done` is folded
                  // to the playhead (set by the workflow/shipped events in the slice), so scrubbing before
                  // the ship clears it. Drives the "shipped" chip + the done reading of the test panel
                  // (a shipped story trusts the authoritative per-story list, not the lossy test.result trail).
                  const featureShipped = state.features.find((f) => f.id === openStory.feature)?.done ?? false;
                  return (
                    <StoryTestsLightbox
                      feature={openStory.feature}
                      story={openStory.story}
                      lane={openStoryLane}
                      liveFeature={liveFeature}
                      viewedIsLive={viewedIsLive}
                      featureShipped={featureShipped}
                      mode={state.source?.mode ?? null}
                      atLive={state.atLive}
                      atEventIndex={state.atEventIndex}
                      timeline={timeline}
                      lineAt={lineAt}
                      state={state}
                      selectedTestId={selectedTestId}
                      onSelectTest={setSelectedTestId}
                      onClose={() => {
                        setOpenStory(null);
                        setSelectedTestId(null);
                      }}
                    />
                  );
                })()
              : null}
          </div>
          {/* The ONE drill-down surface: whatever you clicked — a ticker row (turn or artifact) or
              a WorkflowGraph node (step) — opens here. It sits under the stream and scrolls itself
              into view (see the effect above) so a graph click up top still lands somewhere visible.
              Pass the board's ACTUAL mode rather than assuming replay: the openers are gated on the
              right capability precisely so a future non-replay source with the data works, and a
              hardcoded mode would silently serve it the wrong source. `feature` is passed LIVE (not
              baked into a step target) so switching the FeatureSwitcher re-scopes an open step panel.

              No capability re-check here even though the render isn't gated on one: `drilldown` is
              only ever SET through the capability-gated openers above, and the sole capability-
              changing action — a mode switch — clears it (see onMode). So an open target's source
              can always still satisfy it. */}
          {/* BOARD-ORIGIN (topology) drill-downs — a FIXED right-edge drawer that slides in from the
              right, ending just above the play band. Topology clicks open HERE, not in the bottom
              sheet, so the inspector never rises over the lanes/workflow you just clicked — you can
              keep selecting other lane turns with it open. Parked offscreen at translateX(105%). */}
          <div
            aria-hidden={!drawerOpen}
            style={{
              position: "fixed",
              top: 0,
              right: 0,
              bottom: 72,
              zIndex: 60,
              width: "min(760px, 64vw)",
              background: "var(--surface-panel)",
              borderLeft: "1px solid var(--border-default)",
              boxShadow: "-12px 0 40px rgba(0,0,0,0.35)",
              transform: drawerOpen ? "translateX(0)" : "translateX(105%)",
              transition: "transform 0.28s ease",
              pointerEvents: drawerOpen ? "auto" : "none",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            {drawerTarget ? (
              <DrilldownPanel
                target={drawerTarget}
                mode={state.source?.mode ?? null}
                feature={state.feature ?? null}
                reveal={revealFor(drawerTarget)}
                onClose={() => setDrilldown(null)}
                onStepTurn={stepTurn}
                hasPrevTurn={turnBounds(drawerTarget).hasPrev}
                hasNextTurn={turnBounds(drawerTarget).hasNext}
              />
            ) : null}
          </div>

          {/* DOCK-ORIGIN (#N) drill-downs — a FIXED BOTTOM SHEET that RISES from the top edge of the
              live-activity dock. The #N you click lives in the dock (bottom), so the inspector opening
              upward from that same edge keeps the detail next to its anchor — and it clears the
              right-side test-list rail. Anchored at `bottom = transport + dock height` so it tracks
              the dock as it resizes; its right edge steps in when the rail is open. Parked, it must
              travel its FULL height PLUS the bottom offset to clear the viewport (a bottom-anchored
              sheet isn't hidden by translateY(100%) alone). The ✕ (and any scrub) closes it. */}
          <div
            aria-hidden={!sheetOpen}
            style={{
              position: "fixed",
              left: 28,
              right: openStory ? 360 + 16 + 28 : 28,
              bottom: 58 + dockHeight,
              zIndex: 60,
              height: "min(56vh, 620px)",
              maxHeight: `calc(100vh - ${58 + dockHeight + 92}px)`,
              background: "var(--surface-panel)",
              border: "1px solid var(--border-strong)",
              borderBottom: "none",
              borderRadius: "12px 12px 0 0",
              boxShadow: "0 -18px 48px rgba(0,0,0,0.42)",
              transform: sheetOpen ? "translateY(0)" : `translateY(calc(100% + ${58 + dockHeight}px))`,
              transition: "transform 0.28s ease",
              pointerEvents: sheetOpen ? "auto" : "none",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            {sheetTarget ? (
              <DrilldownPanel
                target={sheetTarget}
                mode={state.source?.mode ?? null}
                feature={state.feature ?? null}
                // The consolidated event log opens a LANE's turn here (swipe-up sheet), lane-scoped.
                lane={drilldownLane ?? undefined}
                reveal={revealFor(sheetTarget)}
                onClose={() => setDrilldown(null)}
                onStepTurn={stepTurn}
                hasPrevTurn={turnBounds(sheetTarget).hasPrev}
                hasNextTurn={turnBounds(sheetTarget).hasNext}
              />
            ) : null}
          </div>

          {/* The play band: an always-on transport pinned to the bottom of the page, full width,
              like the reference dashboard. Scrub + playback stay reachable no matter how far the
              board is scrolled; `<main>` carries matching bottom padding so nothing hides behind it. */}
          <div
            style={{
              position: "fixed",
              bottom: 0,
              left: 0,
              right: 0,
              zIndex: 40,
              background: "var(--surface-card)",
              borderTop: "1px solid var(--border-default)",
              padding: "8px 28px",
              boxShadow: "0 -4px 20px rgba(0,0,0,0.10)",
            }}
          >
            <Transport
              at={at}
              total={state.totalEventCount}
              onChange={scrubTo}
              playing={playing}
              onPlayingChange={setPlaying}
              speed={speed}
              onSpeedChange={setSpeed}
              atTimestamp={lineTimestamp(lineAt)}
              awaitingGate={state.focus.kind === "gate" && state.focus.status === "surfaced"}
              escalated={state.focus.kind === "escalation"}
              running={state.focus.kind === "step" && state.driveAlive}
              stopped={state.focus.kind === "step" && !state.driveAlive}
              replay={state.source?.mode === "replay"}
              granularity={granularity}
              onGranularityChange={setGranularity}
              lineTotal={timeline?.total ?? 0}
              lineAt={lineAt}
              onLineChange={onLineChange}
              checkpoints={timeline?.turns.map((t) => t.startLine) ?? []}
            />
          </div>
          {/* PROTOTYPE: live-activity bottom dock (event timeline + active-event steps side-by-side),
              pinned just above the transport so the board + left pane + test-list all stay visible. */}
          <ActivityDock
            // In a fan-out, the agent-log stream is the CONSOLIDATED merge of the lanes' events,
            // feature-tagged and filtered to the playhead (mergeLaneEvents); its turn-alignment +
            // correspondence are neutralized (they are single-corpus notions). Non-parallel is the
            // single-corpus dock state, unchanged.
            state={(() => {
              const dockBase = cardState(state, "activityDock", viewCtxOf(state));
              if (!parallelKey || laneEvents.length === 0) return dockBase;
              const merged = mergeLaneEvents(laneEvents, laneTimelines, playheadTs ? Date.parse(playheadTs) : null, logFeatureFilter);
              // The main source has no turns corpus in a fan-out, so BUILD the merged source meta: carry
              // the `transcripts` capability (the lanes have it) + a correlation whose `recentTurns` is
              // the aligned ordinals (the clickable `#N`). Correspondence is single-corpus → dropped.
              const base = dockBase.source;
              const corr = {
                healthy: true,
                severity: "ok" as const,
                message: null,
                paired: 0,
                structural: 0,
                unpairedEvents: 0,
                kitVersionMatch: null,
                ...(base?.correlation ?? {}),
                recentTurns: merged.recentTurns,
              };
              return {
                ...dockBase,
                recentEvents: merged.events,
                eventCount: merged.events.length,
                source: {
                  mode: base?.mode ?? "replay",
                  describe: base?.describe ?? "",
                  capabilities: [...new Set([...(base?.capabilities ?? []), "transcripts" as const])],
                  availableModes: base?.availableModes ?? [],
                  note: base?.note ?? null,
                  correlation: corr,
                  correspondence: null,
                  fidelity: base?.fidelity ?? null,
                },
              };
            })()}
            timeline={timeline}
            lineAt={lineAt}
            onOpenTurn={
              canDrillDown
                ? (ord, featureId) => {
                    // A consolidated-log row carries its feature → open that LANE's turn (`?lane=`); a
                    // main-corpus row has none → the main corpus. The toggle must compare ordinal AND
                    // lane: F2 #6 and F3 #6 share an ordinal but are DIFFERENT turns, so clicking the
                    // other lane's same-numbered turn must SWITCH to it, not toggle the first closed.
                    const laneId = featureId ?? null;
                    const same = drilldown?.kind === "turn" && drilldown.ord === ord && drilldownLane === laneId;
                    if (same) {
                      setDrilldown(null);
                      setDrilldownLane(null);
                    } else {
                      setDrilldownLane(laneId);
                      setDrilldown({ kind: "turn", ord });
                    }
                  }
                : undefined
            }
            onOpenArtifact={
              canOpenArtifact
                ? (path) => {
                    setDrilldownLane(null);
                    setDrilldown((cur) => (cur && cur.kind === "artifact" && cur.path === path ? null : { kind: "artifact", path }));
                  }
                : undefined
            }
            // Feature-filter toggle for the consolidated event log (only in a fan-out).
            logFeatures={parallelKey ? parallelKey.split(",") : undefined}
            logFeatureFilter={logFeatureFilter}
            onLogFeatureFilter={setLogFeatureFilter}
            bottomOffset={58}
            height={dockHeight}
            onHeightChange={setDockHeight}
            tableView={
              openStory && effectiveTestId
                ? {
                    feature: openStory.feature,
                    story: openStory.story,
                    lane: openStoryLane,
                    testId: effectiveTestId,
                    atLive: state.atLive,
                    // The playhead's OWN interpolated timestamp (same signal the clock reads), not the
                    // last test line's — so the table re-queries at the true scrub position on every
                    // step and a mid-test re-capture (e.g. T23's 27→3 row snapshot) flips live without
                    // a click. At the live edge it polls (empty `at` = newest).
                    atTs: state.atLive ? "" : lineTimestamp(lineAt) ?? "",
                    reached: effectiveTestReached,
                    pinned: selectedTestId != null,
                  }
                : null
            }
          />
        </>
      )}
    </main>
  );
}

function Header({ state, connected, lastUpdatedAt, costMode, setCostMode, onMode }: { state: DashboardState | null; connected: boolean; lastUpdatedAt: number | null; costMode: CostMode; setCostMode: (m: CostMode) => void; onMode: (m: "live" | "replay") => void }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18, flexWrap: "wrap", gap: 10 }}>
      <div>
        <h1 style={{ margin: 0, fontSize: "1.4rem", fontWeight: 800, color: "var(--text-strong)" }}>Consort · Agent Delivery Radiator</h1>
        {/* No run loaded → no subtitle at all. The top-right feed dot already carries the
            connecting/running state, so a placeholder line here would just repeat it (and the old
            "waiting for a run…" wrongly read as a human-wait). It appears once a feature is known. */}
        {state?.feature ? (
          <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", marginTop: 2 }}>
            {/* Project name (basename of the watched dir) leads the subtitle, then the feature. */}
            {(() => {
              const proj = state.projectDir ? state.projectDir.replace(/\/+$/, "").split("/").pop() : null;
              return proj ? <><strong>{proj}</strong>{" · "}</> : null;
            })()}
            <strong>{state.feature}</strong> · phase: {state.phase ?? "—"}
            {/* Only a LIVE run at its newest event is "live"; a recorded run is never live (you're
                reviewing it), so it always reads "viewing event N of M". */}
            {state.atLive && state.source?.mode === "live" ? (
              <>
                {` · viewing event ${state.atEventIndex} · `}
                <span style={{ color: "var(--status-good)", fontWeight: 700 }}>live</span>
              </>
            ) : (
              ` · viewing event ${state.atEventIndex} of ${state.totalEventCount}`
            )}
            {/* A divergent pin means the board is FILTERED to a feature the run has moved past.
                Say so, in the run's own terms, so it can't be mistaken for a rewind — the
                playhead is still where the transport shows it. */}
            {state.pinnedFeature && state.features.find((f) => f.active) ? (
              <span style={{ color: "var(--text-faint)" }}>
                {" "}
                · run is on <strong>{state.features.find((f) => f.active)!.id}</strong>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        {/* Feature selection moved to the left-pane Status section (FeatureStatusSection). */}
        {/* Source mode. A switch when the environment offers both live and a readable corpus,
            otherwise a plain badge — a control that can only be pressed one way is noise. The
            warning tint carries `note`, which is how a misconfigured CONSORT_CORPUS_DIR
            becomes visible instead of silently removing the replay option. */}
        {state?.source ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.72rem" }}>
          <span style={{ color: "var(--text-faint)" }}>event source:</span>
          <span
            title={`${state.source.describe}${state.source.note ? ` — ${state.source.note}` : ""}`}
            style={{
              display: "flex",
              gap: 2,
              padding: 2,
              background: "var(--surface-inset)",
              border: `1px solid ${state.source.note ? "var(--status-warning)" : "var(--border-default)"}`,
              borderRadius: radius.chip,
            }}
          >
            {/* The CURRENT event source only — a status, not a switcher. Showing the other mode (e.g.
                "LIVE" on a recorded run) read as an offer to switch and was misleading. Flashing dot:
                  LIVE (green) — a live run · RECORDING (red) — live + explicit record dir, in progress
                  · RECORDED (amber) — replaying a recorded corpus. */}
            {(() => {
              const m = state.source.mode;
              const recording = m === "live" && state.source.fidelity?.explicit === true && state.lane !== "complete";
              const label = m === "replay" ? "RECORDED" : recording ? "RECORDING" : "LIVE";
              const dotColor = m === "replay" ? "var(--status-warning)" : recording ? "var(--status-critical)" : "var(--status-good)";
              return (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: "0.66rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em", color: "var(--text-strong)", background: "var(--surface-card)", borderRadius: radius.chip, padding: "2px 7px" }}>
                  <span style={{ width: 6, height: 6, borderRadius: "50%", background: dotColor, animation: "softpulse 1.6s ease-in-out infinite", flex: "none" }} />
                  {label}
                </span>
              );
            })()}
            {state.source.note ? <span style={{ fontSize: "0.66rem", padding: "2px 4px" }}>⚠</span> : null}
          </span>
          </div>
        ) : null}
        {/* Feed health, meaningful only for a live run. In replay there is no feed to be stale, so
            the source toggle (REPLAY) is the honest signal and this dot is hidden. */}
        {state?.source?.mode === "replay" ? null : <ConnectionStatus connected={connected} lastUpdatedAt={lastUpdatedAt} />}
        {/* "usage:" toggle — the unit for the run's compute: token counts (default) or $ cost. Click
            flips it; "cost" is the inverted (filled) state — text-strong bg / surface-card text so it
            holds in both themes. minWidth stops it jiggling as the word changes. */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.72rem" }}>
          <span style={{ color: "var(--text-faint)" }}>usage:</span>
          <button
            onClick={() => setCostMode(costMode === "cost" ? "tokens" : "cost")}
            title={costMode === "cost" ? "Showing $ cost — click for token counts" : "Showing token counts — click for $ cost"}
            style={{
              border: `1px solid var(--border-default)`,
              background: costMode === "cost" ? "var(--text-strong)" : "var(--surface-card)",
              color: costMode === "cost" ? "var(--surface-card)" : "var(--text-muted)",
              borderRadius: 6,
              padding: "3px 8px",
              fontSize: "0.7rem",
              cursor: "pointer",
              minWidth: 52,
            }}
          >
            {costMode === "cost" ? "cost" : "tokens"}
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.72rem" }}>
          <span style={{ color: "var(--text-faint)" }}>mode:</span>
          <ThemeToggle />
        </div>
      </div>
    </div>
  );
}

// ☀️/🌙 toggle. Flipping data-theme on <html> re-themes the board via CSS (see app/useTheme.ts);
// the choice persists to localStorage. Shows a neutral glyph until mounted so it doesn't
// hydrate-mismatch the viewer's stored preference.
function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const dark = theme === "dark";
  const label = theme === null ? "Toggle theme" : dark ? "Dark mode — switch to light" : "Light mode — switch to dark";
  return (
    <button
      onClick={toggle}
      aria-label={label}
      title={label}
      style={{
        border: `1px solid var(--border-default)`,
        background: "var(--surface-card)",
        color: "var(--text-muted)",
        borderRadius: 6,
        padding: "3px 8px",
        fontSize: "0.85rem",
        lineHeight: 1,
        cursor: "pointer",
        minWidth: 30,
      }}
    >
      {/* Glyph shows the CURRENT mode (not the target action): moon = dark, sun = light. ◐ until
          mounted. The tooltip still says what a click does. */}
      {theme === null ? "◐" : dark ? "☾" : "☀"}
    </button>
  );
}

// Connection health, with a staleness clock. `connected` flips false only when a poll actively
// FAILS — but a wedged poll chain (a request that never settles) leaves it stuck true while the
// board silently stops updating, which is the "event stream isn't refreshing" report. So this
// runs its OWN 1s tick and measures the age of the last successful update: even with zero poll
// re-renders, the age keeps climbing and the badge turns amber, making a frozen board obvious.
function ConnectionStatus({ connected, lastUpdatedAt }: { connected: boolean; lastUpdatedAt: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const ageSec = lastUpdatedAt === null ? null : Math.max(0, Math.round((now - lastUpdatedAt) / 1000));
  // A live board polls every ~1s; anything past a few seconds means updates have stopped, even
  // if the last poll technically succeeded. 5s is comfortably past normal jitter.
  const stale = ageSec !== null && ageSec > 5;
  const color = !connected ? "var(--status-critical)" : stale ? "var(--status-warning)" : "var(--status-good)";
  // Feed/connection health, NOT the run's state: is the board polling + getting fresh updates.
  // A muted "feed" caption names WHAT this measures (was a bare "connected"/"running", which read
  // as the run's state — and "running" collided with the transport's RUNNING label); the colored
  // status word then reads as the feed's health: healthy / no update · Ns / reconnecting.
  const status = !connected ? "reconnecting" : stale ? `no update · ${ageSec}s` : "healthy";
  // The colored status word carries the health, so the healthy state needs NO dot — a green dot
  // here just doubled the LIVE RUN badge's own green dot on the same row. Show a dot ONLY as an
  // alarm (stale/reconnecting), pulsing, so a frozen board still announces itself.
  const alarm = !connected || stale;
  return (
    <div
      title={lastUpdatedAt === null ? "waiting for first update" : `last update ${ageSec}s ago`}
      style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.78rem" }}
    >
      {alarm ? (
        <span
          style={{
            width: 9,
            height: 9,
            borderRadius: "50%",
            background: color,
            display: "inline-block",
            animation: stale && connected ? "softpulse 1.6s ease-in-out infinite" : undefined,
          }}
        />
      ) : null}
      <span style={{ color: "var(--text-faint)" }}>feed:</span>
      <span style={{ color, fontWeight: 600 }}>{status}</span>
    </div>
  );
}

// The sprint/feature selector moved to the left-pane Status section — see FeatureStatusSection,
// which lists the run's features and pins the board to one (a FILTER, not a seek). It lives there so
// selection is reachable in every mode + right where the features are shown, instead of the header.

// Compact token count: 1_234_567 → "1.2M", 69_000 → "69k", 420 → "420".
function fmtTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

function CostBar({ state, mode }: { state: DashboardState; mode: CostMode }) {
  // One value function drives the bar + legend in whichever unit is selected.
  const val = (a: DashboardState["agents"][number]) => (mode === "cost" ? a.cost : a.tokens);
  const fmt = (n: number) => (mode === "cost" ? `$${n.toFixed(2)}` : fmtTokens(n));
  const total = mode === "cost" ? state.totalCost : state.totalTokens;
  const contributors = state.agents.filter((a) => val(a) > 0).sort((a, b) => val(b) - val(a));
  return (
    <div>
      {/* Title on the LEFT (was a right-aligned caption); the total moved to the run-vitals card. */}
      <div style={{ fontSize: "0.7rem", color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 6 }}>
        relative contribution by agent
      </div>
      <div style={{ display: "flex", height: 12, borderRadius: 6, background: "var(--surface-inset)", overflow: "hidden" }}>
        {total === 0
          ? null
          : contributors.map((a) => (
              <div
                key={a.role}
                title={`${a.role}: ${fmt(val(a))} (${Math.round((val(a) / total) * 100)}%)`}
                style={{ width: `${(val(a) / total) * 100}%`, height: "100%", background: colorForRole(a.role), transition: "width 0.5s ease" }}
              />
            ))}
      </div>
      {/* compact legend for the top contributors */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", marginTop: 6 }}>
        {contributors.map((a) => (
          <span key={a.role} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: "0.64rem", color: "var(--text-muted)" }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: colorForRole(a.role) }} />
            {a.role} {fmt(val(a))}
          </span>
        ))}
      </div>
    </div>
  );
}

function BuildLane({ state, active, complete }: { state: DashboardState; active: boolean; complete?: boolean }) {
  const { testTotal, testByStatus: t, testPct, testsHistorical, testsUnavailable } = state.progress;
  const seg = (n: number, color: string, label: string) =>
    n > 0 ? <div title={`${label}: ${n}`} style={{ width: `${(n / testTotal) * 100}%`, height: "100%", background: color, transition: "width 0.5s ease" }} /> : null;

  // No honest count for this position. Rather than show current counts under a past playhead
  // — or a zeroed bar implying no tests existed — say plainly that the number isn't knowable.
  // Everything else on the board does rewind.
  //
  // Two different situations reach this, so the wording can't name just one: in LIVE mode the
  // counts come from the feature-status CLI and never rewind at all; in REPLAY they do rewind
  // (from the corpus's per-turn test-list snapshots) but only from the first snapshot onward,
  // so an early playhead genuinely predates any test list.
  if (!testsHistorical) {
    const replay = state.source?.mode === "replay";
    // Why the counts can't be shown here: a replay before its first snapshot; else (live) the view
    // isn't at the live edge — either scrubbed back, or PINNED to a past feature (whose per-feature
    // historical count the snapshot can't supply). Name the actual reason so it isn't mistaken.
    const reason = replay
      ? "no test list recorded yet at this point"
      : state.pinnedFeature
        ? "test counts unavailable while pinned to a past feature"
        : "test counts unavailable when scrubbed back";
    return (
      <div style={{ opacity: 0.75 }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.7rem", marginBottom: 6, gap: 12 }}>
          <span style={{ color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 700 }}>
            Tests
          </span>
          <span
            style={{ color: "var(--text-faint)" }}
            title={
              replay
                ? "This corpus snapshots test-list.json inside individual turns, so counts rewind — but only from the first snapshot onward. The playhead is before any test list existed."
                : state.pinnedFeature
                  ? "The test counts come from a single snapshot of the run's active feature, not per-feature — so they can't be shown for a pinned past feature. Follow the run (clear the pin) to see them."
                  : "Test counts come from `lk lakebase-feature-status`, which reports only the current state. The event log doesn't record the full test list, so there is no historical count for this point in the run."
            }
          >
            {reason}
          </span>
        </div>
        <div
          style={{
            height: 12,
            borderRadius: 6,
            background: `repeating-linear-gradient(45deg, var(--surface-inset), var(--surface-inset) 5px, var(--surface-card) 5px, var(--surface-card) 10px)`,
            border: `1px dashed var(--border-default)`,
          }}
        />
      </div>
    );
  }

  // The view CAN show counts (live edge / historical snapshot, no divergent pin) but the source gave
  // none: live, the feature-status CLI (`./scripts/lk lakebase-feature-status`) hasn't answered or
  // errored — say so, rather than an empty bar that looks like a zero-test feature.
  if (testsUnavailable) {
    const replay = state.source?.mode === "replay";
    return (
      <div style={{ opacity: 0.85 }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.7rem", marginBottom: 6, gap: 12 }}>
          <span style={{ color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 700 }}>
            Tests
          </span>
          <span
            style={{ color: "var(--status-warning-text)" }}
            title={
              replay
                ? "The recorded snapshot at this point carries no test-list."
                : "No test list from the feature-status CLI. `./scripts/lk lakebase-feature-status <feature> --json` (run from the watched project dir) returned nothing — it may be missing, not authenticated to Lakebase, still starting up, or the feature has no test list yet. The event log alone can't supply the counts."
            }
          >
            {replay ? "no test list in this snapshot" : "unavailable — feature-status not responding"}
          </span>
        </div>
        <div
          style={{
            height: 12,
            borderRadius: 6,
            background: `repeating-linear-gradient(45deg, var(--status-warning-tint), var(--status-warning-tint) 5px, var(--surface-card) 5px, var(--surface-card) 10px)`,
            border: `1px dashed var(--status-warning-soft)`,
          }}
        />
      </div>
    );
  }

  return (
    <div style={{ opacity: active || complete ? 1 : 0.55 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.7rem", marginBottom: 6 }}>
        {/* No run-state suffix (· run complete / · in progress): the run's state is already on the
            orchestrator card + the Current-sprint graph. This bar's value is the CURRENT red/green
            test health, so it just labels itself. */}
        <span style={{ color: active || complete ? "var(--text-strong)" : "var(--text-faint)", textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 700 }}>
          Tests
        </span>
        <span style={{ color: "var(--text-muted)" }}>
          {testTotal > 0 ? (
            <>
              <span style={{ color: "var(--status-critical)" }}>{t.red} red</span> · <span style={{ color: "var(--status-good)" }}>{t.green + t.refactored} green</span> · {testTotal} tests · <strong style={{ color: "var(--text-strong)" }}>{testPct}%</strong>
              {/* A finished run with tests still pending never wrote them — say so, rather
                  than leaving a half-full bar looking like work in flight. */}
              {complete && t.pending > 0 ? <span style={{ color: "var(--text-faint)" }}> · {t.pending} never written</span> : null}
            </>
          ) : "—"}
        </span>
      </div>
      <div style={{ height: 12, borderRadius: 6, background: "var(--surface-inset)", overflow: "hidden", display: "flex" }}>
        {/* order: green (done) → red (test written, failing) → pending (grey remainder) */}
        {seg(t.green + t.refactored, `linear-gradient(90deg,var(--status-good),var(--status-good-light))`, "green (code written)")}
        {seg(t.red, "var(--status-critical)", "red (test written, failing)")}
        {seg(t.skipped, "var(--text-faint)", "skipped")}
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ flex: "1 1 auto", minWidth: 0 }}>
      <div style={{ fontSize: "clamp(0.55rem, 2cqi, 0.7rem)", color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: "0.05em", whiteSpace: "nowrap" }}>{label}</div>
      <div style={{ fontSize: "clamp(0.85rem, 6cqi, 1.3rem)", fontWeight: 800, color: "var(--text-strong)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{value}</div>
    </div>
  );
}

// Log↔corpus pairing drift. The §6 risk table promises this is surfaced rather than silently
// mis-mapped: correlation is positional and cannot detect its own failure, so an off-by-one
// shows the wrong transcript and the wrong code for every later turn of a role, with no error.
//
// Renders NOTHING when healthy — including in live mode, where `correlation` is null because
// there is no corpus to disagree with. A permanent "pairing OK" chip would train the eye to
// ignore the one place it must not.

// A compact one-liner under the sprint header: WHERE the run is right now. It surfaces the active
// feature and, when a story is being worked, that story (emphasized). With no active story — still
// designing/planning the feature — it falls back to the feature + coarse phase, so the line is
// never empty while a feature is in flight, and renders nothing at all before the first feature.
function WaitingBanner({ waiting }: { waiting: NonNullable<DashboardState["waiting"]> }) {
  const isPerm = waiting.kind === "permission";
  const isEsc = waiting.kind === "escalation";
  // amber = Claude Code permission prompt · red = Consort escalation (failure) · purple = HITL gate
  const c = isPerm
    ? { border: "var(--status-warning)", bgA: "var(--status-warning-tint)", bgB: "var(--status-warning-tint-faint)", head: "var(--status-warning-text)", chipBorder: "var(--status-warning-soft)", chipText: "var(--status-warning-text-deep)" }
    : isEsc
    ? { border: "var(--status-critical)", bgA: "var(--status-critical-tint)", bgB: "var(--status-critical-tint-faint)", head: "var(--status-critical-text-deep)", chipBorder: "var(--status-critical-soft)", chipText: "var(--status-critical-text-deep)" }
    : { border: "var(--status-gate)", bgA: "var(--status-gate-tint)", bgB: "var(--status-gate-tint-faint)", head: "var(--status-gate-text)", chipBorder: "var(--status-gate-soft)", chipText: "var(--status-gate-text-deep)" };
  // A session (a Consort role, or a human/proxy auto-resolving the escalation) is writing
  // its transcript right now → an agent is actively working this, not idle-waiting on you.
  const active = !isPerm && waiting.sessionActive === true;
  const headline = isPerm
    ? "⚠ Permission required in the Consort terminal"
    : isEsc
    ? active
      ? `⚠ Escalation · being worked on${waiting.role ? ` · raised by ${waiting.role}` : ""}`
      : `⚠ Consort escalated to you${waiting.role ? ` · raised by ${waiting.role}` : ""}`
    : active
    ? `⏸ Paused · being worked on${waiting.gate ? ` · ${waiting.gate} gate` : ""}${waiting.role ? ` · surfaced by ${waiting.role}` : ""}`
    : `⏸ Consort is waiting on you${waiting.gate ? ` · ${waiting.gate} gate` : ""}${waiting.role ? ` · surfaced by ${waiting.role}` : ""}`;
  return (
    <div style={{ background: `linear-gradient(90deg, ${c.bgA}, ${c.bgB})`, border: `2px solid ${c.border}`, borderRadius: radius.card, padding: "14px 18px", marginBottom: 16, animation: "softpulse 2.2s ease-in-out infinite", color: c.border }}>
      <div style={{ fontWeight: 800, fontSize: "0.85rem", color: c.head, textTransform: "uppercase", letterSpacing: "0.04em" }}>
        {headline}
      </div>
      <div style={{ fontSize: "0.9rem", color: "var(--text-body)", marginTop: 5 }}>{waiting.prompt}</div>
      {!isPerm && waiting.sessionActive !== undefined ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, fontSize: "0.76rem", color: active ? "var(--status-good-text)" : "var(--text-muted)" }}>
          <span style={{ width: 7, height: 7, borderRadius: "50%", background: active ? "var(--status-good)" : "var(--text-faint)", animation: active ? "softpulse 1.2s ease-in-out infinite" : undefined }} />
          {active
            ? "A session is actively working on this now — no action needed unless it stalls."
            : `Idle — waiting on you${waiting.sessionActiveAgeSec != null ? ` · no session activity for ${waiting.sessionActiveAgeSec}s` : ""}.`}
        </div>
      ) : null}
      {isPerm && waiting.permission ? (
        <div style={{ marginTop: 10 }}>
          {waiting.permission.description ? (
            <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: 4 }}>{waiting.permission.description}</div>
          ) : null}
          {waiting.permission.command ? (
            <code style={{ display: "block", fontFamily: font.mono, fontSize: "0.74rem", background: "var(--surface-code)", color: "var(--status-warning-soft)", padding: "8px 10px", borderRadius: 8, overflowX: "auto", whiteSpace: "nowrap" }}>
              $ {waiting.permission.command}
            </code>
          ) : null}
        </div>
      ) : null}
      {waiting.options.length > 0 ? (
        <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
          {waiting.options.map((o) => (
            <span key={o.id} style={{ fontSize: "0.75rem", padding: "4px 10px", borderRadius: 8, background: "var(--surface-card)", border: `1px solid ${c.chipBorder}`, color: c.chipText }}>{o.title}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// Top-level section label: Status / Current State / Event Stream.
function SectionHeader({ children }: { children: React.ReactNode }) {
  return (
    <h2 style={{ margin: "24px 0 10px", fontSize: "0.82rem", fontWeight: 800, color: "var(--text-heading)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
      {children}
    </h2>
  );
}

// `message`, not `text` — the latter would shadow the imported theme token.
function Placeholder({ message, error }: { message: string; error?: boolean }) {
  return (
    <div style={{ background: "var(--surface-card)", border: `1px solid ${error ? "var(--status-critical-soft)" : "var(--border-default)"}`, borderRadius: radius.card, padding: "40px 24px", textAlign: "center", color: error ? "var(--status-critical-text)" : "var(--text-muted)", fontSize: "0.9rem" }}>
      {message}
    </div>
  );
}

