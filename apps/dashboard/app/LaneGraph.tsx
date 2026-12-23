"use client";

import { useState } from "react";
import {
  LANE_IDS,
  WORKFLOW,
  type BackEdge,
  type Lane,
  type LaneId,
  type LaneStep,
} from "@/lib/topology";
import { GATE_KEY_BY_STEP, GATE_STEP_BY_KEY } from "@/lib/gates";
import { colorForRole, font, radius } from "@/lib/theme";
import { activeColorForFocus } from "./active-color";
import { deriveCardStates, foldViewOf, locusFocus, type CardState } from "@/lib/card-state";
import type { DashboardState, Focus, LaneStepMeta } from "@/lib/types";

// "3m", "45s" — how long the current open turn has been running. (Was in AgentBubble, now removed;
// this is its only consumer — the active step card's bottom-row duration.)
function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return s % 60 >= 30 && m < 10 ? `${m}m${s % 60}s` : `${m}m`;
}

// The per-lane inter-agent sub-workflows (Figure 2) — what happens *inside* each
// lifecycle node the top-level WorkflowGraph shows as one box.
//
// Layout: the lane the playhead is in renders as a full graph; the other two collapse to a
// one-line summary you can click to expand. Three full graphs would cost ~3x WorkflowGraph's
// vertical space for two lanes you are usually not looking at.
//
// Everything derives from the folded state (`topology.laneSteps` / `laneCurrent`), so this
// works identically live and scrubbed back. Two facts about that data shape this component:
//
//   1. Gate steps NEVER light from events (`match: null` — human-decided, out of band). So a
//      gate's state comes from the run's gate list, not from laneSteps. Rendering them off the
//      step data alone would draw every gate permanently pending.
//   2. 52% of playhead positions light no lane step at all (measured on the 421-event corpus),
//      so `laneCurrent` is frequently null. "Nothing lit" is the common case, not an error —
//      the lane still shows its reached steps, just with no pulsing one.

const STEP_W = 104;
const STEP_H = 56; // compact agent card: label + sub + model·effort·turns + duration (text reflowed below)
const GAP = 30;
// Body-text size for the step card's sub-title + the model·effort·turns metric + the duration
// (the card TITLE stays 9/bold above them). One knob so the card body reads at one size.
const STEP_BODY_FONT = 8.5;
// Abbreviate the WIDE effort labels so the "model·effort·turns" metric fits the narrow (104px)
// step card. minimal/medium/xhigh are the long ones; low/high/max are already short. Unknown
// values pass through. Keeps the metric legible without spilling past the card edge.
const EFFORT_ABBREV: Record<string, string> = { minimal: "min", medium: "med", xhigh: "xhi" };
const PAD = 14;
const BACK_LANE_H = 28; // vertical room under the row for back-edges (labeled dip + its text)

// Deploy self-heal steps that are NOT drawn as their own boxes: they COLLAPSE into the release-engineer
// box they recover (driver Scope-deploy -> Deploy; navigator Assess-deploy -> Verify). When the run is in
// one of these states the HOST box flashes in the collapsed step's ROLE colour (so "a driver / navigator
// is being invoked" still reads, without a separate box). The log events + topology match rules are
// unchanged – only the rendering collapses. Keyed by the collapsed step id -> { host box, role to flash }.
const COLLAPSE: Record<string, { host: string; role: string }> = {
  "dp-refactor": { host: "dp-deploy", role: "driver" }, // Scope-deploy -> Deploy
  "dp-assess": { host: "dp-verify", role: "navigator" }, // Assess-deploy -> Verify
};

// Which lifecycle node each lane sits inside, and which node's arrival proves the lane is
// finished. The lane's own step predicates cannot answer either question: `b-perm` only lights
// on a supersession (so a clean run never reaches every build step), and no plan step matches
// `breakdown` (so a feature's planning can complete without lighting one). The lifecycle nodes
// are the honest signal, and this is the single place that mapping lives.
const LANE_NODE: Record<LaneId, { own: string; after: string[] }> = {
  plan: { own: "plan", after: ["design", "build"] },
  design: { own: "design", after: ["build", "deploy"] },
  build: { own: "build", after: ["deploy"] },
  // The combined deploy lane spans TWO lifecycle nodes (deploy + promote), so no single "after"
  // node proves it finished — and `promote` being reached must NOT read as complete while promote
  // is still running. Its only honest completion signal is the run itself ending, so `after` is
  // empty and completion falls to the `state.lane === "complete"` clause in `movedOn` (as build
  // already does). Until then it reads "active"/"in progress" whenever the playhead sits in either
  // the deploy or promote node.
  deploy: { own: "deploy", after: [] },
};

// The gate each lane's terminal gate step reflects. Lane gates are human-decided and never
// appear in laneSteps, so their status comes from state.gates.
// The deploy lane is a combined deploy+promote lane; these are its PROMOTE-section steps, so the
// header dot strip can group promote lights apart from the deploy lights (with a divider between).
const PROMOTE_STEP_IDS = new Set(["dp-pr", "dp-ci", "dp-promgate", "dp-merge", "dp-promote-hil"]);
// The plan lane's INTAKE section (the PO's overview/nfrs), split off from the sprint-PLANNING dots
// (propose → sizing → choose → breakdown → plan gate), mirroring the deploy/promote dot split.
const INTAKE_STEP_IDS = new Set(["p-intake", "p-intake-gate"]);

// A box is either the ONE glowing locus (current / gate-current / escalation-current) or `base` — one
// uniform, un-dimmed neutral. No done/done-past/pending gradations (see CARD-LIGHTING-DESIGN.md).
type StepState = "current" | "gate-current" | "escalation-current" | "base";

// The single opacity every non-current (`base`) dot renders at. One level — not a dim/faint split.
const BASE_OPACITY = 0.3;

/** The BUILD lane's fixed slots (row, col): the happy path, then the Driver's failure branches (repair,
 *  permissive-green, and the rebase squash/revise) after refactor, then the acceptance gate. Every
 *  drawn build step MUST have a slot: an unplaced step falls back to [0,0] and draws ON TOP of b-red
 *  (it hid the Navigator's RED box when b-rebase was added). Raise-to-HIL (b-hil) is not drawn. */
/** Where each down-line leaves the build review/assess/rebase box's bottom edge (fraction of its width):
 *  equidistant, in left-to-right target order (regression, supersession, rebase, accept). */
const REVIEW_DROP: Record<string, number> = { "b-repair": 0.2, "b-perm": 0.4, "b-rebase": 0.6, "b-accept": 0.8 };

export const BUILD_LANE_GRID: Record<string, [number, number]> = {
  "b-red": [0, 0], "b-green": [0, 1], "b-review": [0, 2], "b-refactor": [0, 3],
  "b-repair": [0, 4], "b-perm": [0, 5], "b-rebase": [0, 6], "b-accept": [0, 7],
};

