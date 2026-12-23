import { NextRequest, NextResponse } from "next/server";
import { readFileSync } from "node:fs";
import { resolveSource } from "@/lib/sources";
import { ReplaySource } from "@/lib/sources/replay";
import { renderToolMarker } from "@/lib/activity";
import { correlate, type TurnIndexEntry } from "@/lib/correlate";
import { roleForEvent } from "@/lib/topology";
import { consortDir, readLaneManifest } from "@/lib/consort";
import { resolveContained } from "@/lib/safepath";
import type { SourceMode } from "@/lib/source";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// GET /api/activity-timeline?mode=live|replay
//
// The FLATTENED agent-log timeline for the transport's LINE granularity (turns are the checkpoints,
// each turn's activity lines are the finer steps). Walks every recorded turn in ordinal order and
// concatenates its activity lines — each tool action (rendered legible) and each reasoning line —
// into one ordered list, tagging each with its turn + role. `turns[]` gives each turn's start index
// into `lines[]`, i.e. the checkpoint positions the transport snaps between.
//
// Gated on the `transcripts` capability (a recorded `turns/` corpus — replay always, or a live build
// recording), exactly like /api/turn; otherwise `{ available: false }`.

const MAX_TURNS = 2000; // safety bound on the ordinal walk

// The step log is the agent's TOOL ACTIONS only (each now carries a human `description`). Reasoning
// prose is deliberately excluded: truncated fragments read as noise, not steps.
interface ActivityLine {
  idx: number; // position in the flattened timeline
  turn: number; // turn ordinal this line belongs to
  role: string | null;
  kind: "tool" | "reasoning" | "test" | "event";
  verb?: string; // tool verb (Edit/Write/Bash/…) — or, for a `test` line, the status (red/green/refactored)
  target?: string; // tool target (file/description/pattern) — or, for a `test` line, the test id
  full?: string; // the UNCLIPPED target, present only when `target` truncated (for a hover title)
  text?: string; // reasoning line
  testId?: string; // `test` line: the test id (so the lightbox can light its bubble when this line is revealed)
  status?: string; // `test` line: the status this test TRANSITIONED to here (red → green → …)
  storyId?: string; // `test` line: the owning story id — test ids recur per story, so the lightbox scopes its tail by this
  featureId?: string; // `test` line: the owning feature id — scoped alongside storyId (story ids also recur across features)
  tsLine?: string; // the line's real timestamp (for the table panel's as-of-playhead read)
  eventIndex?: number; // the event-log index this line maps to — so the board folds EXACTLY here when scrubbed onto it
}

// Turn-internal noise excluded from the scrubber: ONLY the per-turn accounting event + the
// turn-boundary handoff/phase.start the turn header already represents. EVERYTHING else in the
// event log earns its own scrub step — including `reasoning`, which in this system is NOT agent
// prose but STRUCTURED code-emitted milestones (the release-engineer promote ladder prepare-pr /
// wait-ci / merge, orchestrator revise-route, the UX browse notes, the test-strategist per-analyst
// summaries). Dropping `reasoning` made those events UN-REPLAYABLE — the scrubber skipped straight
// over the entire promote sequence because it is logged as reasoning. The rule is: every recorded
// event is reachable on the scrubber, no exceptions; the only things not worth their own step are
// pure accounting (turn.usage) and the handoff/phase.start that the turn checkpoint already marks.
const NOISE_EVENTS: ReadonlySet<string> = new Set(["turn.usage", "phase.start", "handoff"]);

const EVENT_LABEL: Record<string, string> = {
  "cycle.red": "Red",
  "cycle.green": "Green",
  "cycle.verified": "Verify",
  "cycle.review": "Review",
  "gate.surfaced": "Gate",
  "gate.approved": "Gate ✓",
  "gate.rejected": "Gate ✗",
  "deploy.start": "Deploy",
  "deploy.reachable": "Deploy",
  "deploy.verified": "Deployed",
  "verify.passed": "Verified",
  "experiment.cut": "Experiment",
  "experiment.accepted": "Accepted",
  "artifact.written": "Wrote",
  "escalation.raised": "HIL",
  reasoning: "Note",
};

