"use client";

// Sprint TRACKS: one row per feature being developed in the sprint, each showing ALL its lifecycle
// steps, driven by the MAIN transport's playhead — there is NO separate scrubber. This is the unified
// view: whether the sprint runs features in parallel (each in its own lane) or serially, you see the
// same per-feature tracks under the one wall-clock playhead the rest of the board already uses.
//
// The fold comes from `/api/parallel` (lib/parallel.buildParallelView), which folds each lane's
// mirrored `.consort` to a shared instant. This component owns NO time control: it takes the main
// playhead's wall-clock timestamp as a prop and folds every lane to it, so moving the one scrubber
// moves every track together. (When the main board follows the live edge, `playheadTs` is null and the
// tracks follow live too.)
//
// Click a track to focus that feature (pins the board) and expand its full lifecycle + inter-agent
// graph — the same components a solo drive uses, fed that lane's folded state, so the detail matches.

import { useEffect, useState } from "react";
import { LaneGraph } from "./LaneGraph";
import { DrilldownPanel, type DrilldownTarget } from "./DrilldownPanel";
import { activeColorForFocus } from "./active-color";
import { WORKFLOW, isOuterLoopStep } from "@/lib/topology";
import { cardState, viewCtxOf } from "@/lib/card-inputs";
import { locusFocus, foldViewOf } from "@/lib/card-state";
import type { DashboardState } from "@/lib/types";
import { LANE_STATUS_LABEL as STATUS_LABEL, laneStatusLabel } from "@/lib/lane-status";

// Resolve the turn ordinal a lane STEP click opens, from THAT lane's own folded correlation (the same
// step+story resolver the main board uses, but scoped to the lane's state so a feature's agents open
// the feature's OWN turns). An outer-loop step keys story-less; an inner step keys to the active story
// (or its latest reached round when no story is active). undefined when the step has no turn.
function laneStepTurnOrdinal(state: DashboardState, stepId: string): number | undefined {
  const map = state.source?.correlation?.latestTurnByStep ?? {};
  const outer = isOuterLoopStep(stepId);
  const activeStory = outer ? null : state.stories?.find((s) => s.active)?.id ?? null;
  // Prefer the active story's turn for this step.
  if (outer || activeStory != null) {
    const direct = map[`${stepId}|${activeStory ?? ""}`];
    if (direct != null) return direct;
  }
  // Fallback to the step's LATEST turn across ANY story — so clicking an agent whose turn ran in an
  // EARLIER story (e.g. a design step that ran in S1 while S2 is the active story) still opens it,
  // instead of resolving to nothing. (The main board shows a role shell on a miss; here we open the
  // real turn when there is one at all.)
  let best: number | undefined;
  for (const [k, ord] of Object.entries(map)) {
    if (k.startsWith(`${stepId}|`) && (best === undefined || ord > best)) best = ord;
  }
  return best;
}

// Mirrors lib/parallel.ts (the /api/parallel payload). Kept local (not imported from the server-only
// fold module) so the client bundle doesn't pull it; the shapes are small and checked at the fetch
// boundary. EXPORTED so the page can own ONE /api/parallel fetch and feed both this board and the
// left-pane Status rollup from it (one source, not two fetchers).
export interface LaneView {
  featureId: string;
  status: string;
  /** The coordinator's failure/escalation reason for a `fail` lane, surfaced on the board so a failed
   *  lane shows WHY it stopped instead of a bare "blocked". Null for a non-failed lane. */
  error: string | null;
  available: boolean;
  firstTs: string | null;
  lastTs: string | null;
  state: DashboardState | null;
}
export interface ParallelView {
  phase: string;
  cap: number;
  startedAt: string;
  union: { startTs: string | null; endTs: string | null };
  lanes: LaneView[];
}