export function LaneGraph({
  state,
  onOpenRole,
  scope = "sprint",
  collapsedLanes,
  onLaneCollapse,
}: {
  state: DashboardState;
  onOpenRole?: (role: string, stepId: string) => void;
  // "sprint" (default) shows all lanes; "feature" drops the sprint-level PLAN lane (a feature's lanes
  // are design/build/deploy); "planning" shows ONLY the PLAN lane (the sprint-level intake/plan agents).
  scope?: "sprint" | "feature" | "planning";
  // CONTROLLED collapse (optional): a parent persists each lane's collapsed state (keyed by laneId) so
  // it survives remounts – e.g. re-opening a feature track or scrubbing. Absent → each lane keeps its
  // own local collapse state (the single-board default, unchanged).
  collapsedLanes?: Record<string, boolean>;
  onLaneCollapse?: (laneId: string, collapsed: boolean) => void;
}) {
  // ONE source of truth for EVERY highlight (see CARD-LIGHTING-DESIGN.md): the fold view → the one
  // locus. The glowing card, the active-lane panel, AND the lifecycle spine all read this same locus
  // (via `locusFocus`), so they can never disagree — a card cannot glow in one lane while the panel
  // outline lights another. `locusFocus` is deliberately NOT raw `state.focus`, whose between-turns
  // carry can lag onto a stale step (e.g. a `b-review` carry while the run is actually deploy-verifying).
  const foldView = foldViewOf(state);
  const focus = locusFocus(foldView); // the locus re-expressed as a Focus — the one highlight key
  const cardStates = deriveCardStates(foldView);
  const currentStep = focus.kind === "step" ? focus.step : null;
  // The step an open escalation was raised FROM (the red-flashing source). When that source is a
  // COLLAPSED deploy step (dp-assess / dp-refactor, which have no box of their own), the escalation
  // must flash the HOST box (dp-verify / dp-deploy) red – else a deploy-verify raise-to-HIL shows no
  // HIL anywhere. A non-collapsed escalation step (e.g. dp-pr, b-review) already lights via cardStates.
  const escStep = focus.kind === "escalation" ? focus.step : null;
  // The per-lane sub-graph lights nodes by the CURRENT pass's traversal (reachedThisPass); each lane
  // gets its own pass-scoped subset below so a build lane with nothing reached reads 0/not-started.
  const reachedPass = foldView.reachedThisPass;
  // Scope the lanes: a feature view drops the sprint-level PLAN lane (planning creates features; not a
  // feature's own work); a planning view shows ONLY the plan lane (the sprint-level intake/plan agents).
  const laneIds =
    scope === "feature" ? LANE_IDS.filter((id) => id !== "plan") : scope === "planning" ? LANE_IDS.filter((id) => id === "plan") : LANE_IDS;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {laneIds.map((laneId) => (
        <LanePanel
          key={laneId}
          laneId={laneId}
          lane={WORKFLOW.lanes[laneId]}
          cardStates={cardStates}
          focus={focus}
          // Each lane gets ITS OWN pass-scoped reached subset (not the global union), so the
          // per-lane `done.size`/count/status semantics hold — a build lane with nothing reached
          // this pass still reads 0/not-started while design is lit.
          done={new Set(WORKFLOW.lanes[laneId].steps.filter((s) => reachedPass.has(s.id)).map((s) => s.id))}
          currentStep={currentStep}
          escStep={escStep}
          state={state}
          onOpenRole={onOpenRole}
          collapsed={collapsedLanes?.[laneId]}
          onCollapsedChange={onLaneCollapse ? (c) => onLaneCollapse(laneId, c) : undefined}
        />
      ))}
    </div>
  );
}