// How ONE event-log entry renders as a scrub step: a test.result becomes a per-test line (so the
// lightbox lights its bubble + the step is colour-coded); everything else is a neutral `event` line
// labelled by its kind, with the event's message as the detail.
function eventDisplay(e: { event?: string; message?: string; metadata?: Record<string, unknown> }): {
  kind: "test" | "event";
  verb: string;
  target: string;
  testId?: string;
  status?: string;
  storyId?: string;
  featureId?: string;
} {
  const ev = e.event ?? "";
  const md = e.metadata ?? {};
  if (ev === "test.result") {
    const tid = typeof md.test_id === "string" ? md.test_id : "";
    const st = typeof md.status === "string" ? md.status : "";
    // Test ids are per-STORY (T1,T2… recur in every story and every feature), so carry the
    // owning story+feature on the line. Without them the lightbox's per-test tail — keyed by id
    // alone — leaked one story's greens onto another story's same-id bubbles (F1's build greens
    // T1-T22 lit up F2's still-pending T1-T22). Both ride in the emit's metadata (run-cycle.ts).
    const story = typeof md.story_id === "string" ? md.story_id : undefined;
    const feat = typeof md.feature_id === "string" ? md.feature_id : undefined;
    return { kind: "test", verb: st, target: tid, testId: tid, status: st, ...(story ? { storyId: story } : {}), ...(feat ? { featureId: feat } : {}) };
  }
  // Drop a leading status word (it duplicates the verb label) and the LEAD test id that `cycle.*`
  // names — e.g. "GREEN T26 [AC1-…]: minimal honest code" → "[AC1-…]: minimal honest code". The lead
  // test is misleading as a per-test marker (the cycle greens them all; the per-test `test.result`
  // lines carry each one), so the line reads as the cycle-level milestone it is.
  const target = (e.message ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:GREEN|RED|VERIFY|REVIEW|REFACTOR)\s+(?:T\d+\s+)?/, "");
  return { kind: "event", verb: EVENT_LABEL[ev] ?? ev, target: target.length > 72 ? `${target.slice(0, 71)}…` : target };
}