// The lifecycle PHASES, in order — the "all their steps" spine every feature walks. Intake and plan
// are SPRINT-LEVEL singletons (one product interview, one planning pass that CREATES the features), so
// they are not per-feature work and are dropped from the per-feature track: a feature's own flow
// starts at design. (Gates are omitted from the compact strip; they show in the expanded graph.)
const SPRINT_LEVEL = new Set(["intake", "intakegate", "plan", "plangate"]);
const PHASES = WORKFLOW.nodes.filter((n) => n.type === "phase" && !SPRINT_LEVEL.has(n.id));
// The sprint-level phases (intake, plan) — shown ONCE above the feature tracks as shared context, not
// inside each feature. They CREATE the features, so whenever feature tracks exist, planning is done.
const SPRINT_PHASES = WORKFLOW.nodes.filter((n) => n.type === "phase" && SPRINT_LEVEL.has(n.id));
// What the run IS, named by the coordinator's fan-out phase (the manifest `phase`): a full `sprint`
// (design→build→deploy per feature), or a single-phase pass over the features. The title is the run's
// identity, not a modifier on "Sprint" — a design-only fan-out is a "Design pass", not a "Sprint".
const RUN_TITLE: Record<string, string> = { sprint: "Sprint", design: "Design pass", build: "Build pass", deploy: "Deploy pass" };

const STATUS_COLOR: Record<string, string> = {
  pending: "var(--text-faint)",
  running: "var(--status-play)",
  // Paused awaiting a human (a HITL gate or a raise-to-HIL): gate-purple, so it reads as "your move",
  // distinct from the live play colour. The specific gate vs escalation detail comes from the fold.
  waiting: "var(--status-gate)",
  ok: "var(--status-good)",
  fail: "var(--status-critical)",
};
// Status labels: one owner (lib/lane-status). `fail` = stopped on an error; a raise to you is `waiting`.

// An unavailable lane (no foldable timeline) is NOT always "not started". It may have ENDED at an error
// or be PAUSED awaiting a human after its worktree was reclaimed (so its mirror lost the live agent-log).
// Read the note off the lane STATUS so an ended/paused lane isn't mislabeled "feature provisioning".
function unavailableNote(status: string, error?: string | null): { text: string; color: string } {
  switch (status) {
    case "fail":
      // Surface the coordinator's actual failure reason (the manifest `error`) so a failed
      // lane says WHY it stopped, not just "blocked". Fall back to the generic note when none recorded.
      return {
        text: error?.trim() ? error.trim() : "ended at an error — this lane's turn timeline was not retained",
        color: "var(--status-critical)",
      };
    case "waiting":
      return { text: "paused — awaiting you (turn timeline not retained for this lane)", color: "var(--status-gate)" };
    case "ok":
      return { text: "complete — turn timeline not retained for this lane", color: "var(--status-good-text)" };
    default:
      return { text: "no steps yet (feature provisioning)", color: "var(--text-faint)" };
  }
}

function clock(iso: string | null): string {
  if (!iso) return "--:--:--";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "--:--:--" : d.toISOString().slice(11, 19);
}

function StatusDot({ status }: { status: string }) {
  const color = STATUS_COLOR[status] ?? "var(--text-faint)";
  return (
    <span
      aria-hidden
      style={{
        display: "inline-block",
        width: 9,
        height: 9,
        borderRadius: "50%",
        background: color,
        boxShadow: status === "running" ? `0 0 0 3px color-mix(in srgb, ${color} 28%, transparent)` : "none",
        flex: "0 0 auto",
      }}
    />
  );
}

// The compact lifecycle-phase strip for ONE feature at the playhead: each phase chip is reached
// (good), running (play, the active node), or not-yet (faint). Derived from the lane's folded
// topology, so it agrees with the expanded graph by construction.
// The phase labels are IDENTICAL across every feature row (the shared lifecycle axis), so they are
// hoisted to ONE header line (PhaseHeader) above the rows; each row then renders only its per-phase
// STATE, aligned under those columns. Header and rows share this ONE grid template so the columns line
// up: [feature name] [one cell per phase] [status] [progress]. "Design lane"/"Build lane" show as the
// bare phase name on the strip (the WorkflowGraph keeps the full topology label).
const PHASE_LABEL = (id: string, label: string): string => label.replace(/\s+lane$/i, "");
const GRID_COLS = `minmax(200px, 1.6fr) ${PHASES.map(() => "minmax(40px, 1fr)").join(" ")} 76px 104px`;