function LanePanel({
  laneId,
  lane,
  done,
  currentStep,
  escStep,
  cardStates,
  focus,
  state,
  onOpenRole,
  collapsed: controlledCollapsed,
  onCollapsedChange,
}: {
  laneId: LaneId;
  lane: Lane;
  done: Set<string>;
  currentStep: string | null;
  escStep: string | null;
  cardStates: Map<string, CardState>;
  focus: Focus; // the LOCUS as a Focus (see LaneGraph) — the one highlight key, NOT raw state.focus
  state: DashboardState;
  onOpenRole?: (role: string, stepId: string) => void;
  // CONTROLLED collapse (optional, from a parent that persists it). Absent → local state (default).
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
}) {
  // Each lane card collapses to just its header (name · status · dot strip) on a header click. Local
  // state unless the parent controls it (then the parent persists it across remounts/scrub).
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const collapsed = controlledCollapsed ?? localCollapsed;
  const toggleCollapsed = () => {
    const next = !collapsed;
    if (onCollapsedChange) onCollapsedChange(next);
    else setLocalCollapsed(next);
  };
  // HUMAN gates are excluded from the ratio — a HITL checkpoint is not a work step. Most have no
  // match (never light); the backlog gate DOES carry a match (it lights from the author-requests
  // events), so exclude human gates by (gate && role === null), which catches it too. The automated
  // VERIFY checkpoint (gate:true but role release-engineer) DOES real work and stays counted.
  const lightable = lane.steps.filter((s) => s.match !== null && !(s.gate && s.role === null));
  const reached = lightable.filter((s) => done.has(s.id)).length;
  // Active = this lane OWNS THE LOCUS (the same locus the glowing card reads — `focus` here is
  // `locusFocus`, NOT raw state.focus, so the outline can't light a different lane than the glow).
  // The locus is either a running step in THIS lane, or a gate the run sits on whose lane step is in
  // THIS lane (so the deploy lane lights while parked at the deploy gate, not just the gate dot).
  const gateStep = focus.kind === "gate" ? GATE_STEP_BY_KEY[focus.gate] : null;
  const active =
    (currentStep !== null && lane.steps.some((s) => s.id === currentStep)) ||
    (gateStep != null && lane.steps.some((s) => s.id === gateStep));
  // The active lane's highlight takes the locus's colour (the ONE key every surface reads): the working
  // agent's role colour, gate-purple, escalation-red, or slate when the orchestrator is in charge.
  const accent = activeColorForFocus(focus);

  // Lane status takes the LIFECYCLE as its sole authority. The lane's own lit-step count is
  // NOT evidence about completion in either direction, and both directions were shipped bugs:
  //
  //   - A lane can finish without lighting every step (`b-perm` only lights on a supersession)
  //     or even ANY step (no plan predicate matches `breakdown`, the sole plan phase attributed
  //     to a named feature). Judging by steps alone printed "0/3 steps · not started" directly
  //     beneath a green Plan node in the lifecycle graph.
  //   - Conversely, a later node being reached does NOT mean this lane is done with its own
  //     work — a back-edge can send the run around again.
  //
  // The tempting middle rule — "complete only once every step is lit" — was measured across
  // every prefix fold of both real logs and REFUTED: on the shipped end of the corpus the plan
  // lane sits at 1/3 (0/3 on the live log, where `p-req` never lights at all), so that rule
  // labels a shipped feature's planning "in progress". Lit-step counts cannot tell "finished,
  // some steps never applicable" apart from "still going" — only the lifecycle can.
  //
  // So mid-flight is "the lifecycle is still inside this lane's own node", which is exactly
  // what `activeNode` means. Measured over all 421-event corpus and 380-event live playheads,
  // this never once called a lane complete whose own node had not been passed.
  const passed = new Set(state.topology.passedNodes);
  const nodes = LANE_NODE[laneId];
  const entered = done.size > 0 || passed.has(nodes.own) || nodes.after.some((n) => passed.has(n));
  const movedOn =
    nodes.after.some((n) => passed.has(n)) ||
    // The combined deploy lane (and build behind it) has no single "after" lifecycle node, so it
    // used to fall back to `state.lane === "complete"`. But that lane value is FORCED to "complete"
    // by a feature pin / run-end regardless of the scrubber, so build+deploy wrongly stayed
    // "complete" when you moved (scrubber OR story click) to another story. Tie it to the SCRUBBER:
    // build/deploy are done only once the PLAYHEAD has actually passed promote/ship — the same
    // passed-node test laneFromPlayhead uses for "complete" — so moving to a story that has not
    // reached ship resets the lanes to their reached/total step count.
    ((laneId === "build" || laneId === "deploy") && (passed.has("promote") || passed.has("shipped")));
  const inOwnNode = state.topology.activeNode === nodes.own;
  const complete = !active && !inOwnNode && movedOn;

  const statusLabel = active
    ? "active"
    : complete
      ? "complete"
      : entered
        ? "in progress"
        : "not started";
  // Active lane highlight is NEUTRAL slate (the conductor's colour), not the accent orange that
  // collided with the navigator's role colour. The label uses the strong text (readable on the slate
  // tint); complete/not-started keep their own.
  const statusColor = active ? "var(--text-strong)" : complete ? "var(--status-good-text)" : "var(--text-faint)";

  return (
    <div
      style={{
        // Body carries a subtle tint (surface-panel); only the header band below is the more
        // distinct card surface.
        background: "var(--surface-panel)",
        border: `1px solid ${active ? accent : "var(--border-default)"}`,
        borderRadius: radius.panel,
        overflow: "hidden",
      }}
    >
      <div
        onClick={toggleCollapsed}
        title={collapsed ? "Expand lane" : "Collapse lane"}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: 10,
          padding: "9px 12px",
          // Consistent pane pattern: a distinct header band (card surface) over a flat page body,
          // turning to the in-progress accent when the lane is active.
          background: active ? `color-mix(in srgb, ${accent} 12%, transparent)` : "var(--surface-card)",
          textAlign: "left",
          cursor: "pointer",
        }}
      >
        <span
          style={{
            fontSize: "0.72rem",
            fontWeight: 700,
            color: "var(--text-strong)",
            textTransform: "uppercase",
            letterSpacing: "0.05em",
            minWidth: 62,
          }}
        >
          {/* Combined lanes span two lifecycle nodes, so their heading names both: the ship lane
              is deploy / promote, and the plan lane opens with intake (the PO's overview/nfrs) then
              the sprint planning proper – intake / plan. */}
          {laneId === "deploy" ? "deploy / promote" : laneId === "plan" ? "intake / plan" : laneId}
        </span>
        {/* The ratio is suppressed once a lane is complete. "1/7 steps · complete" contradicts
            itself, and the ratio is the half that's misleading: steps that never light are
            invisible to it, so it under-reports a lane that genuinely finished. Keep it while
            the number is actionable (you're watching progress), drop it once it isn't. It
            stays reachable as the dot strip's tooltips. */}
        {complete ? null : (
          <span style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>
            {reached}/{lightable.length} steps
          </span>
        )}
        <span style={{ fontSize: "0.68rem", color: statusColor, fontWeight: active ? 700 : 500 }}>
          · {statusLabel}
        </span>
        {/* Dot strip: the whole lane's shape at a glance, so a collapsed lane still says
            something more specific than a fraction. Each dot carries its step's ROLE-AGENT colour
            (a gate its gate colour, a roleless terminal a neutral); dim until its step is REACHED
            (done or current), then lit; the CURRENT step's dot FLASHES (a glow pulse in its colour).
            The combined deploy lane splits its dots into the deploy vs promote sections. */}
        <span style={{ display: "flex", alignItems: "center", gap: 3, marginLeft: "auto" }}>
          {(() => {
            const dot = (s: LaneStep) => {
              // Dumb map: the card's semantic state (deriveCardStates) -> dot style. BINARY — exactly
              // one card is a current-* (it flashes, full opacity); every other is `base`, rendered at
              // ONE uniform opacity. No dim/faint/done gradations.
              const cs = cardStates.get(s.id) ?? "base";
              // When the current locus is a COLLAPSED deploy step hosted by THIS dot, flash it in the
              // collapsed step's role colour (driver/navigator invoked), even though the box's own role
              // differs – the host box has no separate dot otherwise.
              const collapsedHere = currentStep && COLLAPSE[currentStep]?.host === s.id ? COLLAPSE[currentStep] : null;
              // An escalation raised from a COLLAPSED step flashes its HOST dot red (same as the box).
              const escCollapsedHere = escStep && COLLAPSE[escStep]?.host === s.id;
              const current = escCollapsedHere || collapsedHere != null || cs !== "base";
              const flash = current;
              const dotColor = escCollapsedHere
                ? "var(--status-critical)"
                : collapsedHere
                ? colorForRole(collapsedHere.role)
                : cs === "current-escalation"
                  ? "var(--status-critical)"
                  : cs === "current-gate"
                    ? "var(--status-gate)"
                    : s.role
                      ? colorForRole(s.role)
                      : s.gate
                        ? "var(--border-strong)"
                        : "var(--border-strong)";
              return (
                <span
                  key={s.id}
                  title={`${s.label} — ${s.sub}`}
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: s.gate ? 1 : "50%",
                    background: dotColor,
                    opacity: current ? 1 : BASE_OPACITY,
                    transform: s.gate ? "rotate(45deg)" : undefined,
                    // The active/parked light FLASHES (opacity pulse — a box-shadow glow would be
                    // clipped by the card's overflow:hidden).
                    ...(flash ? { animation: "lightflash 1.1s ease-in-out infinite" } : {}),
                  }}
                />
              );
            };
            // No dot for raise-to-HIL terminals (escalation) or collapsed deploy steps (they fold into
            // their host box's dot, recoloured above when active).
            const steps = lane.steps.filter((s) => !s.escalation && !COLLAPSE[s.id]);
            if (laneId === "deploy") {
              const deploySteps = steps.filter((s) => !PROMOTE_STEP_IDS.has(s.id));
              const promoteSteps = steps.filter((s) => PROMOTE_STEP_IDS.has(s.id));
              return (
                <>
                  {deploySteps.map(dot)}
                  <span aria-hidden title="deploy · promote" style={{ width: 1, height: 9, background: "var(--border-strong)", margin: "0 3px", flex: "none" }} />
                  {promoteSteps.map(dot)}
                </>
              );
            }
            // The plan lane opens with INTAKE (the PO's overview/nfrs) then sprint PLANNING; split the
            // dots the same way the deploy lane splits deploy vs promote.
            if (laneId === "plan") {
              const intakeSteps = steps.filter((s) => INTAKE_STEP_IDS.has(s.id));
              const planSteps = steps.filter((s) => !INTAKE_STEP_IDS.has(s.id));
              return (
                <>
                  {intakeSteps.map(dot)}
                  <span aria-hidden title="intake · plan" style={{ width: 1, height: 9, background: "var(--border-strong)", margin: "0 3px", flex: "none" }} />
                  {planSteps.map(dot)}
                </>
              );
            }
            return steps.map(dot);
          })()}
        </span>
        {/* Collapse affordance at the far right of the header band. */}
        <span aria-hidden style={{ fontSize: "0.7rem", color: "var(--text-faint)", marginLeft: 2, width: 10, textAlign: "center" }}>{collapsed ? "▸" : "▾"}</span>
      </div>

      {collapsed ? null : (
        <div style={{ borderTop: `1px solid var(--border-default)`, padding: "10px 12px" }}>
          <LaneSvg laneId={laneId} lane={lane} done={done} currentStep={currentStep} escStep={escStep} cardStates={cardStates} state={state} onOpenRole={onOpenRole} />
        </div>
      )}
    </div>
  );
}

