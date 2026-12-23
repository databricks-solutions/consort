"use client";

import { useState } from "react";
import type { DashboardState } from "@/lib/types";
import { font, radius } from "@/lib/theme";
import { LIFECYCLE_GATE_KEYS } from "@/lib/gates";
import { featureTag } from "./AgentLogReplay";
import { laneStatusLabel } from "@/lib/lane-status";

// The scrum-master / orchestrator coordination panel (the template's top `.lane` box): what the
// deterministic driver is doing right now — its current dispatch, the story it is driving, the run's
// turn/cost tally, and the lifecycle HIL gates for that story. Everything is derived from the folded
// state, so it works live and scrubbed alike.

// The HIL gates the run passes, in lifecycle order. test_list is a design SUB-gate, not one of the
// human decision points shown here.
// The lifecycle HIL gates, in order — derived from the ONE gate registry (lib/gates.ts). The
// backlog gate is lane-only (no lifecycle node), so it is absent here; the run parking at it still
// glows the card purple via the focus, it just has no bubble on this row.
const GATE_ORDER: readonly string[] = LIFECYCLE_GATE_KEYS;

// Each gate's status FOR THE CURRENT STORY, derived from the log so the bubbles reset when the story
// changes instead of showing every gate ever opened. `plan` is sprint-level (not story-scoped); the
// rest reset per story — a gate the current story hasn't reached yet is absent (→ "upcoming").
/** The status line for a selected feature whose lane has no folded state yet (a queued feature in a serial
 *  sprint): its own lane status, never the running feature's. */
/** The failure text the orchestrator box shows for a selected lane that STOPPED on an error with no
 *  escalation in its fold (an aborted drive: Action Tracker F5's stalled deploy gate showed nothing),
 *  truncated for the card. Null when the lane did not fail, has no recorded error, or a blocker already
 *  explains it. */
export function failedLaneDetail(
  lane: { status: string; error?: string | null } | null | undefined,
  blockerCount: number,
): string | null {
  if (!lane || lane.status !== "fail" || !lane.error || blockerCount > 0) return null;
  return lane.error.length > 220 ? `${lane.error.slice(0, 220)}…` : lane.error;
}

export function unfoldedLaneStatus(status: string): string {
  return status === "pending" ? `${laneStatusLabel("pending")} · not started yet` : laneStatusLabel(status);
}

export function storyGateStatus(events: DashboardState["recentEvents"], story: string | null): Record<string, "approved" | "pending"> {
  // Raw signal from the log: a gate is "pending" once it surfaces, "approved" if an approval is
  // logged. Scoped to the current story (plan is sprint-level, so never story-filtered).
  const raw: Record<string, "approved" | "pending"> = {};
  for (const e of events) {
    if (e.event !== "gate.surfaced" && e.event !== "gate.approved") continue;
    const md = (e.metadata ?? {}) as Record<string, unknown>;
    const gate = typeof md.gate === "string" ? md.gate : null;
    if (!gate) continue;
    const evStory = typeof md.story === "string" ? md.story : typeof md.subject === "string" ? md.subject : null;
    if (gate !== "plan" && story && evStory && evStory !== story) continue;
    raw[gate] = e.event === "gate.approved" ? "approved" : raw[gate] === "approved" ? "approved" : "pending";
  }
  // INTERIM inference: the kit rarely logs `gate.approved` (see docs/design/kit-gaps-repair-plan.md),
  // so a gate that surfaced would read "pending" forever. But reaching a LATER-lifecycle gate proves
  // the earlier ones were approved — so mark a gate approved once ANY later gate has been reached.
  // The last-reached gate stays "pending" (the run is at it); gates never reached stay "upcoming".
  const out: Record<string, "approved" | "pending"> = {};
  GATE_ORDER.forEach((g, i) => {
    const laterReached = GATE_ORDER.slice(i + 1).some((gj) => raw[gj]);
    if (raw[g] === "approved" || laterReached) out[g] = "approved";
    else if (raw[g] === "pending") out[g] = "pending";
  });
  return out;
}