// The shared top line: the common phase labels, once, above all the feature rows. Transparent borders
// + matching padding reproduce a lane card's left inset (3px accent + 12px) so its columns align
// exactly with the rows below it.
function PhaseHeader() {
  const cell = { fontSize: 9.5, color: "var(--text-muted)", textTransform: "uppercase" as const, letterSpacing: 0.4, textAlign: "center" as const, whiteSpace: "nowrap" as const };
  return (
    <div
      aria-hidden
      style={{
        display: "grid",
        gridTemplateColumns: GRID_COLS,
        columnGap: 8,
        alignItems: "center",
        padding: "0 12px 6px",
        borderLeft: "3px solid transparent",
        borderRight: "1px solid transparent",
      }}
    >
      <span style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: 0.4 }}>Feature</span>
      {PHASES.map((p) => (
        <span key={p.id} style={cell} title={p.label}>
          {PHASE_LABEL(p.id, p.label)}
        </span>
      ))}
      <span style={{ ...cell, textAlign: "right" }}>state</span>
      <span style={{ ...cell, textAlign: "right" }}>progress</span>
    </div>
  );
}

// One feature row's per-phase STATE, as a fragment of grid cells (no labels — those live in the
// header). Each cell is a bar: filled good (reached) / play (the active phase, pulsing) / outlined
// faint (not yet). Derived from the lane's folded topology, so it agrees with the expanded graph.
function PhaseCells({ state, onOpenPhase }: { state: DashboardState | null; onOpenPhase?: (node: string) => void }) {
  const passed = new Set(state?.topology.passedNodes ?? []);
  const active = state?.topology.activeNode ?? null;
  // The ACTIVE phase flashes the ONE locus colour — the working agent's role, gate-purple when parked
  // at a gate, critical-red on a raise-to-HIL, orchestrator-slate when idle — NOT a fixed play colour.
  // Same key the lifecycle spine + lane panels read, so the strip can never disagree with them.
  const activeColor = state ? activeColorForFocus(locusFocus(foldViewOf(state))) : "var(--status-play)";
  return (
    <>
      {PHASES.map((p) => {
        const isActive = active === p.id;
        const isPassed = passed.has(p.id);
        const color = isActive ? activeColor : isPassed ? "var(--status-good)" : "var(--text-faint)";
        return (
          <span
            key={p.id}
            title={`${PHASE_LABEL(p.id, p.label)}: ${isActive ? "running" : isPassed ? "reached" : "not yet"}${onOpenPhase ? " · click for artifacts" : ""}`}
            // Click a phase cell → that phase's produced artifacts (lane-scoped). stopPropagation so it
            // does NOT also toggle the row's expand.
            onClick={
              onOpenPhase
                ? (e) => {
                    e.stopPropagation();
                    onOpenPhase(p.id);
                  }
                : undefined
            }
            style={{
              height: 7,
              borderRadius: 999,
              background: isActive || isPassed ? color : "transparent",
              border: `1px solid ${isActive || isPassed ? color : "var(--border)"}`,
              animation: isActive ? "lightflash 1.4s ease-in-out infinite" : "none",
              cursor: onOpenPhase ? "pointer" : undefined,
            }}
          />
        );
      })}
    </>
  );
}