// --------------------------------------------------------------------------- the graph

const ROW_GAP = 54; // vertical room between the build lane's two rows, for the connecting arrows + labels
const TOP_LANE = 16; // headroom ABOVE row 0 so a backward loop arc (REVIEW→RED) is not cropped

function LaneSvg({
  laneId,
  lane,
  done,
  currentStep,
  escStep,
  cardStates,
  state,
  onOpenRole,
}: {
  laneId: LaneId;
  lane: Lane;
  done: Set<string>;
  currentStep: string | null;
  escStep: string | null;
  cardStates: Map<string, CardState>;
  state: DashboardState;
  onOpenRole?: (role: string, stepId: string) => void;
}) {
  // The BUILD lane is a fixed 3-row grid (col = grid slot, so steps ALIGN across rows): row 0 is
  // the happy path, row 1 is ASSESS placed directly under VERIFY (col 2), row 2 is the fan-out
  // (repair/perm/hil) centred under assess. Every other lane is a single row in declared order.
  const pos = new Map<string, { x: number; y: number; row: number; col: number }>();
  // y is filled in AFTER we know how much top headroom this lane actually needs (see topLane below).
  const place = (id: string, row: number, col: number) =>
    pos.set(id, { x: PAD + col * (STEP_W + GAP), y: 0, row, col });
  let nRows: number;
  if (laneId === "build") {
    // ONE horizontal row: the driver's repair + permissive-green are drawn AFTER refactor (not a 2nd
    // row), reached by the Navigator's yellow branch arms (review -> repair / perm), and perm flows to
    // the acceptance gate. Raise-to-HIL (b-hil) is not drawn – a raise flashes its SOURCE step red.
    const grid = BUILD_LANE_GRID;
    lane.steps.filter((s) => !s.escalation).forEach((s) => place(s.id, ...(grid[s.id] ?? [0, 0])));
    nRows = 1;
  } else if (laneId === "deploy") {
    // The combined ship lane, also a 3-row grid. Row 0 is the happy path with a one-column GAP
    // (col 3) between the Deploy section (dp-deploy…dp-gate) and the Promote section (dp-pr…
    // dp-merge) — LaneGraph draws a divider + section labels there so the single lane reads as two
    // phases. dp-gate→dp-pr therefore skips the empty gap column (arc-below, handled by `edge`).
    // Row 1 is the deploy-verify self-heal: dp-assess under dp-verify, dp-refactor to its left, and
    // the raise-to-HIL terminal (dp-hil) to the RIGHT of dp-assess (so assess→HIL reads as a straight
    // same-row edge). Two rows total.
    // ONE row. The self-heal (dp-refactor Scope-deploy, dp-assess Assess-deploy) COLLAPSES into the
    // Deploy + Verify boxes (those states flash the box in the driver/navigator colour; see COLLAPSE),
    // and the recovery loop is the yellow dashed verify -> deploy "re-deploy" back-edge. Raise-to-HIL
    // terminals (dp-hil, dp-promote-hil) are not drawn (a raise flashes its source step red).
    const grid: Record<string, [number, number]> = {
      "dp-deploy": [0, 0], "dp-verify": [0, 1], "dp-gate": [0, 2],
      "dp-pr": [0, 4], "dp-ci": [0, 5], "dp-promgate": [0, 6], "dp-merge": [0, 7],
    };
    lane.steps.filter((s) => !s.escalation && !COLLAPSE[s.id]).forEach((s) => place(s.id, ...(grid[s.id] ?? [0, 0])));
    nRows = 1;
  } else {
    // Every other lane: the main steps run along row 0 in declared order. Raise-to-HIL escalation
    // terminals are NOT drawn as their own box – a raise flashes its SOURCE step red (escalationStepId,
    // e.g. d-nav for a design escalate) + the orchestrator shows the notes – so the lane stays a single
    // row with no dedicated HIL box.
    const mainSteps = lane.steps.filter((s) => !s.escalation);
    mainSteps.forEach((s, c) => place(s.id, 0, c));
    nRows = 1;
  }
  const maxCol = Math.max(0, ...[...pos.values()].map((p) => p.col));

  // Reserve top/bottom headroom ONLY for the arcs a lane actually draws, so a lane with no loops
  // (e.g. plan) doesn't carry dead space above and below its single row. An ABOVE arc is a same-row
  // backward loop on row 0 of a multi-row lane (build's next-cycle); a BELOW arc is any other
  // same-row backward loop, or a forward skip that has to arc under an intervening box.
  let hasAbove = false;
  let hasBelow = false;
  let belowLabeled = false; // a below arc that carries a text label needs extra room for it
  let maxBelowSpan = 0; // deepest forward below-arc (# boxes it spans) – forward arcs stagger by span
  const spanBetween = (p: { row: number; col: number }, q: { row: number; col: number }) =>
    [...pos.values()].filter((v) => v.row === p.row && v.col > p.col && v.col < q.col).length;
  const considerArc = (from: string, to: string, label?: string) => {
    const p = pos.get(from);
    const q = pos.get(to);
    if (!p || !q || p.row !== q.row) return;
    if (q.col < p.col) {
      // An unlabeled backward hop (the build next-cycle loop) arcs to the TOP; a labeled branch
      // back-edge (design revise) arcs below.
      if (!label) hasAbove = true;
      else {
        hasBelow = true;
        belowLabeled = true;
      }
    } else if (q.col > p.col) {
      const between = spanBetween(p, q);
      if (between > 0) {
        hasBelow = true;
        if (label) belowLabeled = true;
        maxBelowSpan = Math.max(maxBelowSpan, between);
      }
    }
  };
  lane.edges.forEach(([f, t]) => considerArc(f, t));
  lane.backEdges.forEach(([f, t, label]) => {
    // The design lane's d-nav → d-spec "revise" back-edge is NOT drawn as an arc – it is the amber
    // revise BUS below the row (its own `busBand`). Counting it here too would double-reserve a whole
    // labeled-arc band (the old reason the design lane towered over the others), so skip it.
    if (laneId === "design" && f === "d-nav" && t === "d-spec") return;
    considerArc(f, t, label);
  });
  const topLane = hasAbove ? TOP_LANE : 8;
  // A labeled below arc needs the full band; an unlabeled one only needs room for the ~16px dip.
  // Forward arcs stagger deeper by span (the assess fan-out: review -> repair / perm / accept), so
  // reserve for the deepest. The design revise BUS gets its own fixed band (up-arrows + label below).
  const belowStagger = maxBelowSpan > 1 ? (maxBelowSpan - 1) * 12 : 0;
  const busBand = laneId === "design" ? 30 : 0;
  const backLaneH = (hasBelow ? (belowLabeled ? BACK_LANE_H : 20) : 8) + belowStagger + busBand;
  for (const p of pos.values()) p.y = PAD + topLane + p.row * (STEP_H + ROW_GAP);

  const width = PAD * 2 + (maxCol + 1) * STEP_W + maxCol * GAP;
  const height = PAD * 2 + topLane + nRows * STEP_H + (nRows - 1) * ROW_GAP + backLaneH;
  const cx = (id: string) => pos.get(id)!.x + STEP_W / 2;
  const cy = (id: string) => pos.get(id)!.y + STEP_H / 2;

  // Deploy lane only: a subtle vertical divider + "deploy" / "promote" section labels in the gap
  // column, so the one combined lane visibly reads as its two phases. Everything derives from the
  // placed boxes, so it tracks the layout automatically.
  const deploySep =
    laneId === "deploy" && pos.has("dp-gate") && pos.has("dp-pr")
      ? (() => {
          const gate = pos.get("dp-gate")!;
          const pr = pos.get("dp-pr")!;
          return {
            x: (gate.x + STEP_W + pr.x) / 2,
            top: PAD + topLane - 3,
            // Through the last row (self-heal / HIL), not just row 0, so the divider spans the lane.
            bottom: PAD + topLane + nRows * STEP_H + (nRows - 1) * ROW_GAP + 8,
            labelY: PAD + topLane - 9,
            deployMid: (pos.get("dp-deploy")!.x + gate.x + STEP_W) / 2,
            promoteMid: (pr.x + pos.get("dp-merge")!.x + STEP_W) / 2,
          };
        })()
      : null;

  // Route ONE edge from its two endpoint boxes: same-row forward = a straight line; same-row
  // backward (REVIEW→RED, the next dev loop) = an arc ABOVE the row so it never crosses the row
  // below; cross-row = an elbow that drops/rises between the two rows. Branch (failure-arm) edges
  // are amber + dashed and carry their label; happy-path edges go green once traversed.
  const edge = (
    from: string,
    to: string,
    o: { branch?: boolean; label?: string; enterSide?: "left" | "right"; dropFrac?: number; labelBelow?: boolean },
  ) => {
    const p = pos.get(from);
    const q = pos.get(to);
    if (!p || !q) return null;
    // Happy-path edges are all uniform grey (no traversed-vs-not distinction); only branch/failure
    // edges stand out in amber. Progress reads from the pulsing active step, not the edges.
    const sameRow = p.row === q.row;
    // The build dev-loop back-edge (REVIEW/refactor → RED, a same-row backward hop) reads GREEN so
    // its dashed line matches its "next cycle" label; branch/failure edges are amber; every other
    // happy-path edge is grey.
    const nextCycle = sameRow && q.col < p.col && !o.branch;
    // An edge whose TARGET is a raise-to-HIL escalation terminal is RED, not the amber of the
    // recoverable failure branches (assess -> repair/perm) , escalating to a human is not a self-heal.
    const toEscalation = lane.steps.find((s) => s.id === to)?.escalation === true;
    const stroke = o.branch
      ? toEscalation
        ? "var(--status-critical)"
        : "var(--status-warning)"
      : nextCycle
        ? "var(--status-good-text)"
        : "var(--border-strong)";
    const marker = o.branch
      ? toEscalation
        ? "url(#lg-arrow-escalation)"
        : "url(#lg-arrow-branch)"
      : nextCycle
        ? "url(#lg-arrow-cycle)"
        : "url(#lg-arrow)";
    let d: string;
    let lx = 0;
    let ly = 0;
    if (sameRow && q.col === p.col + 1) {
      // adjacent forward: straight line
      d = `M ${p.x + STEP_W} ${cy(from)} H ${q.x - 4}`;
      lx = (p.x + STEP_W + q.x) / 2;
      ly = cy(from) - 4;
    } else if (sameRow && q.col > p.col) {
      // Forward but skips column(s). If a BOX sits in between (assess→perm over repair) arc BELOW so
      // the line never crosses it (a phantom edge); if the skipped column is EMPTY (the deploy→promote
      // gap) draw a straight HORIZONTAL line across it, through the section divider.
      const intervening = [...pos.values()].some((v) => v.row === p.row && v.col > p.col && v.col < q.col);
      if (!intervening) {
        d = `M ${p.x + STEP_W} ${cy(from)} H ${q.x - 4}`;
        lx = (p.x + STEP_W + q.x) / 2;
        ly = cy(from) - 4;
      } else {
        // Stagger by span: a longer forward arc (more boxes under it) sits deeper, so the assess
        // fan-out lines (review -> repair / perm / accept) don't stack at one depth. AND stagger the
        // DOWN-line across the source box (dropFrac) so the siblings don't share one vertical either.
        const between = spanBetween(p, q);
        const yy = p.y + STEP_H + 14 + (between - 1) * 12;
        const dropX = p.x + STEP_W * (o.dropFrac ?? 0.5);
        d = `M ${dropX} ${p.y + STEP_H} V ${yy} H ${cx(to)} V ${q.y + STEP_H}`;
        lx = (dropX + cx(to)) / 2;
        // Label just ABOVE its own run: below it, the label sat on the next (deeper) fan-out line and
        // read as that line's label. The 12px stagger leaves room for it under the line above.
        ly = yy - 2;
      }
    } else if (sameRow) {
      // Backward same-row loop. In a multi-row lane, row 0's loop (REVIEW→RED) arcs ABOVE, into the
      // TOP_LANE headroom (never crossing the row below); a single-row lane's loop (design's
      // navigator→spec-author revise) arcs BELOW, into the reserved BACK_LANE_H. Either way it stays
      // inside the viewBox – the crop was a backward arc routed to a negative y.
      const above = !o.branch; // the next-cycle loop (non-branch) arcs to the TOP; a branch revise below
      const yy = above ? p.y - 16 : p.y + STEP_H + 16;
      d = `M ${cx(from)} ${above ? p.y : p.y + STEP_H} V ${yy} H ${cx(to)} V ${above ? q.y : q.y + STEP_H}`;
      lx = (cx(from) + cx(to)) / 2;
      ly = above ? yy - 3 : yy + 9;
    } else if (q.row > p.row && o.enterSide) {
      // Drop into the lower row, then run horizontally into the target's LEFT or RIGHT edge. The
      // promote fail lines converge on the promote-side raise-to-HIL from both sides – prepare-pr
      // enters the left edge, merge the right – so the two arrows don't stack on one face.
      const endX = o.enterSide === "right" ? q.x + STEP_W + 4 : q.x - 4;
      d = `M ${cx(from)} ${p.y + STEP_H} V ${cy(to)} H ${endX}`;
      lx = (cx(from) + endX) / 2;
      ly = cy(to) - 4;
    } else if (q.row > p.row) {
      const yy = (p.y + STEP_H + q.y) / 2; // drop into the lower row
      // The vertical drop leaves the box at `dropFrac` across its bottom edge (default centre). The
      // build fan-out spreads its drops — regression at 1/3, genuine at 2/3 — so the arrows have
      // room between them instead of stacking on one centre column.
      const dropX = p.x + STEP_W * (o.dropFrac ?? 0.5);
      d = `M ${dropX} ${p.y + STEP_H} V ${yy} H ${cx(to)} V ${q.y - 4}`;
      lx = (dropX + cx(to)) / 2;
      // Labels sit above the horizontal run by default; supersession's centred drop sits its label
      // BELOW so it clears the regression/genuine labels above the fan-out lines.
      ly = o.labelBelow ? yy + 11 : yy - 3;
    } else {
      const yy = (q.y + STEP_H + p.y) / 2; // rise into the upper row
      d = `M ${cx(from)} ${p.y} V ${yy} H ${cx(to)} V ${q.y + STEP_H + 4}`;
      lx = (cx(from) + cx(to)) / 2;
      ly = yy - 3;
    }
    const dashed = o.branch || (sameRow && q.col < p.col);
    // A happy-path same-row backward edge is the cycle loop (build's REVIEW→RED) – label it
    // "next cycle" so the green line reads as the next dev loop, not a re-verify. Branch labels
    // (verify fails / regression / re-verify) stay amber; the cycle-loop label is neutral.
    const labelText = o.label ?? (sameRow && q.col < p.col && !o.branch ? "next cycle" : undefined);
    // Branch labels (verify fails / regression / re-verify) are amber; the happy-path "next cycle"
    // label reads green to match its loop line – not muted.
    const labelFill = o.branch ? (toEscalation ? "var(--status-critical-text)" : "var(--status-warning-text)") : "var(--status-good-text)";
    return (
      <g key={`${from}->${to}`}>
        <path
          d={d}
          fill="none"
          style={{ stroke }}
          strokeWidth={1.4}
          strokeDasharray={dashed ? "4 3" : undefined}
          markerEnd={marker}
          opacity={o.branch ? 0.85 : 1}
        />
        {labelText ? (
          <text x={lx} y={ly} textAnchor="middle" style={{ fontSize: 7.5, fill: labelFill, fontFamily: font.sans }}>
            {labelText}
          </text>
        ) : null}
      </g>
    );
  };

  return (
    <div style={{ overflowX: "auto" }}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        style={{ display: "block", minWidth: Math.min(width, 720), maxHeight: height + 16 }}
        role="img"
        aria-label={lane.title}
      >
        <defs>
          <marker id="lg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0,0 L10,5 L0,10 z" style={{ fill: "var(--border-strong)" }} />
          </marker>
          <marker id="lg-arrow-branch" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
            <path d="M0,0 L10,5 L0,10 z" style={{ fill: "var(--status-warning)" }} />
          </marker>
          <marker id="lg-arrow-escalation" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto">
            <path d="M0,0 L10,5 L0,10 z" style={{ fill: "var(--status-critical)" }} />
          </marker>
          <marker id="lg-arrow-cycle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0,0 L10,5 L0,10 z" style={{ fill: "var(--status-good-text)" }} />
          </marker>
        </defs>

        {deploySep ? (
          <g>
            <line
              x1={deploySep.x}
              y1={deploySep.top}
              x2={deploySep.x}
              y2={deploySep.bottom}
              style={{ stroke: "var(--border-strong)" }}
              strokeWidth={1}
              strokeDasharray="3 4"
              opacity={0.6}
            />
            {(["deploy", "promote"] as const).map((label) => (
              <text
                key={label}
                x={label === "deploy" ? deploySep.deployMid : deploySep.promoteMid}
                y={deploySep.labelY}
                textAnchor="middle"
                style={{
                  fontSize: 7.5,
                  fill: "var(--text-faint)",
                  fontFamily: font.sans,
                  textTransform: "uppercase",
                  letterSpacing: "0.09em",
                }}
              >
                {label}
              </text>
            ))}
          </g>
        ) : null}

        {lane.edges.map(([from, to]) => edge(from, to, { dropFrac: from === "b-review" && to === "b-accept" ? REVIEW_DROP["b-accept"] : undefined }))}
        {/* The design revise is drawn as a BUS (below), not a single arc, so skip its back-edge here. */}
        {lane.backEdges
          .filter((be) => !(laneId === "design" && be[0] === "d-nav" && be[1] === "d-spec"))
          .map((be) =>
          edge(be[0], be[1], {
            branch: true,
            label: be[2],
            // Promote fail lines converge on the promote-side raise-to-HIL: prepare-pr enters its
            // LEFT edge, merge its RIGHT edge; wait-ci (directly above) drops into the top.
            enterSide:
              be[1] === "dp-promote-hil"
                ? be[0] === "dp-merge"
                  ? "right"
                  : be[0] === "dp-pr"
                    ? "left"
                    : undefined
                : undefined,
            // Spread the build review/assess/rebase fan-out evenly across review's bottom edge so no two
            // down-lines share a vertical (REVIEW_DROP); with the span-depth stagger the four lines separate.
            dropFrac: be[0] === "b-review" ? REVIEW_DROP[be[1]] : undefined,
            // Supersession's centred drop sits its label BELOW the horizontal fan-out lines so it
            // doesn't collide with the regression/genuine labels above.
            labelBelow: be[0] === "b-review" && be[1] === "b-perm",
          }),
        )}

        {/* DESIGN revise bus: the Navigator can send the design back to ANY earlier role on findings, so
            instead of one arrow it drops to a horizontal amber dashed BUS below the row with an up-arrow
            into each role box (spec-author, UX, architect, DBA, test-strategist). */}
        {laneId === "design" &&
          (() => {
            const nav = pos.get("d-nav");
            if (!nav) return null;
            // Every role-bearing design step the navigator can revise back to – EXCLUDING the first
            // spec-author box (d-breakdown, the initial breakdown): revise targets the authors from the
            // spec onward, not the breakdown.
            const roles = lane.steps.filter(
              (s) => s.role && s.id !== "d-nav" && s.id !== "d-breakdown" && pos.has(s.id) && pos.get(s.id)!.col < nav.col,
            );
            if (roles.length === 0) return null;
            const busY = Math.max(...roles.map((s) => pos.get(s.id)!.y + STEP_H), nav.y + STEP_H) + 16;
            const leftX = Math.min(...roles.map((s) => cx(s.id)));
            const amber = "var(--status-warning)";
            const dash = { fill: "none" as const, stroke: amber, strokeWidth: 1.5, strokeDasharray: "4 3", opacity: 0.85 };
            return (
              <g>
                {/* the Navigator feeds the bus, then the bus runs back under every role */}
                <path d={`M ${cx("d-nav")} ${nav.y + STEP_H} V ${busY} H ${leftX}`} {...dash} />
                {/* one up-arrow into each role box the navigator can revise back to */}
                {roles.map((s) => (
                  <path key={s.id} d={`M ${cx(s.id)} ${busY} V ${pos.get(s.id)!.y + STEP_H + 4}`} {...dash} markerEnd="url(#lg-arrow-branch)" />
                ))}
                <text x={(cx("d-nav") + leftX) / 2} y={busY + 11} textAnchor="middle" fontSize={8.5} fill="var(--status-warning-text)">
                  revise on findings
                </text>
              </g>
            );
          })()}

        {lane.steps.filter((s) => !s.escalation && !COLLAPSE[s.id]).map((s) => {
          // When the current locus is a COLLAPSED deploy step hosted by THIS box, force the box
          // "current" and flash it in the collapsed step's role (driver/navigator being invoked) – the
          // step has no box of its own. (Raise-to-HIL terminals aren't drawn either; a raise flashes its
          // source step red; see escalationStepId.)
          const collapsedHere = currentStep && COLLAPSE[currentStep]?.host === s.id ? COLLAPSE[currentStep] : null;
          // An ESCALATION raised from a collapsed step flashes its HOST box RED (the collapsed step has
          // no box). This is why a deploy-verify raise-to-HIL (source dp-assess → host dp-verify) lights.
          const escCollapsedHere = escStep && COLLAPSE[escStep]?.host === s.id;
          const boxState: StepState = escCollapsedHere ? "escalation-current" : collapsedHere ? "current" : stepState(s, cardStates);
          const flashRole = escCollapsedHere ? null : collapsedHere?.role ?? null;
          // Elapsed / metrics follow the role actually working the box: the collapsed step's role + id
          // while it hosts a collapse, else the box's own step.
          const metaId = collapsedHere ? currentStep! : s.id;
          const metaRole = flashRole ?? (s.id === currentStep ? s.role : null);
          const agent = metaRole ? state.agents.find((a) => a.role === metaRole) : undefined;
          const elapsed = agent?.turnStartTs ? fmtElapsed(Math.max(0, Date.now() - Date.parse(agent.turnStartTs))) : null;
          return (
            <StepBox
              key={s.id}
              step={s}
              x={pos.get(s.id)!.x}
              y={pos.get(s.id)!.y}
              state={boxState}
              flashRole={flashRole}
              // Show the per-step metric whenever the step has EVER run: `laneStepMeta` only has an
              // entry for a step that matched a phase.start (and its turns are cumulative), so a step
              // that ran in an EARLIER cycle – the navigator's review/assess, the driver's refactor –
              // still shows its model·turns even when the current partial cycle has not re-reached it.
              // A step that never ran has no entry, so it still reads pending (no metric).
              meta={state.laneStepMeta?.[metaId] ?? null}
              elapsed={elapsed}
              onOpenRole={onOpenRole}
            />
          );
        })}
      </svg>
    </div>
  );
}