export async function GET(req: NextRequest) {
  try {
    const modeParam = req.nextUrl.searchParams.get("mode");
    const requested: SourceMode | undefined = modeParam === "live" || modeParam === "replay" ? modeParam : undefined;
    // `?lane=<featureId>` builds THIS parallel lane's timeline from its mirrored corpus, so the
    // consolidated sprint log can merge the lanes. The path comes from the trusted manifest, never the
    // query (no traversal); an unknown lane id falls through to the main source.
    const laneId = req.nextUrl.searchParams.get("lane");
    let source = resolveSource(requested).source;
    if (laneId) {
      const lane = readLaneManifest()?.lanes.find((l) => l.featureId === laneId);
      if (lane) source = new ReplaySource(lane.recordDir, /* volatile */ true);
    }

    if (!source.capabilities.has("transcripts") || !source.turn || !source.transcript) {
      return NextResponse.json({ available: false, reason: "no turns corpus (transcripts capability absent)", mode: source.mode });
    }

    let lines: ActivityLine[] = [];
    const turns: {
      ordinal: number;
      role: string | null;
      label: string | null;
      startLine: number;
      lineCount: number;
      eventIndex: number | null;
      tsStart: string | null; // the turn's start timestamp (for interpolating a per-line playhead ts)
      tsEnd: string | null; // the next turn's start (turns tile the run), so [tsStart, tsEnd) is this turn's span
    }[] = [];
    const turnDetails: TurnIndexEntry[] = []; // for correlate → each turn's event index

    // Turn ordinals are 0-based and contiguous; walk until the first gap (null) — source-agnostic,
    // no private index access.
    for (let ord = 0; ord < MAX_TURNS; ord++) {
      const turn = source.turn(ord);
      if (!turn) break;
      // correlate() reads ordinal/step/label/kind/role/mode; dir/producedCount/deletedCount are
      // required by the type but unused here, so fill them so the shape is a valid TurnIndexEntry.
      turnDetails.push({ ...turn, dir: "", producedCount: 0, deletedCount: 0 } as TurnIndexEntry);
      const role = (turn.role as string | undefined) ?? null;
      const startLine = lines.length;
      const t = source.transcript(ord);

      for (const raw of t?.tools ?? []) {
        const a = renderToolMarker(raw);
        if (!a.verb) continue;
        lines.push({ idx: lines.length, turn: ord, role, kind: "tool", verb: a.verb, target: a.target, ...(a.full ? { full: a.full } : {}) });
      }

      turns.push({ ordinal: ord, role, label: (turn.label as string | undefined) ?? null, startLine, lineCount: lines.length - startLine, eventIndex: null, tsStart: null, tsEnd: null });
    }

    // Each turn's event-log index (the FIRST event paired to it), so the one line scrubber can move
    // the board's event playhead to the active turn as it crosses into it. Also each turn's START
    // timestamp (that event's ts) + END (the next turn's start), so the client can interpolate a
    // per-line playhead TIMESTAMP within a turn — the only way to resolve finer than a turn, since
    // tool-call lines carry no timestamps of their own.
    try {
      const evs = source.events();
      const eventOf = new Map<number, number>();
      for (const p of correlate(evs, turnDetails).pairings) {
        if (!eventOf.has(p.turnOrdinal)) eventOf.set(p.turnOrdinal, p.eventIndex);
      }
      for (const t of turns) {
        t.eventIndex = eventOf.get(t.ordinal) ?? null;
        t.tsStart = t.eventIndex != null ? (evs[t.eventIndex]?.timestamp ?? null) : null;
      }
      // RESILIENT SCRUB-FOLLOW: correlate() is a per-role cursor, so it can leave a RUN of turns
      // UNPAIRED — a mid-log gap, or (commonly) the live-edge tail where the log runs ahead of the
      // recorded turns (a role-exhausted tail). Those turns' lines then carry NO eventIndex, so the
      // board stops following the scrubber there and snaps to live — the "only the agent steps move"
      // bug. Turns tile the event log in ORDINAL order, so fill every unpaired turn's eventIndex by
      // MONOTONIC interpolation between the surrounding PAIRED anchors (the tail extends toward the live
      // edge, a mid-gap splits its anchors). Then every line maps to an event and the scrub always
      // folds to the playhead. No-op when every turn is already paired (the healthy case stays
      // byte-identical): the snapshot `anchored` skips them.
      const anchored = turns.map((t) => t.eventIndex);
      for (let i = 0; i < turns.length; i++) {
        if (anchored[i] != null) continue;
        let lo = i - 1;
        while (lo >= 0 && anchored[lo] == null) lo--;
        let hi = i + 1;
        while (hi < turns.length && anchored[hi] == null) hi++;
        const a = lo >= 0 ? anchored[lo]! : 0;
        const b = hi < turns.length ? anchored[hi]! : evs.length;
        const run = hi - (lo + 1); // unpaired turns in this gap
        const j = i - (lo + 1); // this turn's position within the gap (0-based)
        turns[i].eventIndex = Math.min(evs.length - 1, Math.round(a + ((b - a) * (j + 1)) / (run + 1)));
      }
      // Enforce a MONOTONIC non-decreasing eventIndex across ordinals: turns tile the event log in
      // order, so a later turn's event is never earlier. correlate()'s per-role cursor can still pair a
      // few anchors slightly out of order; left as-is the scrubber would jitter BACKWARD on those. Clamp
      // each to the running max so scrubbing forward only advances and scrubbing back only rewinds.
      let maxEv = -1;
      for (const t of turns) {
        if (t.eventIndex == null) continue;
        if (t.eventIndex < maxEv) t.eventIndex = maxEv;
        else maxEv = t.eventIndex;
        t.tsStart = evs[t.eventIndex]?.timestamp ?? null;
      }
      for (let i = 0; i < turns.length; i++) turns[i].tsEnd = turns[i + 1]?.tsStart ?? turns[i].tsStart;
    } catch {
      /* correlation is best-effort; leave eventIndex/ts null so the board just doesn't follow */
    }

    // Give EVERY event-log entry (minus turn-noise, see NOISE_EVENTS) its OWN step, carrying its event
    // index, so the scrubber can land on cycle.verified / cycle.green / gate.* / deploy.* / test.result
    // etc. and the board folds EXACTLY onto that event — lighting that stage. Each turn's agent
    // tool-steps keep the turn's own event index (the role working); the events in the turn's range
    // [eventIndex, nextTurn.eventIndex) are woven in after them, each with its own index. This replaces
    // the turn-only scrubber, where non-turn events (the Verify step especially) had no position.
    try {
      const evs = source.events();
      const started = turns.filter((t) => t.eventIndex != null).sort((a, b) => a.eventIndex! - b.eventIndex!);
      const rangeEnd = new Map<number, number>(); // turn ordinal → exclusive end index of its event range
      for (let i = 0; i < started.length; i++) rangeEnd.set(started[i].ordinal, started[i + 1]?.eventIndex ?? evs.length);
      const toolByTurn = new Map<number, ActivityLine[]>();
      for (const l of lines) (toolByTurn.get(l.turn) ?? toolByTurn.set(l.turn, []).get(l.turn)!).push(l);
      const rebuilt: ActivityLine[] = [];
      for (const t of turns) {
        t.startLine = rebuilt.length;
        for (const tl of toolByTurn.get(t.ordinal) ?? [])
          rebuilt.push({ ...tl, idx: rebuilt.length, eventIndex: t.eventIndex ?? undefined });
        if (t.eventIndex != null) {
          const end = rangeEnd.get(t.ordinal) ?? evs.length;
          for (let i = t.eventIndex; i < end; i++) {
            const raw = evs[i];
            const e = raw as { event?: string; message?: string; timestamp?: string; role?: string | null; metadata?: Record<string, unknown> } | undefined;
            if (!e || NOISE_EVENTS.has(e.event ?? "")) continue;
            // A woven milestone takes its LANE-STEP actor, NOT the turn-agent's role: these events fall
            // in the turn's event-range only because their actor has no recorded transcript turn of its
            // own. `roleForEvent` routes through the SAME lane mapping the topology uses, so e.g. a
            // per-test GREEN (honest-GREEN verify) + `cycle.verified` + `deploy.*` attribute to the
            // Release Engineer, a per-test RED to the Navigator — never the enclosing turn's agent.
            // Falls back to the event's own role (a gate → orchestrator/product-owner), then the turn's.
            const evRole = roleForEvent(raw ?? null) ?? (typeof e.role === "string" ? e.role : t.role);
            rebuilt.push({ idx: rebuilt.length, turn: t.ordinal, role: evRole, eventIndex: i, tsLine: e.timestamp, ...eventDisplay(e) });
          }
        }
        t.lineCount = rebuilt.length - t.startLine;
      }
      lines = rebuilt;

      // Re-segment the flattened stream into one "turn" per contiguous run of the SAME actor, so a
      // milestone woven into a neighbouring agent's turn (a release-engineer Verify/Deploy, an
      // orchestrator gate) reads as its OWN turn with its OWN role header — not a chip on the
      // enclosing agent's turn. An agent's tool-work plus its same-role events stay one segment; a
      // different actor's events (role set by roleForEvent above) break out into theirs. On a corpus
      // where the kit still logs cycle.verified BEFORE cycle.green this surfaces as Driver → Release
      // Engineer → Driver; once the kit emits green-then-verify it collapses to Driver → Release
      // Engineer, with no bounce.
      const recRole = new Map(turns.map((t) => [t.ordinal, t.role] as const));
      const recLabel = new Map(turns.map((t) => [t.ordinal, t.label] as const));
      const recTs = new Map(turns.map((t) => [t.ordinal, t.tsStart] as const));
      const segs: typeof turns = [];
      for (const l of lines) {
        const last = segs[segs.length - 1];
        if (last && last.role === l.role && last.ordinal === l.turn) {
          last.lineCount++;
          if (last.eventIndex == null && l.eventIndex != null) last.eventIndex = l.eventIndex;
          if (!last.tsStart && l.tsLine) last.tsStart = l.tsLine;
        } else {
          segs.push({
            ordinal: l.turn,
            role: l.role,
            // the recorded phase label only when the segment IS that turn's own agent; a milestone
            // segment broken out from a different actor carries no recorded label.
            label: recRole.get(l.turn) === l.role ? (recLabel.get(l.turn) ?? null) : null,
            startLine: l.idx,
            lineCount: 1,
            eventIndex: l.eventIndex ?? null,
            tsStart: l.tsLine ?? recTs.get(l.turn) ?? null,
            tsEnd: null,
          });
        }
      }
      for (let i = 0; i < segs.length; i++) segs[i].tsEnd = segs[i + 1]?.tsStart ?? segs[i].tsStart;
      turns.length = 0;
      turns.push(...segs);
    } catch {
      /* best-effort — on any failure the stream stays tool-only */
    }

    // Append the IN-PROGRESS turn from the live sidecar (agent-live.log): a running turn's transcript
    // isn't recorded until it completes, so the recorded turns above LAG the live edge by one turn.
    // The sidecar streams the current turn's tool actions + reasoning as they happen — appending it as
    // the newest turn makes the step panel track the agent working RIGHT NOW, not the last done turn.
    // Only when the current segment is still OPEN (no TURN CLOSE), so a just-recorded turn isn't dup'd.
    // Skipped for a lane build (`?lane=`): the sidecar lives in the MAIN project, so appending it would
    // bleed the main run's in-progress turn into a lane's timeline.
    try {
      const abs = laneId ? null : resolveContained(consortDir(), "agent-live.log");
      if (abs) {
        const text = readFileSync(abs, "utf8");
        const startIdx = text.lastIndexOf("\n=== ");
        const seg = startIdx === -1 ? text : text.slice(startIdx + 1);
        const segLines = seg.split("\n");
        const role = segLines[0]?.match(/TURN START role=(\S+)/)?.[1] ?? null;
        const liveTsStart = segLines[0]?.match(/===\s+(\S+)\s+TURN START/)?.[1] ?? null;
        const closed = seg.includes("TURN CLOSE");
        if (role && !closed) {
          const liveOrd = turns.length ? Math.max(...turns.map((t) => t.ordinal)) + 1 : 0;
          const startLine = lines.length;
          for (const ln of segLines.slice(1)) {
            if (ln.startsWith("  · ")) {
              const a = renderToolMarker(ln.slice(4));
              if (a.verb) lines.push({ idx: lines.length, turn: liveOrd, role, kind: "tool", verb: a.verb, target: a.target, ...(a.full ? { full: a.full } : {}) });
            }
            // reasoning-prose lines are intentionally skipped — the step log is tool actions only,
            // and each tool's own `description` carries the agent's intent (the "reasoning").
          }
          const lineCount = lines.length - startLine;
          if (lineCount > 0) turns.push({ ordinal: liveOrd, role, label: "in progress", startLine, lineCount, eventIndex: null, tsStart: liveTsStart, tsEnd: null });
        }
      }
    } catch {
      /* no live sidecar (replay / no run) — the recorded turns stand alone */
    }

    return NextResponse.json({ available: true, mode: source.mode, total: lines.length, lines, turns });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