// The sprint-level PLANNING track: intake + plan shown ONCE above the feature tracks (the context that
// produced the features), as its OWN collapsible lane. Collapsed, it shows the intake/plan pills; the
// state comes from the main corpus topology when it recorded planning, else (feature tracks exist ⇒
// planning demonstrably happened) the phases read DONE. Expanded, it shows the plan-lane agents (the
// product-owner intake, spec-author propose, architect size, author-requests) with their invocations +
// outcomes — the same LaneGraph a feature uses, scoped to the plan lane and fed the MAIN corpus (where
// planning ran). Because that is the main corpus, the board's existing drill-down (onOpenRole) makes
// those agents clickable → their real turns.
function SprintPlanning({
  state,
  planningDone,
  onOpenRole,
  onOpenPhase,
}: {
  state: DashboardState;
  planningDone: boolean;
  onOpenRole?: (role: string, stepId: string) => void;
  // Click an intake/plan PILL to open that phase's produced OUTPUT (artifacts), scoped to the MAIN
  // corpus where planning ran — the board's own step-output drill-down, same as a feature phase cell.
  onOpenPhase?: (node: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const passed = new Set(state.topology.passedNodes);
  const active = state.topology.activeNode;
  // The active planning phase flashes the locus colour (working role / gate / escalation), not play.
  const activeColor = activeColorForFocus(locusFocus(foldViewOf(state)));
  return (
    <div
      style={{
        borderTop: "1px solid var(--border)",
        borderRight: "1px solid var(--border)",
        borderBottom: "1px solid var(--border)",
        borderLeft: "3px solid var(--status-accent)",
        borderRadius: 6,
        background: "var(--surface-card)",
        overflow: "hidden",
        marginBottom: 12,
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
          padding: "8px 12px",
          background: "transparent",
          border: "none",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span style={{ color: "var(--text-faint)", fontSize: 11, width: 10 }}>{open ? "▾" : "▸"}</span>
        <span style={{ fontSize: 9.5, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: 0.4, marginRight: 2 }}>Planning</span>
        {SPRINT_PHASES.map((p) => {
          // Once planning is DONE (feature tracks exist, so the plan gate was passed and the features
          // were created), NO planning phase is "active" — the intake/plan pills read DONE and stop
          // flashing. Without this a stale fold position (parked at the plan gate) kept the plan pill
          // pulsing forever even after the sprint had moved on into the features.
          const isActive = active === p.id && !planningDone;
          const isDone = passed.has(p.id) || planningDone;
          const color = isActive ? activeColor : isDone ? "var(--status-good)" : "var(--text-faint)";
          return (
            <span
              key={p.id}
              title={`${p.label}${onOpenPhase ? " · click for this phase's output" : ""}`}
              // Click the pill → that phase's produced artifacts (main corpus). stopPropagation so it
              // does NOT also toggle the lane's expand (this span sits inside the collapse button).
              onClick={onOpenPhase ? (e) => { e.stopPropagation(); onOpenPhase(p.id); } : undefined}
              onKeyDown={
                onOpenPhase
                  ? (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        onOpenPhase(p.id);
                      }
                    }
                  : undefined
              }
              role={onOpenPhase ? "button" : undefined}
              tabIndex={onOpenPhase ? 0 : undefined}
              style={{
                fontSize: 10,
                lineHeight: 1.6,
                padding: "1px 9px",
                borderRadius: 999,
                whiteSpace: "nowrap",
                color: isActive || isDone ? "var(--surface-page)" : "var(--text-muted)",
                background: isActive || isDone ? color : "transparent",
                border: `1px solid ${isActive || isDone ? color : "var(--border)"}`,
                fontWeight: isActive ? 700 : 500,
                cursor: onOpenPhase ? "pointer" : undefined,
                animation: isActive ? "lightflash 1.4s ease-in-out infinite" : "none",
              }}
            >
              {p.label}
            </span>
          );
        })}
        <span style={{ fontSize: 10, color: "var(--text-faint)" }}>· creates the features below</span>
      </button>
      {open ? (
        <div style={{ borderTop: "1px solid var(--border)", padding: "12px 12px 4px", background: "var(--surface-panel)" }}>
          {/* The plan lane only (the sprint-level intake/plan agents), fed the MAIN corpus. */}
          <LaneGraph state={state} scope="planning" onOpenRole={onOpenRole} />
        </div>
      ) : null}
    </div>
  );
}

export function SprintTracks({
  view,
  playheadTs,
  pinned,
  onFocus,
  mainState,
  onOpenRole,
}: {
  /** The folded parallel view (live or scrubbed to `playheadTs`), resolved by the PAGE from
   *  `/api/parallel` so the board and the left-pane Status rollup read ONE source. Null → no manifest
   *  / not yet loaded, and the page shows its single-feature board instead. */
  view: ParallelView | null;
  /** The MAIN transport's wall-clock timestamp at the playhead, or null while following the live edge.
   *  Every track folds to this instant — this is how the one scrubber drives all lanes. (Used here only
   *  for the scrubbed/LIVE header indicator; the page keys the fold fetch on this same value.) */
  playheadTs: string | null;
  /** The board's pinned feature (the focused track reads highlighted). */
  pinned: string | null;
  /** Focus a feature (pins the board) when its track is clicked. */
  onFocus?: (featureId: string) => void;
  /** The MAIN corpus state — drives the sprint-level Planning track (its pills + the expandable
   *  plan-lane agents, which live in the main corpus). */
  mainState: DashboardState;
  /** The board's role drill-down, passed to the Planning lane so its agents (all in the main corpus)
   *  are clickable → their turns. */
  onOpenRole?: (role: string, stepId: string) => void;
}) {
  // Which feature tracks are expanded — a SET, so expanding one does NOT collapse the others (each
  // toggles independently; any number can be open at once).
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // The feature lane's open drill-down: a feature + a target — a TURN (clicking an agent in the lane's
  // LaneGraph) or a lifecycle STEP's artifacts (clicking a phase cell). Lane-scoped, so it reads that
  // feature's mirror. Opens in a slide-out DRAWER (below), matching the main board's inspector.
  // The ONE open phase/turn drill-down for the whole board — shared by the feature tracks' phase cells
  // AND the sprint-level planning pills, so they LOCK together (opening any one replaces any other).
  // `featureId: null` = the sprint-level planning phase (intake/plan), read from the MAIN corpus.
  const [laneDrill, setLaneDrill] = useState<{ featureId: string | null; target: DrilldownTarget } | null>(null);
  // `shownDrill` TRAILS `laneDrill` so the drawer keeps rendering its content THROUGH the slide-out
  // animation (the transform animates on `laneDrill`; the content reads `shownDrill`), the same pattern
  // the main board uses so the panel never blanks mid-close.
  const [shownDrill, setShownDrill] = useState<{ featureId: string | null; target: DrilldownTarget } | null>(null);
  useEffect(() => {
    if (laneDrill) setShownDrill(laneDrill);
  }, [laneDrill]);
  // Per-feature, per-lane collapse memory: [featureId][laneId] → collapsed. Lives in SprintTracks (which
  // stays mounted), so a lane's collapsed state survives collapsing + re-opening the feature track, and
  // survives scrubbing — the inner LaneGraph/LanePanel read it as a controlled value.
  const [laneCollapse, setLaneCollapse] = useState<Record<string, Record<string, boolean>>>({});

  // `view` is resolved by the page (live edge vs scrubbed to `playheadTs`) from a SINGLE `/api/parallel`
  // fetch it also feeds the Status rollup — so the two never disagree about where each lane is.
  if (!view) return null; // no manifest / not yet loaded → the page shows its single-feature board

  const running = view.lanes.filter((l) => l.status === "running").length;
  const waiting = view.lanes.filter((l) => l.status === "waiting").length;
  const done = view.lanes.filter((l) => l.status === "ok").length;
  const failed = view.lanes.filter((l) => l.status === "fail").length;

  return (
    <section
      aria-label="Sprint feature tracks"
      style={{
        border: "1px solid var(--border)",
        borderRadius: 10,
        background: "var(--surface-panel)",
        padding: "14px 16px",
        marginBottom: 16,
        fontFamily: "var(--font-geist)",
      }}
    >
      <header style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
        {/* The run's identity (its fan-out phase), not "Sprint · <phase>". */}
        <strong style={{ color: "var(--text-heading)", fontSize: 13, letterSpacing: 0.3 }}>{RUN_TITLE[view.phase] ?? view.phase}</strong>
        <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
          {/* "complete" is scoped by the run above (a Design pass → design complete, not shipped). cap
              is an internal knob and is intentionally not shown. Zero counts are omitted. */}
          {view.lanes.length} {view.lanes.length === 1 ? "feature" : "features"}
          {running ? ` · ${running} running` : ""}
          {waiting ? ` · ${waiting} waiting` : ""}
          {done ? ` · ${done} complete` : ""}
          {failed ? ` · ${failed} ${laneStatusLabel("fail")}` : ""}
        </span>
        <span style={{ flex: "1 1 auto" }} />
        <span style={{ color: playheadTs ? "var(--text-body)" : "var(--status-play)", fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
          {playheadTs ? `scrubbed · ${clock(playheadTs)}` : `LIVE · ${clock(view.union.endTs)}`}
        </span>
      </header>

      {/* The sprint-level planning (intake + plan) as its OWN collapsible lane, shown ONCE here — the
          context that produced the features — never repeated inside each feature track. Expands to the
          plan-lane agents. */}
      <SprintPlanning
        state={mainState}
        planningDone={view.lanes.length > 0}
        onOpenRole={onOpenRole}
        // Intake/plan pills share the board's ONE drill-down (featureId null = main corpus), so they
        // lock together with the feature tracks' phase cells: opening one replaces any other that's open.
        onOpenPhase={(node) =>
          setLaneDrill((cur) =>
            cur && cur.featureId === null && cur.target.kind === "step" && cur.target.node === node
              ? null
              : { featureId: null, target: { kind: "step", node } },
          )
        }
      />

      {/* The shared top line: the common phase labels, once, above every feature row. */}
      <PhaseHeader />

      <div style={{ display: "grid", gap: 8 }}>
        {view.lanes.map((lane) => {
          const isOpen = expanded.has(lane.featureId);
          const isPinned = pinned === lane.featureId;
          const idx = lane.state ? lane.state.atEventIndex : null;
          return (
            <div
              key={lane.featureId}
              style={{
                // All-longhand borders (no `border` shorthand): the ring colour changes on pin, so a
                // shorthand + `borderLeft` longhand would mix and React warns (styling-bug risk).
                borderTop: `1px solid ${isPinned ? "var(--status-play)" : "var(--border)"}`,
                borderRight: `1px solid ${isPinned ? "var(--status-play)" : "var(--border)"}`,
                borderBottom: `1px solid ${isPinned ? "var(--status-play)" : "var(--border)"}`,
                borderLeft: `3px solid ${STATUS_COLOR[lane.status] ?? "var(--text-faint)"}`,
                borderRadius: 6,
                background: "var(--surface-card)",
                overflow: "hidden",
              }}
            >
              <button
                type="button"
                onClick={() => {
                  onFocus?.(lane.featureId);
                  setExpanded((cur) => {
                    const next = new Set(cur);
                    if (next.has(lane.featureId)) next.delete(lane.featureId);
                    else next.add(lane.featureId);
                    return next;
                  });
                }}
                style={{
                  // SAME grid template as PhaseHeader so each row's per-phase cells line up under the
                  // shared column labels above.
                  width: "100%",
                  display: "grid",
                  gridTemplateColumns: GRID_COLS,
                  columnGap: 8,
                  alignItems: "center",
                  padding: "8px 12px",
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                {/* col 1 — the feature name block (caret + status dot + id) */}
                <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <span style={{ color: "var(--text-faint)", fontSize: 11, width: 10, flex: "0 0 auto" }}>{isOpen ? "▾" : "▸"}</span>
                  <StatusDot status={lane.status} />
                  <span style={{ color: "var(--text-body)", fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {lane.featureId}
                  </span>
                </span>
                {/* cols 2..N+1 — the per-phase state cells (aligned under the header labels) */}
                {lane.available ? (
                  <PhaseCells
                    state={lane.state}
                    onOpenPhase={
                      lane.state
                        ? (node) =>
                            setLaneDrill((cur) =>
                              cur && cur.featureId === lane.featureId && cur.target.kind === "step" && cur.target.node === node
                                ? null
                                : { featureId: lane.featureId, target: { kind: "step", node } },
                            )
                        : undefined
                    }
                  />
                ) : (
                  <span style={{ gridColumn: `span ${PHASES.length}`, color: unavailableNote(lane.status, lane.error).color, fontSize: 11 }}>
                    {unavailableNote(lane.status, lane.error).text}
                  </span>
                )}
                {/* col N+2 — status */}
                <span
                  style={{
                    color: STATUS_COLOR[lane.status] ?? "var(--text-faint)",
                    fontSize: 10,
                    textTransform: "uppercase",
                    letterSpacing: 0.4,
                    fontWeight: 700,
                    textAlign: "right",
                  }}
                >
                  {STATUS_LABEL[lane.status] ?? lane.status}
                </span>
                {/* col N+3 — progress (events + clock) */}
                <span style={{ color: "var(--text-faint)", fontSize: 10, fontVariantNumeric: "tabular-nums", textAlign: "right" }}>
                  {idx != null ? `${idx} ev · ${clock(lane.lastTs)}` : "—"}
                </span>
              </button>

              {isOpen && lane.state ? (
                <div style={{ borderTop: "1px solid var(--border)", padding: "12px 12px 4px", background: "var(--surface-panel)" }}>
                  {/* The track row above IS the feature's phase spine (Design → Shipped), so the expand
                      does NOT redraw it — it shows only the non-redundant inter-agent detail: the agents
                      WITHIN each phase. Feature-scoped so the sprint-level plan lane is dropped. Clicking
                      an agent resolves its turn from THIS lane's own state and opens it lane-scoped. */}
                  <LaneGraph
                    state={cardState(lane.state, "laneGraph", viewCtxOf(lane.state))}
                    scope="feature"
                    // Persist this feature's inner-lane collapse across reopen + scrub.
                    collapsedLanes={laneCollapse[lane.featureId]}
                    onLaneCollapse={(laneId, c) =>
                      setLaneCollapse((prev) => ({ ...prev, [lane.featureId]: { ...(prev[lane.featureId] ?? {}), [laneId]: c } }))
                    }
                    onOpenRole={(_role, stepId) => {
                      const st = lane.state;
                      if (!st) return;
                      const ord = laneStepTurnOrdinal(st, stepId);
                      if (ord == null) return;
                      // Open the agent's turn in the slide-out drawer (below), lane-scoped. Re-click closes.
                      setLaneDrill((cur) =>
                        cur && cur.featureId === lane.featureId && cur.target.kind === "turn" && cur.target.ord === ord
                          ? null
                          : { featureId: lane.featureId, target: { kind: "turn", ord } },
                      );
                    }}
                  />
                </div>
              ) : null}
              {isOpen && !lane.state ? (
                <div style={{ borderTop: "1px solid var(--border)", padding: "12px", color: unavailableNote(lane.status, lane.error).color, fontSize: 12 }}>
                  {lane.status === "pending"
                    ? "This feature has not produced a turn yet — its board appears once its first turn lands."
                    : lane.status === "fail"
                      ? `Stopped on an error: ${unavailableNote(lane.status, lane.error).text} The run stopped here and does not move on by itself; fix the cause, then re-run to resume.`
                      : `This lane ${unavailableNote(lane.status, lane.error).text}. Its board is shown live and while its worktree is kept alive; once reclaimed, only its recorded artifacts remain.`}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {/* Slide-out inspector for a feature lane's agent turn — the SAME right-edge drawer chrome as the
          main board (fixed, slides in from the right, ends above the play band). Lane-scoped, so it
          reads the feature's OWN mirrored corpus. `shownDrill` drives the content so it survives the
          slide-out; `laneDrill` drives the open/close transform. */}
      <div
        aria-hidden={!laneDrill}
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
          transform: laneDrill ? "translateX(0)" : "translateX(105%)",
          transition: "transform 0.28s ease",
          pointerEvents: laneDrill ? "auto" : "none",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {shownDrill ? (
          <DrilldownPanel
            target={shownDrill.target}
            mode="replay"
            feature={shownDrill.featureId}
            lane={shownDrill.featureId ?? undefined}
            onClose={() => setLaneDrill(null)}
          />
        ) : null}
      </div>
    </section>
  );
}