// The box's visual state is a PURE map of its semantic CardState (deriveCardStates, the single source)
// — no gate/laneGate/atLive/state.gates logic here. Dots and boxes read the same card state, so they
// can never disagree. Exactly one card glows; everything else is `base` (one uniform neutral).
const CARD_TO_STEP_STATE: Record<CardState, StepState> = {
  "current-step": "current",
  "current-gate": "gate-current",
  "current-escalation": "escalation-current",
  base: "base",
};

function stepState(s: LaneStep, cardStates: Map<string, CardState>): StepState {
  return CARD_TO_STEP_STATE[cardStates.get(s.id) ?? "base"];
}

// A fail/side path: arcs below the row, labelled, in warning amber so it never reads as the
// happy path. `depth` staggers concentric arcs so multiple back-edges don't overlap.
function BackEdgeArc({
  be,
  xs,
  midY,
  depth,
}: {
  be: BackEdge;
  xs: Map<string, number>;
  midY: number;
  depth: number;
}) {
  const [from, to, label] = be;
  const a = xs.get(from);
  const b = xs.get(to);
  if (a === undefined || b === undefined) return null;
  const y = midY + STEP_H / 2 + 16 + depth * 9;
  const ax = a + STEP_W / 2;
  const bx = b + STEP_W / 2;
  return (
    <g>
      <path
        d={`M ${ax} ${midY + STEP_H / 2} C ${ax} ${y}, ${bx} ${y}, ${bx} ${midY + STEP_H / 2}`}
        fill="none"
        style={{ stroke: "var(--status-warning)" }}
        strokeWidth={1.2}
        strokeDasharray="3 3"
        markerEnd="url(#lg-arrow-branch)"
        opacity={0.75}
      />
      <text
        x={(ax + bx) / 2}
        y={y - 1}
        textAnchor="middle"
        style={{ fontSize: 7.5, fill: "var(--status-warning-text)", fontFamily: font.sans }}
      >
        {label}
      </text>
    </g>
  );
}