export function OrchestratorLane({
  state,
  lanes,
}: {
  state: DashboardState;
  /** In a PARALLEL sprint the orchestrator coordinates many lanes and the MAIN board is idle (the work
   *  is in the lanes), so the single-state focus below reads "idle". When the page passes the lane
   *  statuses, the card reflects the OVERALL sprint instead (the most-urgent status + a per-status
   *  breakdown), so a multi-lane run never shows an empty orchestrator. Absent → single-feature run.
   *  Each lane carries its folded `state` so the feature TOGGLE below can show THAT feature's status –
   *  its focus + blocker (e.g. a lane parked at a raise-to-HIL shows its escalation error). */
  lanes?: { featureId: string; status: string; state?: DashboardState | null; error?: string | null }[];
}) {
  // Feature toggle (fan-out only): null = the OVERALL sprint rollup; a featureId = that lane's own
  // folded status (focus + blocker), so you can select e.g. F3 and see its merge-conflict HIL error.
  const [sel, setSel] = useState<string | null>(null);
  const selLane = sel ? (lanes?.find((l) => l.featureId === sel) ?? null) : null;
  // The state whose focus/story/blockers/gates we render: the selected feature's fold, else the main.
  const vs: DashboardState = selLane?.state ?? state;
  // A selected feature with NO folded state yet (a serial sprint's queued feature: its lane corpus does not
  // exist until it starts) shows ITS lane status, never the main board's focus/story/blockers, which
  // belong to whichever feature is running.
  const noFold = sel !== null && selLane !== null && !selLane.state;
  // The orchestrator card shows the dispatch it is on now ("orchestrator START <phase>" + the story
  // it's driving), its status, and the lifecycle gate bubbles. The run tally (turns / stories / cost)
  // lives in the run-vitals card beside it, not here.
  const activity = noFold ? null : vs.orchestratorActivity;
  // The ONE run-position story (authoritative); no re-derivation from active flags / recentEvents.
  const story = noFold ? null : vs.runPosition.story;
  // The card carries the orchestrator's SLATE identity (its role colour), and turns PURPLE only when
  // it's WAITING on a human (an open gate/escalation). It pulses while active or waiting and goes
  // quiet once the run completes. `softpulse` glows in `currentColor`, so `accent` (set as the card
  // colour below) is what tints the pulse; children set their own explicit colours.
  // Read the ONE focus observation instead of re-deriving from laneCurrent/gates/blockers: the run
  // is "waiting on you" when parked at a gate, "coordinating" when a step is actively running. (This
  // is the single source; the lane dots + step cards read the same focus.) When a feature is selected
  // this is ITS fold's focus, so the card shows that feature's status (incl. a raise-to-HIL error).
  const focus = vs.focus;
  // All three states come from the ONE focus: an unresolved HIL escalation (focus "escalation" — a
  // role kicked a problem up, a failed verify that couldn't auto-heal) is the most urgent and turns
  // the card RED; a parked gate (focus "gate") turns it purple; a running step (focus "step") is
  // coordinating. focusOf already ranks escalation > step > gate, so reading focus.kind here needs no
  // separate blockers check — the same key that glows the gate node + flips the transport.
  let issue = focus.kind === "escalation";
  // "Waiting on you" is only an UNapproved gate (status "surfaced"); an "approved" frontier gate is a
  // completed phase at rest, not a pending decision — it reads as idle, not waiting.
  let waiting = focus.kind === "gate" && focus.status === "surfaced";
  let running = focus.kind === "step";
  // PARALLEL ROLLUP: with lane statuses present AND no feature selected, derive the OVERALL status from
  // the lanes (the main focus is idle in a fan-out). Most-urgent wins – a blocked lane (fail) reads as
  // an issue, else any awaiting-you lane (waiting) reads as waiting, else any running lane coordinates –
  // with a per-status breakdown subtitle. When a FEATURE is selected, issue/waiting/running come from
  // ITS fold (above), and the subtitle names the feature instead of the rollup.
  let laneSummary: string | null = null;
  let allDone = false;
  if (!sel && lanes && lanes.length > 0) {
    const count = (s: string) => lanes.filter((l) => l.status === s).length;
    const fail = count("fail"), wait = count("waiting"), run = count("running"), ok = count("ok"), pend = count("pending");
    issue = fail > 0;
    waiting = !issue && wait > 0;
    running = !issue && !waiting && run > 0;
    allDone = ok === lanes.length;
    const parts = [
      run ? `${run} running` : "",
      wait ? `${wait} waiting` : "",
      fail ? `${fail} ${laneStatusLabel("fail")}` : "",
      ok ? `${ok} done` : "",
      pend ? `${pend} queued` : "",
    ].filter(Boolean);
    laneSummary = `${lanes.length} ${lanes.length === 1 ? "lane" : "lanes"} · ${parts.join(" · ")}`;
  } else if (sel) {
    laneSummary = sel;
  }
  // A selected lane that STOPPED on an error is an issue even when its fold carries no escalation.
  if (selLane?.status === "fail") issue = true;
  if (noFold && selLane) {
    issue = selLane.status === "fail";
    waiting = selLane.status === "waiting";
    running = selLane.status === "running";
  }
  // The gate bubbles: the five HIL gates in lifecycle order, scoped to the run-position story. (The
  // old recentEvents rescan existed because activity.story could lag; runPosition.story is now the
  // authoritative current story — a gate.surfaced is itself a drive-position event, so when parked at
  // a gate rp.story already IS that gate's story.)
  const gateStatus: Record<string, "approved" | "pending"> = noFold ? {} : storyGateStatus(vs.recentEvents, story);
  const flashing = issue || waiting || running;
  const accent = issue ? "var(--status-critical)" : waiting ? "var(--status-gate)" : "var(--role-orchestrator)";
  const status = noFold && selLane
    ? unfoldedLaneStatus(selLane.status)
    : issue
    ? "issue"
    : waiting
      ? "waiting on you"
      : running
        ? "coordinating"
        : allDone
          ? "sprint complete"
          : "idle";
  return (
    <div
      style={{
        background: issue ? "var(--status-critical-tint-faint)" : waiting ? "var(--status-gate-tint-faint)" : "var(--surface-card)",
        // Longhands only (no `border` shorthand): the left edge is a 3px accent stripe while the
        // other three sides are 1px, and mixing shorthand with borderLeft warns on rerender.
        borderTop: `1px solid ${flashing ? accent : "var(--border-default)"}`,
        borderRight: `1px solid ${flashing ? accent : "var(--border-default)"}`,
        borderBottom: `1px solid ${flashing ? accent : "var(--border-default)"}`,
        borderLeft: `3px solid ${accent}`,
        borderRadius: radius.panel,
        padding: "10px 14px",
        // Fills its grid cell so it sits level with the run-vitals card beside it (the row supplies
        // the spacing below, not a margin here).
        height: "100%",
        boxSizing: "border-box",
        ...(flashing ? { color: accent, animation: "softpulse 2.2s ease-in-out infinite" } : {}),
      }}
    >
      <div style={{ fontSize: "0.95rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em", color: "var(--text-strong)" }}>
        orchestrator
      </div>
      {/* Feature toggle (fan-out only): "Sprint" = the overall rollup; a feature chip = that lane's own
          status (its focus + blocker – e.g. select F3 to see its merge-conflict HIL error). Each chip is
          tinted by its lane status so a blocked/waiting lane stands out before you even select it. */}
      {lanes && lanes.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
          {[{ featureId: null as string | null, status: "" }, ...lanes].map((l) => {
            const active = sel === l.featureId;
            const tint =
              l.featureId === null
                ? "var(--role-orchestrator)"
                : l.status === "fail" || l.status === "waiting"
                  ? "var(--status-critical)"
                  : l.status === "ok"
                    ? "var(--status-good-text)"
                    : "var(--status-play)";
            return (
              <button
                key={l.featureId ?? "__sprint__"}
                type="button"
                onClick={() => setSel(l.featureId)}
                title={l.featureId ?? "Overall sprint"}
                style={{
                  fontSize: "0.62rem",
                  fontWeight: 700,
                  letterSpacing: "0.03em",
                  padding: "1px 7px",
                  borderRadius: radius.chip,
                  cursor: "pointer",
                  color: active ? "var(--surface-page)" : tint,
                  background: active ? tint : "transparent",
                  border: `1px solid ${tint}`,
                }}
              >
                {l.featureId === null ? "SPRINT" : featureTag(l.featureId)}
              </button>
            );
          })}
        </div>
      ) : null}
      <div
        style={{
          fontSize: "0.9rem",
          fontWeight: 700,
          color: waiting ? "var(--status-gate-text)" : "var(--text-strong)",
          marginTop: 4,
        }}
      >
        {status}
      </div>
      {/* PARALLEL sprint: the per-lane status breakdown, so the overall status above is backed by the
          specific counts (e.g. "3 lanes · 1 running · 2 waiting"). Single-feature runs omit it. */}
      {laneSummary ? (
        <div style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginTop: 3, fontFamily: font.mono }}>{laneSummary}</div>
      ) : null}
      {activity?.action ? (
        <div style={{ fontSize: "0.78rem", color: "var(--text-body)", marginTop: 3, fontFamily: font.mono }}>{activity.action}</div>
      ) : null}
      {story ? (
        <div style={{ fontSize: "0.78rem", fontWeight: 700, color: "var(--status-accent-text)", marginTop: 2 }}>▸ {story}</div>
      ) : null}

      {/* On an ISSUE (unresolved HIL escalation) the card carries the blocker's actionable detail —
          its source, the reason, and which role resolves it — folded in here so the ONE issue surface
          shows WHY the run is blocked and WHO fixes it (this replaced a redundant bottom "Open issues"
          section). The top-ranked blocker matches this focus; any others are counted. */}
      {!noFold && issue && vs.blockers.length > 0
        ? (() => {
            const b = vs.blockers[0];
            const reason = b.reason.length > 220 ? b.reason.slice(0, 220) + "…" : b.reason;
            return (
              <div style={{ marginTop: 6, fontSize: "0.72rem", color: "var(--status-critical-text)", lineHeight: 1.4 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {b.source ? <span style={{ fontWeight: 700, textTransform: "uppercase" }}>{b.source}</span> : null}
                  {b.resolverRole ? (
                    <span style={{ color: "var(--text-muted)" }}>
                      → fix by <strong style={{ color: "var(--status-critical-text)", textTransform: "uppercase" }}>{b.resolverRole}</strong>
                    </span>
                  ) : null}
                  {vs.blockers.length > 1 ? (
                    <span style={{ color: "var(--text-faint)", marginLeft: "auto" }}>+{vs.blockers.length - 1} more</span>
                  ) : null}
                </div>
                <div style={{ marginTop: 3, color: "var(--text-body)" }}>{reason}</div>
              </div>
            );
          })()
        : !noFold && issue && failedLaneDetail(selLane, vs.blockers.length)
          ? (
              // A lane that STOPPED on an error without an escalation (e.g. an aborted drive) has no blocker
              // in its fold; show the coordinator's failure reason so selecting the feature explains it.
              <div style={{ marginTop: 6, fontSize: "0.72rem", color: "var(--status-critical-text)", lineHeight: 1.4 }}>
                <span style={{ fontWeight: 700, textTransform: "uppercase" }}>{laneStatusLabel("fail")}</span>
                <div style={{ marginTop: 3, color: "var(--text-body)" }}>
                  {failedLaneDetail(selLane, vs.blockers.length)}
                </div>
              </div>
            )
          : null}

      {/* The five HIL gates in lifecycle order, scoped to the current story. A gate that has been
          reached is PURPLE — approved (done) and pending alike — with the one the run is parked at
          (focus) pulsing; still-to-come gates are dim grey. Purple, not green, marks a done human
          gate. Resets when the story changes because storyGateStatus only counts the current
          story's gate events. */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
        {GATE_ORDER.map((g) => {
          const st = gateStatus[g];
          const isFocus = !noFold && focus.kind === "gate" && focus.gate === g;
          // Only a SURFACED gate (a live park awaiting you) pulses, the same rule as the card's `waiting`.
          // An APPROVED focus gate is a finished phase's locus (a shipped run rests on its promote gate).
          const parkedHere = isFocus && focus.status === "surfaced";
          const reached = st === "approved" || st === "pending" || isFocus;
          const border = reached ? "var(--status-gate)" : "var(--border-default)";
          const color = reached ? "var(--status-gate-text)" : "var(--text-faint)";
          return (
            <span
              key={g}
              title={`${g} gate — ${st ?? "not yet reached"}${g === "plan" ? " (sprint)" : ""}`}
              style={{
                fontSize: "0.64rem",
                padding: "2px 8px",
                borderRadius: radius.chip,
                border: `1px solid ${border}`,
                color,
                textTransform: "uppercase",
                letterSpacing: "0.03em",
                opacity: st || isFocus ? 1 : 0.5,
                ...(parkedHere ? { animation: "lightflash 1.1s ease-in-out infinite" } : {}),
              }}
            >
              {g}
            </span>
          );
        })}
      </div>
    </div>
  );
}