function StepBox({
  step,
  x,
  y,
  state,
  flashRole,
  meta,
  elapsed,
  onOpenRole,
}: {
  step: LaneStep;
  x: number;
  y: number;
  state: StepState;
  // When set, the "current" glow/tint uses THIS role's colour instead of the step's own – a collapsed
  // deploy step (Scope-deploy/Assess-deploy) flashing its host box (Deploy/Verify) in driver/navigator.
  flashRole?: string | null;
  meta?: LaneStepMeta | null;
  elapsed?: string | null; // current step only: formatted time since the turn started
  onOpenRole?: (role: string, stepId: string) => void;
}) {
  const isGate = step.gate === true;

  // Colour comes from WHICH kind of thing is the current locus — the ONE focus decides it:
  //   active turn ("current")        → the agent's colour (or accent if roleless)
  //   parked gate ("gate-current")   → purple
  //   parked escalation ("escalation-current") → critical red
  //   everything else — a passed or upcoming gate, an inactive escalation terminal, a done step —
  //   is NEUTRAL. Purple/red never linger on a gate/terminal the run has moved past; only the
  //   currently-parked one lights. All three get the WHITE pulse + thick border (the `highlighted`).
  const active = state === "current"; // the current turn
  const gateWaiting = state === "gate-current"; // the parked human gate
  const escalationActive = state === "escalation-current"; // the escalation the run is parked on
  const highlighted = active || gateWaiting || escalationActive;
  // The active glow colour: a collapsed step's `flashRole` (driver/navigator invoked in the host box)
  // wins over the box's own role; else the step's role; else accent for a roleless step.
  const activeRole = flashRole ?? step.role;
  const activeColor = activeRole ? colorForRole(activeRole) : "var(--status-accent)";
  const stroke = active
    ? activeColor
    : gateWaiting
      ? "var(--status-gate)"
      : escalationActive
        ? "var(--status-critical)"
        : "var(--border-default)";

  // A LIGHT tint in the locus's own colour. color-mix is required because colorForRole returns a
  // `var(--role-*)` and you cannot append an alpha to a var(). Sits on TOP of the opaque backing
  // rect, so the outside-only white glow is unaffected and nothing bleeds through the tint.
  const fill = active
    ? `color-mix(in srgb, ${activeColor} 7%, transparent)`
    : gateWaiting
      ? "color-mix(in srgb, var(--status-gate) 7%, transparent)"
      : escalationActive
        ? "color-mix(in srgb, var(--status-critical) 7%, transparent)"
        : "var(--surface-inset)";

  // The pulse glows WHITE, exactly like the bubble cards (their softpulse glows in currentColor,
  // which is --text-strong — white on the dark theme). The border, not the glow, carries the colour.
  const glowColor = "var(--text-strong)";

  // A role-bearing step opens that agent's turn drill-down — the SAME behavior as clicking its
  // Current-State bubble. Gate steps (b-accept / p-gate / d-gate / dp-verify) and escalation
  // terminals (b-hil / p-hil / d-hil) carry no role and stay inert. Not gate-controlled: opening a
  // role panel is a safe fallback even with no recorded turn, exactly like the bubble.
  const clickable = step.role != null && !!onOpenRole;
  const open = clickable ? () => onOpenRole!(step.role!, step.id) : undefined;
  const stateLabel = state === "base" ? "idle" : state.replace("gate-", "gate ");
  const title = `${step.label} — ${step.sub}${isGate ? " (human gate)" : ""}${
    step.branch ? " (branch: only on failure)" : ""
  } · ${stateLabel}${clickable ? ` · open ${step.role}'s turn` : ""}`;

  // Per-step agent-card metric: "model · effort · turns" (or "model · turns" when there's no effort),
  // from the step's phase.start + the turns credited to it. Turns are 0 on a replay corpus, so they
  // drop out there. Cost is summarized in the run-vitals card, not per step. filter(Boolean) keeps the
  // separators tight — no buffered gap where a missing part would be.
  const turnsStr = meta && meta.turns > 0 ? `${meta.turns} turn${meta.turns === 1 ? "" : "s"}` : null;
  // Abbreviate the effort label (medium -> med, …) and join the parts with a BARE middot: in the
  // mono metric font a " · " (space-dot-space) reads as a big word gap, so drop the surrounding
  // spaces to keep "model·effort·turns" tight.
  const effortStr = meta && meta.effort ? (EFFORT_ABBREV[meta.effort] ?? meta.effort) : null;
  const modelLine =
    meta && (meta.model || effortStr || turnsStr) ? [meta.model, effortStr, turnsStr].filter(Boolean).join("·") : null;

  return (
    <g
      style={clickable ? { cursor: "pointer" } : {}}
      onClick={open}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={clickable ? `Open ${step.role}'s turn` : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                open!();
              }
            }
          : undefined
      }
    >
      <title>{title}</title>
      {/* The pulse glows OUTSIDE the box only. The drop-shadow rides on this OPAQUE backing rect
          drawn BEHIND the real box (same geometry, filled with the panel's own colour), so its glow
          extends past the edges but is hidden behind the box itself — the interior never pulses, even
          when the box's own fill is a translucent tint (a parked gate's gate-tint). glowpulse animates
          an SVG-honoured drop-shadow in currentColor: the agent's colour, or gate-purple for a parked
          gate. This pulse is the ONLY cue for the active step. */}
      {highlighted ? (
        <rect
          x={x}
          y={y}
          width={STEP_W}
          height={STEP_H}
          rx={isGate ? 4 : 8}
          style={{ fill: "var(--surface-card)", animation: "glowpulse 2s ease-in-out infinite", color: glowColor }}
        />
      ) : null}
      <rect
        x={x}
        y={y}
        width={STEP_W}
        height={STEP_H}
        rx={isGate ? 4 : 8}
        style={{ fill, stroke }}
        strokeWidth={highlighted ? 2.5 : 1.4}
        strokeDasharray={step.branch ? "5 3" : undefined}
      />
      {/* Role bar: the agent's colour as a bar along the TOP edge, tying the card to its bubble.
          Clipped to the box so its top corners share the box's curvature (same rx) instead of
          overhanging the rounded corner. Full strength in EVERY state. Gates have no owner. */}
      {step.role ? (
        <>
          <clipPath id={`lg-clip-${step.id}`}>
            <rect x={x} y={y} width={STEP_W} height={STEP_H} rx={isGate ? 4 : 8} />
          </clipPath>
          <rect
            x={x}
            y={y}
            width={STEP_W}
            height={4}
            clipPath={`url(#lg-clip-${step.id})`}
            style={{ fill: colorForRole(step.role) }}
          />
        </>
      ) : null}
      <text
        x={x + STEP_W / 2}
        y={y + 14}
        textAnchor="middle"
        style={{
          fontSize: 9,
          fontWeight: 700,
          fill: "var(--text-strong)", // the card TITLE is always the strong text colour (white on dark)
          fontFamily: font.sans,
          textTransform: "uppercase",
          letterSpacing: "0.02em",
        }}
      >
        {step.label}
      </text>
      <text
        x={x + STEP_W / 2}
        y={y + 25}
        textAnchor="middle"
        style={{
          fontSize: STEP_BODY_FONT,
          // On the active turn / parked gate the non-white text takes the border colour (the agent's
          // colour for a turn, gate-purple for a parked gate); every `base` box uses the one muted tone.
          fill: highlighted ? stroke : "var(--text-muted)",
          fontFamily: font.sans,
        }}
      >
        {truncate(step.sub, 22)}
      </text>
      {/* Agent card metric: "model · effort · turns" centered (from the step's phase.start + credited
          turns). Only for steps a turn has reached; a deterministic/not-yet-run step shows none. A
          divider rule sets the data half apart from the label. */}
      {modelLine || (active && elapsed) ? (
        <line x1={x + 8} y1={y + 32} x2={x + STEP_W - 8} y2={y + 32} style={{ stroke: "var(--border-default)" }} strokeWidth={0.5} />
      ) : null}
      {modelLine ? (
        <text
          x={x + STEP_W / 2}
          y={y + 42}
          textAnchor="middle"
          // Fit-to-width safety: a long metric (e.g. "sonnet·med·10 turns") would spill past the
          // card, so when the natural mono width exceeds the card's inner width, condense it to fit
          // (lengthAdjust shrinks glyph+spacing). Short lines carry no textLength, so they render at
          // their natural, un-stretched width (no forced spreading).
          {...(modelLine.length * STEP_BODY_FONT * 0.6 > STEP_W - 12
            ? { textLength: STEP_W - 12, lengthAdjust: "spacingAndGlyphs" as const }
            : {})}
          style={{ fontSize: STEP_BODY_FONT, fill: highlighted ? stroke : "var(--text-muted)", fontFamily: font.mono }}
        >
          {truncate(modelLine, 30)}
        </text>
      ) : null}
      {/* Elapsed working DURATION on the active step — moved to the BOTTOM row (turns took its old
          spot on the metric line above), centered, in the active colour. */}
      {active && elapsed ? (
        <text x={x + STEP_W / 2} y={y + 51} textAnchor="middle" style={{ fontSize: STEP_BODY_FONT, fill: stroke, fontFamily: font.mono }}>
          {elapsed}
        </text>
      ) : null}
    </g>
  );
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}
