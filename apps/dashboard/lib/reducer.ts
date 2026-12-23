// The mode-independent fold: (events, snapshot inputs) -> DashboardState.
//
// This file does NO I/O. Everything it needs arrives as arguments, which is what makes
// the board evaluable at any point in a run's event log (`upTo`) and what makes the
// whole derivation unit-testable without a scaffolded project on disk.
//
// The same fold serves both dashboard modes: a live tail and a finished replay log use
// an identical event vocabulary (phase.start / handoff / turn.usage / artifact.written /
// gate.surfaced / ...), so nothing here is live-specific.
//
// Time-travel: at the live edge, disk snapshots (next.json + the feature-status CLI) are
// authoritative. Scrubbed back they would be a lie — they describe *now* — so gates,
// stories and the lane are reconstructed from the log prefix instead, which genuinely can
// rewind. Test COUNTS are the one exception: the log carries only the test_ids that had a
// cycle.* event, so there is no honest historical total. `progress.testsHistorical` goes
// false and the UI omits the bar rather than showing a current or invented number.
import {
  AgentLogEvent,
  DashboardState,
  DESIGN_PHASE_NAMES,
  Focus,
  GateInfo,
  Role,
  ROLES,
  SnapshotInputs,
  WaitingOnHuman,
  Blocker,
} from "./types";
import {
  computeDesignPhases,
  computeStories,
  findPendingGate,
  gatesFromLog,
  reduceAgents,
  resolverFor,
  resolverFromRemedy,
  storiesFromLog,
  blockersFromLog,
  featureIdOf,
  featuresFromLog,
  latestOrchestratorActivity,
  runPositionOf,
} from "./derive";
import { LANE_IDS, laneProgress, laneStepMeta, nodeForPhase, passedNodes, reachedThisPass } from "./topology";
import { GATE_ROLE_BY_KEY } from "./gates";

// A Claude session that wrote its transcript within this window counts as "actively
// working" — Consort only logs at turn boundaries, so a long turn otherwise looks frozen.
export const SESSION_ACTIVE_MS = 15_000;

/**
 * How many trailing events the board ships as `recentEvents` — a rolling window of the last N
 * events up to the playhead (scrubbing the transport re-folds up to the new playhead, so the window
 * slides). Capped at 40: the log pane shows the 40 most-recent events, not the whole run, to keep
 * the shipped payload small and the pane scannable. 40 (not 20) so a clicked lane step's most-recent
 * turn is resolvable from this window (latestTurnOrdinalForStep) without a server-side per-step map.
 * (Set to `Number.POSITIVE_INFINITY` to ship the full stream instead.)
 *
 * Exported because a source aligning per-event data to this window (replay's/live's `recentTurns`)
 * derives its start index from the SAME constant — `start = max(0, at - RECENT_EVENT_TAIL)` — so
 * events and their turn ordinals stay index-aligned. A mismatch would shift every row's turn ordinal
 * and silently show the wrong transcript, so they MUST move together.
 */
export const RECENT_EVENT_TAIL = 40;

// Transcript-based permission detection proved too flaky to ship; the gate and escalation
// banners stay on and reliable. Flip to re-enable.
export const ENABLE_PERMISSION_BANNER = false;
export const ENABLE_WAITING_BANNER = false;

// The SINGLE derivation of the run's focus (see DashboardState.focus). Mutually exclusive and
// ordered: an open ESCALATION (a raised-to-human problem) wins — the run is parked on it; then an
// actively-running step (so a lingering pendingGate from an earlier phase never reads as "waiting"
// while a step runs); then the GATE the run is parked at; else idle. This ONE observation is what
// links every surface — the lane node, the lifecycle node, the orchestrator card, and the transport
// WAITING/RAISED all read state.focus rather than recombining laneCurrent / pendingGate / blockers
// themselves. focus.kind "gate" carries the gate key; "escalation" is a raised problem.
export function focusOf(s: {
  topology: Pick<DashboardState["topology"], "laneCurrent" | "activeNode">;
  // The run's FRONTIER gate (the most-recent gate transition) + whether it is still awaiting a
  // decision ("surfaced") or already approved ("approved"). null when the frontier is not a gate.
  // This is what lets focus reflect an APPROVED gate (a completed design) rather than falling back
  // to the last role turn that ran before it — the frontier fully describes itself.
  gateFocus: { gate: string; status: "surfaced" | "approved" } | null;
  blockers: DashboardState["blockers"];
}): Focus {
  if (s.blockers.length > 0) return { kind: "escalation", step: escalationStepId(s.blockers[0], s.topology) };
  if (s.topology.laneCurrent) return { kind: "step", lane: s.topology.laneCurrent.lane, step: s.topology.laneCurrent.step };
  if (s.gateFocus) return { kind: "gate", gate: s.gateFocus.gate, status: s.gateFocus.status };
  return { kind: "idle" };
}

// The step an open escalation was RAISED FROM – the working box that flashes red (the "HIL = red
// outline on the live box" language, shared with the gate current-HIL). It is the escalation's SOURCE
// step, NOT the raise-to-HIL terminal: the terminals are no longer drawn as their own boxes (a raise
// reads as the source box going red + the orchestrator's notes), so the locus points at the origin.
//
// Each raise-to-HIL terminal has a single source edge in the topology, so the source is deterministic:
//   d-hil   ← d-nav      (design: navigator escalate)
//   b-hil   ← b-review   (build: assess finds a genuine defect)
//   dp-hil  ← dp-assess  (deploy: verify-assess)
// The promote terminal (dp-promote-hil) has THREE converging SCM sources (prepare-pr/wait-ci/merge),
// so the focus can't name the exact one – default to `dp-pr` (prepare-pr, the SCM entry).
//
// 1. The escalation SOURCE is the most specific origin: `deploy-verify` is the deploy lane's
//    verify-assess; the driver/spec-defect/auth escalations arise in the build loop's assess.
// 2. Everything else (a design-reflect `smell:*`, a genuine-regression HIL, a promote SCM failure)
//    belongs to the lane the run is PARKED in. The `escalation.raised` event matches no lane step,
//    so `laneCurrent` is usually NULL at the park — the reliable signal is the lifecycle node the run
//    is at (`activeNode` = nodeForPhase of the phase in force, e.g. `design` while the navigator
//    reflects). Fall back to laneCurrent, then null (intake/plan have no source box → nothing flashes).
export function escalationStepId(
  blocker: Blocker | undefined,
  topology: Pick<DashboardState["topology"], "activeNode" | "laneCurrent">,
): string | null {
  switch (blocker?.source) {
    case "deploy-verify":
      return "dp-assess";
    case "driver-green":
    case "driver-refactor":
    case "spec-defect":
    case "auth-expired":
    case "verify.failed": // a build-cycle GREEN-verify failure (deploy's own verify uses "deploy-verify")
      return "b-review";
  }
  // A failed deterministic CLI effect (`cli:<bin>`): an SCM / git / gh command is the PROMOTE lane's
  // work (prepare-pr, wait-ci, merge, and the post-merge wrap-up), so it lights the promote entry. Without
  // this, a raise from the post-merge `done` wrap-up (source `cli:git`, whose trailing events leave the
  // active node at `plan`) mapped to NO step, so a "raised to you" row highlighted nothing.
  const cliBin = blocker?.source?.startsWith("cli:") ? blocker.source.slice(4) : null;
  if (cliBin && /^(git|gh|lakebase-scm-.+)$/.test(cliBin)) return "dp-pr";
  // activeNode distinguishes deploy (verify-assess) from promote (SCM failure → the prepare-pr entry).
  switch (topology.activeNode) {
    case "design":
      return "d-nav";
    case "build":
      return "b-review";
    case "deploy":
      return "dp-assess";
    case "promote":
      return "dp-pr";
  }
  switch (topology.laneCurrent?.lane) {
    case "design":
      return "d-nav";
    case "build":
      return "b-review";
    case "deploy":
      return "dp-pr";
    default:
      return null;
  }
}

// An empty board, used for the error paths and as the shape reference.
export function emptyState(projectDir: string, generatedAt: string): DashboardState {
  return {
    ok: false,
    error: null,
    projectDir,
    feature: null,
    features: [],
    pinnedFeature: null,
    phase: null,
    agents: ROLES.map((role) => ({
      role,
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
    })),
    gates: [],
    blockers: [],
    waiting: null,
    progress: {
      testTotal: 0,
      testDone: 0,
      testPct: 0,
      storiesTotal: 0,
      storiesDone: 0,
      testByStatus: { pending: 0, red: 0, green: 0, refactored: 0, skipped: 0 },
      testsHistorical: true,
      testsUnavailable: false,
    },
    designPhases: DESIGN_PHASE_NAMES.map((name) => ({
      name,
      status: "not-started" as const,
      current: false,
      looping: false,
    })),
    stories: [],
    orchestratorActivity: null,
    pendingGate: null,
    focus: { kind: "idle" },
    runPosition: { feature: null, story: null, phase: null, lane: "plan" as const, locus: { kind: "idle" as const } },
    laneStepMeta: {},
    lane: "plan" as const, // empty/fresh run is at the start (plan), not design
    totalCost: 0,
    totalTokens: 0,
    eventCount: 0,
    recentEvents: [],
    generatedAt,
    atEventIndex: 0,
    totalEventCount: 0,
    atLive: true,
    driveAlive: false,
    snapshotAsOf: null,
    topology: {
      passedNodes: [],
      activeNode: null,
      // Derived from LANE_IDS (not a hand-written literal) so the empty shape can never drift from
      // the fold path's laneSteps, which is also keyed by LANE_IDS.
      laneSteps: Object.fromEntries(LANE_IDS.map((l) => [l, [] as string[]])),
      reachedThisPass: [],
      laneCurrent: null,
      laneLast: Object.fromEntries(LANE_IDS.map((l) => [l, null])),
      laneGate: null,
      atTimestamp: null,
      approvedGatesAtPlayhead: [],
    },
  };
}

// Graph lighting for the folded window: which lifecycle nodes were reached, which node the
// playhead sits in, and the same for lane sub-steps. Derived here rather than on the client
// server-side: the topology is authoritative here (folded once, not recomputed per client).
function deriveTopology(
  slice: AgentLogEvent[],
  /**
   * The feature the playhead is on. Scopes graph lighting to it, so a multi-feature run does
   * not inherit an earlier sprint's progress: at event 230 of the stockflow-rerecord corpus,
   * sprint 2 has only begun designing, but unscoped `passedNodes` reached `promote` and all
   * seven build sub-steps were lit — the lifecycle graph drew a shipped feature that had not
   * written a line of code. Null (a log that never stamps a feature) means whole-run, which is
   * the single-feature behavior this preserves exactly.
   */
  feature: string | null,
  /**
   * True when the scoped feature has already shipped (`phase.end`/`workflow` fired for it). A
   * done feature has nothing running, full stop. This is load-bearing only when a PAST feature
   * is pinned: the feature_id carry-forward attributes the next sprint's dispatch events (which
   * carry no id yet) to the feature before them, so a shipped F1 pinned mid-F6 would otherwise
   * borrow F6's opening `plan` as its active node. At the natural playhead the walk's own
   * `phase.end` handling already covers this, so it is a no-op there.
   */
  featureDone: boolean,
  // `approvedGatesAtPlayhead` is added by the caller (`fold`) from the slice-scoped log approvals,
  // which live outside this pure topology walk — so it is Omitted from this return.
): Omit<DashboardState["topology"], "approvedGatesAtPlayhead"> {
  const scope = feature ?? undefined;
  const progress = laneProgress(slice, undefined, scope);
  const laneSteps: Record<string, string[]> = {};
  for (const lane of LANE_IDS) laneSteps[lane] = [...progress.done[lane]];

  // The active node is the most recent event carrying a mappable phase — but `phase.end`
  // means that phase FINISHED, so it must not light anything. Without this the last event
  // of a completed run (`phase.end` for `workflow`, which maps to plan) would leave a
  // finished run showing "active in Plan". A trailing phase.end therefore ends the walk:
  // nothing is running now.
  //
  // Scoped to `feature` the same way `passedNodes`/`laneProgress` are: a feature_id is carried
  // forward (not every event stamps one), and events outside the scope are skipped. Without this
  // a pin onto a FINISHED feature borrowed the active node of whatever the playhead's own feature
  // was doing — a shipped F1 pinned at event 300 showed F6's "design" as active. Tag each index's
  // feature in a forward pass, then walk back within scope.
  //
  // Built only when there is a feature to scope to AND the walk will run — a single-feature run
  // (`feature === null`) or a pinned-done feature (`featureDone`, walk skipped) never reads it,
  // so the common poll path pays nothing for this extra pass.
  let featureAt: (string | null)[] = [];
  if (feature !== null && !featureDone) {
    featureAt = new Array(slice.length);
    let f: string | null = null;
    for (let i = 0; i < slice.length; i++) {
      const id = featureIdOf(slice[i]);
      if (id) f = id;
      featureAt[i] = f;
    }
  }
  let activeNode: string | null = null;
  // Parked at an OPEN escalation? (the last in-scope event is `escalation.raised` – blockersFromLog's
  // "any later activity = resolved" rule). A raise-to-HIL arises AFTER its phase already logged its
  // `phase.end` (e.g. deploy-verify fails once deploy closed), so the loop below would break at that
  // phase.end with activeNode=null and every view (the phase strip, the lifecycle spine, the lane
  // panels) would read the phase as merely PASSED (green) instead of the escalation locus (red). When
  // parked, surface the node of the phase the escalation arose in, so they flash it.
  let lastScoped: AgentLogEvent | null = null;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (feature === null || featureAt[i] === feature) {
      lastScoped = slice[i];
      break;
    }
  }
  const parkedAtEscalation = lastScoped?.event === "escalation.raised";
  for (let i = slice.length - 1; !featureDone && i >= 0; i--) {
    if (feature !== null && featureAt[i] !== feature) continue; // out of scope
    const e = slice[i];
    if (e.event === "escalation.raised") continue; // the raise itself carries no phase; see parkedAtEscalation
    const md = (e.metadata || {}) as Record<string, unknown>;
    const phase = typeof md.phase === "string" ? md.phase : null;
    if (e.event === "phase.end") {
      if (phase !== null) {
        // A closed phase immediately under an open escalation = the run is PARKED in that phase.
        if (parkedAtEscalation) activeNode = nodeForPhase(phase);
        break; // this phase closed and (absent a park) nothing reopened after it
      }
      continue; // no phase to reason about; keep looking back
    }
    const node = nodeForPhase(phase);
    // Shipped is a milestone, not work: once reached, nothing is running for this feature.
    if (node === "shipped") break;
    if (node) {
      activeNode = node;
      break;
    }
    if (e.event === "intake.supplied") {
      activeNode = "intake";
      break;
    }
  }

  return {
    passedNodes: [...passedNodes(slice, undefined, scope)],
    activeNode,
    laneSteps,
    reachedThisPass: [...reachedThisPass(slice, undefined, scope)],
    laneCurrent: progress.current,
    laneLast: progress.last,
    laneGate: progress.currentGate,
    atTimestamp: slice.length > 0 ? slice[slice.length - 1].timestamp : null,
  };
}

// Which lane a scrubbed-back playhead is in.
//
// Prefer the node the playhead sits in; when nothing is active — the last folded event was a
// `phase.end`, so a phase just closed and the next hasn't opened — fall back to the furthest
// node REACHED. Defaulting to "design" there was wrong: at event 372 the stockflow run has
// just finished deploying, and the board claimed it was back in design.
//
// Note this uses activeNode first precisely because `passedNodes` alone is too generous:
// `reflect` maps to the build node, so a design-lane reflect would otherwise read as "build".
function laneFromPlayhead(topology: DashboardState["topology"]): "plan" | "design" | "build" | "complete" {
  const laneOf = (node: string | null): "plan" | "design" | "build" | "complete" | null => {
    if (node === "shipped" || node === "promote") return "complete";
    if (node === "build" || node === "deploy") return "build";
    if (node === "design") return "design";
    // intake / plan are PRE-design: their own bar, so the DESIGN bar does not read "in progress"
    // while the run is still at intake or planning (the intake-gate false "design in progress").
    if (node === "plan" || node === "intake") return "plan";
    return null;
  };

  const active = laneOf(topology.activeNode);
  if (active) return active;

  // Nothing running: use the furthest point the run got to, most advanced first. A run that only
  // reached intake/plan is "plan", NOT "design" (design has not started).
  const passed = new Set(topology.passedNodes);
  if (passed.has("shipped") || passed.has("promote")) return "complete";
  if (passed.has("deploy")) return "build";
  if (passed.has("design")) return "design";
  return "plan";
}

/**
 * Fold an event log into a dashboard state.
 *
 * @param events all events read from agent-log.jsonl, oldest first.
 * @param snap   disk-sourced inputs the log cannot supply (see SnapshotInputs).
 * @param upTo   how many events to fold. Omitted/undefined = the whole log ("live").
 *               Clamped to [0, events.length], so callers may pass raw user input.
 * @param pinnedFeature scope the board to this feature instead of the playhead's own. A FILTER,
 *               not a seek: `upTo` (the playhead) is untouched, only which feature the board
 *               shows changes. Ignored when it names a feature the window hasn't seen, so a
 *               stale pin degrades to the playhead's feature rather than emptying the board.
 *
 * Pure: same arguments always yield the same state. Monotonic in `upTo` for the
 * cumulative measures (cost, turn counts, event count).
 */
export function fold(
  events: AgentLogEvent[],
  snap: SnapshotInputs,
  upTo?: number,
  pinnedFeature?: string | null,
): DashboardState {
  const total = events.length;
  const at = upTo === undefined ? total : Math.max(0, Math.min(Math.floor(upTo), total));
  const atLive = at === total;
  // The window being folded. Everything below derives from `slice`, never `events`,
  // so a scrubbed-back board cannot leak state from the future.
  const slice = at === total ? events : events.slice(0, at);

  const base = emptyState(snap.projectDir, snap.generatedAt);
  const { next, status } = snap;

  // Agents and totalCost are deliberately RUN-level, not feature-scoped — a FeatureSwitcher pin
  // does not narrow them. The agent bubbles answer "who is on the run and what are they doing",
  // which is a property of the run, not of whichever feature you are inspecting; and cost is a
  // cumulative run total everywhere else in the UI (the cost bar sums the whole run), so scoping
  // it to a pinned past feature would make one number silently mean something different from the
  // same number unpinned. Gates, blockers, stories, topology and the test bar ARE scoped, because
  // those describe a feature's state; agents/cost describe the run around it.
  const { agents, totalCost, totalTokens, runEnded } = reduceAgents(slice);

  // Liveness for working agents. Only meaningful at the live edge: mid-run history is not
  // "active now", so a scrubbed-back board leaves sessionActive null rather than claiming
  // a past turn is live.
  if (atLive && agents.some((a) => a.status === "working")) {
    const live = snap.sessionAgeMs < SESSION_ACTIVE_MS;
    for (const a of agents) if (a.status === "working") a.sessionActive = live;
  }

  // Active feature. The newest folded event wins when scrubbed back: next.json names the
  // feature being worked on NOW, which for a multi-feature run is not the one that was
  // active 200 events ago. At the live edge next.json is preferred — it is authoritative
  // and survives a log that hasn't stamped feature_id recently.
  // The run's position — the ONE authoritative "where the drive is", from DRIVE-POSITION events only
  // (phase.start/handoff/gate/…), never test.result / merged-suite / frozen next.json. Scoped to the
  // slice so it rewinds honestly when scrubbed (Kind-2) and is Kind-1 at the live edge. runPositionOf
  // subsumes the old featureFromLog + its test.result/reasoning skips — one rule, one source.
  const rp = runPositionOf(slice);
  // The feature the playhead sits on, before any pin. At the live edge prefer the drive-position
  // feature; next.json fills in ONLY when the log has named no feature yet (intake/plan, feature_id
  // ""). Scrubbed back, the log is the truth. (No more frozen-next.json flicker: next.json is only a
  // fallback here, and the lane/phase block below trusts it only when it names the live feature.)
  const playheadFeature = atLive
    ? (snap.driveAlive && rp.feature ? rp.feature : (next?.feature ?? rp.feature))
    : rp.feature;

  // Every feature the window has touched — the switcher's list, and the validity check for a
  // pin. A pin naming a feature not in this window is stale (scrubbed before it appears, or a
  // different run) and is dropped, so the board falls back to the playhead's feature.
  //
  // `active` is re-derived against `playheadFeature`, NOT left at featuresFromLog's last-seen
  // guess: at the live edge playheadFeature prefers next.json's feature, which can differ from
  // the last feature_id stamped in the log. Divergence below is computed against playheadFeature
  // too, so the header's "run is on <active>" label and the "is this pin divergent" decision now
  // read one source and can't contradict each other (was: label from the active flag, divergence
  // from playheadFeature — a pin on the last-log feature could render "showing X · run is on X").
  const features = featuresFromLog(slice).map((f) => ({ ...f, active: f.id === playheadFeature }));
  const pinValid = pinnedFeature != null && features.some((f) => f.id === pinnedFeature);
  // The feature the board is SCOPED to. A valid pin wins; otherwise the playhead's own.
  const feature = pinValid ? pinnedFeature! : playheadFeature;
  // Surface the pin only when it actually diverges from the playhead — the UI's cue to say
  // "showing X · run is on Y" and the fold's cue to omit the (playhead-scoped) test bar.
  const pinnedDivergent = pinValid && pinnedFeature !== playheadFeature ? pinnedFeature! : null;

  // --- gates ---
  // At the live edge the disk snapshot is authoritative. Scrubbed back it would be a lie —
  // it describes now — and gates ARE reconstructable from the log (gate.surfaced →
  // gate.approved), so derive them instead of showing current values under a past playhead.
  const snapshotGates: GateInfo[] = status?.gates
    ? Object.entries(status.gates).map(([name, g]) => ({ name, status: g.status }))
    : [];
  // A divergent pin cannot use the snapshot — it describes the ACTIVE feature, not the pinned
  // past one — so derive from the log, scoped to the pinned feature. This is the same honesty
  // rule the test bar obeys, extended to gates: the OTHER feature's open gate must not surface
  // under this one. At the natural playhead behavior is unchanged.
  //
  // RECONCILE snapshot vs log: the gates.json snapshot is a CACHE that can lag the event log — the
  // promote gate's approval is emitted to the log (`gate.approved promote`) but is not always
  // persisted to gates.json, where it lingers `"open"` (deploy persists; promote does not — a kit
  // gap, see STATE-CARD-MAP.md §7/G1). The LOG is the authoritative record of what was approved, so a
  // gate the log shows approved reads approved even when the snapshot still says open. `gatesFromLog`
  // is last-write-wins per gate (a re-surfaced gate reverts to "open"), so a gate that genuinely
  // re-opened for a later story is NOT wrongly upgraded. This also heals `spec` (approved per-story in
  // the log, left `open` in the feature-level gates.json).
  const loggedGates = gatesFromLog(slice);
  const logApprovedNames = new Set(loggedGates.filter((g) => g.status === "approved").map((g) => g.name));
  const gates: GateInfo[] =
    pinnedDivergent !== null
      ? gatesFromLog(slice, feature ?? undefined)
      : atLive && snapshotGates.length > 0
        ? snapshotGates.map((g) => (g.status !== "approved" && logApprovedNames.has(g.name) ? { ...g, status: "approved" } : g))
        : loggedGates;

  // Blockers + resolver routing. Prefer the AUTHORITATIVE .handback file (Consort names the
  // exact role that must fix a failed contract); fall back to a keyword guess from the
  // blocker source only when no handback matches.
  const handbacks = snap.handbacks;
  const handbackRoleFor = (story: string | null): Role | null =>
    handbacks.find((h) => h.story === story)?.role ?? // exact story match
    handbacks.find((h) => h.story === null)?.role ?? // feature-scoped handback
    (handbacks.length === 1 ? handbacks[0].role : null); // sole handback, story unknown

  // next.json's blockers describe NOW, so they leaked into every scrubbed view — a
  // GREEN-verify failure showed at event 0, before any code existed. The log records the
  // same escalations, so reconstruct them when scrubbed back.
  // A divergent pin derives blockers from the log scoped to the pinned feature, for the same
  // reason as gates: next.json's blockers describe the ACTIVE feature. Otherwise unchanged.
  const rawBlockers =
    pinnedDivergent !== null
      ? blockersFromLog(slice, feature ?? undefined).map((b) => ({ ...b, resolver_hint: null }))
      : atLive
        ? // next.json's blockers carry the richer resolver detail, but next.json is only rewritten on a
          // drive STOP — so when the drive resolves an escalation and keeps running (experiment.cut →
          // navigator-red → …), next.json still lists the resolved blocker and pinned the live board red
          // after the run moved on. The event log is the authority on whether an escalation is still
          // outstanding (blockersFromLog's "any later activity = resolved" rule), so gate next.json's
          // blockers on the log agreeing one is still open; once the run advances past it, drop them.
          //
          // The log is also the authority on EXISTENCE: a parallel-sprint LANE fold has NO `next` wired
          // in (next.json isn't loaded for a mirror), so when the log shows an open escalation but
          // `next` carries none, FALL BACK to the log's own blocker – else a lane that raised to HIL
          // (e.g. a deploy-verify failure) would read as its last gate instead of the escalation.
          (() => {
            const log = blockersFromLog(slice);
            if (log.length === 0) return [];
            const nx = next?.state?.blockers ?? [];
            return nx.length > 0
              ? nx.map((b) => ({ source: b.source, reason: b.reason, story: b.story ?? null, resolver_hint: b.resolver_hint ?? null }))
              : log.map((b) => ({ ...b, resolver_hint: null }));
          })()
        : blockersFromLog(slice).map((b) => ({ ...b, resolver_hint: null }));

  const blockers: Blocker[] = rawBlockers.map((b) => {
    const resolverRole = handbackRoleFor(b.story ?? null) ?? resolverFromRemedy(b.reason) ?? resolverFor(b.source);
    if (resolverRole) {
      const a = agents.find((x) => x.role === resolverRole);
      if (a && a.status === "idle") a.status = "issue";
    }
    return {
      source: b.source,
      reason: b.reason,
      story: b.story ?? null,
      resolverRole,
      resolverHint: b.resolver_hint,
    };
  });

  // Mark agents that flagged issues (and aren't currently working) as issue-state.
  for (const a of agents) {
    if (a.issues.length > 0 && a.status === "idle") a.status = "issue";
  }

  const waiting = deriveWaiting(slice, snap, agents, atLive);

  // --- stories ---
  // Same reasoning as gates: story ids and their lifecycle are in the log, so a scrubbed
  // board reconstructs them. A story the log hasn't mentioned yet simply does not exist at
  // that point — which is why an early playhead legitimately shows none.
  // Prefer the disk snapshot at the live edge — it is authoritative and richer (real Consort
  // statuses, acceptance flags). Fall back to the log when scrubbed back, OR when there is no
  // status on disk at all: the log knows the stories either way, and showing none while the
  // log plainly names three would make the live view worse informed than a scrubbed one.
  const snapshotStories = status?.stories ?? [];
  const allStories =
    atLive && snapshotStories.length > 0
      ? computeStories(slice, snapshotStories, status?.feature_id ?? null)
      : storiesFromLog(slice);

  // Scope to the feature in force (the playhead's, or a pin). A multi-feature run (the
  // stockflow-rerecord corpus ships two sprints) otherwise accumulates every story ever run: at
  // the sprint boundary the board showed three COMPLETED sprint-1 stories with no sign a second
  // feature had started, and the counts read 3/6 instead of 0/3.
  //
  // Scoping is STRICT: a null-feature story is no longer passed through to every feature. That
  // was the PR #12 finding — it traded mis-scoped for silently-hidden, and once the switcher
  // makes per-feature scoping user-visible, a story bleeding into the wrong feature's view is
  // the worse failure. Measured across every prefix of both real logs (421-event corpus,
  // 380-event live): 0 produce a null-feature story, so this is byte-identical on real data —
  // it closes a latent leak rather than changing observed behavior. When NO feature is in force
  // at all (a log that never stamps one), everything shows, unchanged.
  const stories = feature ? allStories.filter((s) => s.feature === feature) : allStories;

  // --- per-test status trail (P1) ---
  // Fold `test.result` events into each story's per-test status AS-OF the playhead, so the test
  // lightbox can light each bubble by scrubber position from recorded history (not a HEAD
  // snapshot). Keyed by feature|story so two sprints' S1s never merge; latest event per test id
  // wins (slice is in order). test_id/status/story_id ride in each event's metadata (folded from
  // the emit slots).
  const testStatusByStory = new Map<string, Map<string, string>>();
  for (const e of slice) {
    if (e.event !== "test.result") continue;
    const md = e.metadata ?? {};
    const story = typeof md.story_id === "string" ? md.story_id : null;
    const testId = typeof md.test_id === "string" ? md.test_id : null;
    const stat = typeof md.status === "string" ? md.status : null;
    if (!story || !testId || !stat) continue;
    const key = `${featureIdOf(e) ?? ""}|${story}`;
    let m = testStatusByStory.get(key);
    if (!m) {
      m = new Map();
      testStatusByStory.set(key, m);
    }
    m.set(testId, stat);
  }
  const storiesWithTestItems = stories.map((s) => {
    const m = testStatusByStory.get(`${s.feature ?? ""}|${s.id}`);
    // `active` is re-stamped from the ONE run position (not the per-deriver guess): a story is active
    // iff it IS the drive-position story of the drive-position feature and isn't done. A pinned/past
    // feature yields no active story (its feature !== rp.feature), and a merged-suite test.result for
    // an earlier feature's story can never make it "active".
    const active = s.feature === rp.feature && s.id === rp.story && s.status !== "done";
    const withItems = m && m.size > 0 ? { ...s, testItems: [...m.entries()].map(([id, status]) => ({ id, status })) } : s;
    return { ...withItems, active };
  });

  // --- test counts ---
  // In LIVE mode this is the one genuinely unrewindable panel: the log carries only the
  // test_ids that had a cycle.* event (4 in the stockflow run) while the list totals 29, so
  // there is no honest historical count. Report testsHistorical=false when scrubbed and let
  // the UI omit the bar rather than invent one.
  //
  // A source can override that by rewinding its own snapshot and setting
  // `statusIsHistorical` — replay does, from the corpus's per-turn `test-list.json`
  // snapshots. Then the counts describe the playhead and the bar is honest at any position.
  // The distinction lives in the data, not in a mode check, so the fold stays source-agnostic.
  // A divergent pin makes the test bar dishonest: `status` counts describe the playhead's
  // feature (live) or the snapshot taken at the playhead (replay), never the pinned one. There
  // is no per-feature historical count to substitute — the corpus snapshots test-list.json by
  // playhead position, not by feature — so omit the bar rather than show the wrong feature's
  // numbers under this feature's name. Same §3a honesty rule scrubbing already obeys: a wrong
  // number labelled correctly is still a wrong number.
  const statusHistorical = snap.statusIsHistorical === true;
  const testsUsable = (atLive || statusHistorical) && pinnedDivergent === null;
  const testsHistorical = testsUsable;
  const testList = testsUsable ? status?.test_list ?? null : null;
  // The view CAN show counts (live edge / historical snapshot, no divergent pin) but the SOURCE
  // supplied none: live, that means the feature-status CLI hasn't answered / errored (it is shelled
  // fire-and-forget and returns null until it lands, or on a missing `scripts/lk` / auth failure) —
  // NOT a genuine zero-test feature. Flagged so the bar can say "unavailable" instead of "0 / not
  // started", which read identically before and hid a broken CLI as an empty result.
  const testsUnavailable = testsUsable && testList == null;
  const testTotal = testList?.total ?? 0;
  const byStatus = testList?.by_status ?? {};
  const testByStatus = {
    pending: byStatus.pending ?? 0,
    red: byStatus.red ?? 0,
    green: byStatus.green ?? 0,
    refactored: byStatus.refactored ?? 0,
    skipped: byStatus.skipped ?? 0,
  };
  const testDone = testByStatus.green + testByStatus.refactored;
  const testPct = !testsUsable
    ? 0
    : testList?.completion_pct ?? (testTotal ? Math.round((testDone / testTotal) * 100) : 0);
  const storiesDone = stories.filter((s) => s.status === "done").length;

  // --- lane / phase ---
  // derived_phase is a snapshot fact. Scrubbed back, take the lane from where the topology
  // says the playhead is, so the design/build emphasis matches the rest of the board.
  const derivedSnapshot = status?.derived_phase ?? next?.state?.derived_phase ?? null;
  // Is a PAST, shipped feature pinned while a later one is still running? Only then does the
  // scoped feature's own completion override the playhead's lifecycle. At the natural playhead
  // the existing runEnded / laneFromPlayhead logic already gives the right answer (and the
  // sprint-boundary events, which carry no feature_id yet, must not be forced complete just
  // because the carried-forward feature has ended — that is the F1→F6 handoff at event 214).
  const pinnedDone = pinnedDivergent !== null && (features.find((f) => f.id === feature)?.done ?? false);
  // `approvedGatesAtPlayhead` is the slice-scoped log approvals FOR THE VIEWED FEATURE, never the
  // snapshot and never cross-feature. The locus's furthest-approved-gate fallback must see only THIS
  // feature's gates: in a sprint, F2–F5 all approved their own deploy+promote earlier in the slice, so
  // the un-scoped `logApprovedNames` made F9's locus pick the run's promote while F9 was only at its
  // deploy gate. Scope to `feature` (the viewed/playhead feature) so an earlier feature's completed
  // deploy/promote can't light a later feature's gate. (`gatesFromLog(slice, feature)` already filters
  // by the carried `currentFeature`.)
  const approvedGatesAtPlayhead = feature
    ? [...new Set(gatesFromLog(slice, feature).filter((g) => g.status === "approved").map((g) => g.name))]
    : [...logApprovedNames];
  const topology = { ...deriveTopology(slice, feature, pinnedDone), approvedGatesAtPlayhead };
  // Use where the playhead IS, not what the run has ever touched. `passedNodes` is wrong
  // here: `reflect` maps to the build node, so any design-lane reflect would make an
  // early-design playhead claim "build". The lane the current phase belongs to is the
  // honest answer, and it correctly flips back to design when design resumes for story 2.
  // A finished run is `complete`, whatever the snapshot claims. The log's phase.end/workflow
  // is definitive — in the stockflow run derived_phase sits at "build" forever after the
  // workflow ended, which made the Build lane render "· in progress" on a run that had
  // already promoted and shipped. A pinned-and-shipped past feature is complete for the same
  // reason: its own workflow ended, even though the run at large has moved on.
  // At the live edge trust the drive's derived_phase; but during intake/planning there is no feature
  // phase yet (derived_phase is null), so fall back to the playhead's lane instead of blindly
  // defaulting to "design" (the intake-gate false "design in progress"). Off the live edge, the
  // playhead's own position is authoritative.
  // `runEnded` (log's phase.end/workflow) fires once PER FEATURE, so in a multi-feature sprint it
  // trips at every feature boundary while later features still run — forcing a premature "complete"
  // (and resting the locus on the last approved gate) between F2's build-end and F3's start. Only
  // treat it as run-complete when the drive has actually EXITED (!driveAlive); while the drive is
  // alive the sprint is ongoing, so fall through to the live lane. A pinned shipped past feature
  // stays complete via pinnedDone. (At the live edge a genuinely finished run has driveAlive=false.)
  // The log's drive-position lane at the playhead (feature-scoped topology), the Kind-2 truth.
  const logLane = laneFromPlayhead(topology);
  // Trust next.json's derived_phase ONLY when it describes the LIVE feature. In a headless sprint
  // next.json is frozen at the last-STOP feature, so it reports an EARLIER feature's phase (showed
  // "complete" while a later feature was still building). When it does not name the live feature,
  // ignore it and use the log lane. (`next.feature === rp.feature` is the single guard.)
  const snapshotDescribesLive = atLive && next?.feature != null && next.feature === rp.feature;
  // next.json's authoritative terminal signal for the live feature: `primary_action.kind === "done"`
  // means the workflow for THIS feature ended, even though its frozen `derived_phase` still reads
  // "build". Trust it as run-complete independently of the pid probe, so a stale/recycled drive.pid
  // can't hold a finished run on the Build lane.
  const nextTerminal = snapshotDescribesLive && next?.primary_action?.kind === "done";
  const derived =
    (runEnded && !snap.driveAlive) || pinnedDone || nextTerminal
      ? "complete"
      : snapshotDescribesLive
        ? (derivedSnapshot ?? logLane)
        : logLane;
  const lane: DashboardState["lane"] =
    derived === "complete" ? "complete" : derived === "build" ? "build" : derived === "plan" ? "plan" : "design";

  // The ONE gate the drive is parked at now: the MOST-RECENTLY-SURFACED gate that has not since been
  // cleared. Derived from the LOG, not the gate SNAPSHOT — acceptance is not a next.json "gate" at all
  // (the PO merge clears it via experiment.accepted, so it lives in story state, never status.gates),
  // and keying off the snapshot's open set skipped acceptance and highlighted a stale spec gate. It's
  // also more forgiving than findPendingGate's "the surface must be the very last event": a benign
  // trailing log line must not blank the highlight. Cleared = a later gate.approved for the same gate,
  // or (for acceptance only) a later experiment.accepted.
  // The FRONTIER gate: the most-recently-surfaced gate + whether it has since been approved. Keeping
  // the gate AND its approved-ness (rather than nulling it on approval) is what lets focus reflect the
  // gate at its REAL status once a turn completes — an approved frontier gate (a done design whose
  // spec gates are all approved) is the run's locus, not the last role turn that ran before it.
  let frontierGate: { gate: string; approved: boolean } | null = null;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (slice[i].event !== "gate.surfaced") continue;
    const gname = (slice[i].metadata as Record<string, unknown> | undefined)?.gate;
    if (typeof gname !== "string") break; // most-recent surface is malformed → no frontier gate
    let approved = false;
    for (let j = i + 1; j < slice.length; j++) {
      const mj = (slice[j].metadata as Record<string, unknown> | undefined) ?? {};
      if (slice[j].event === "gate.approved" && mj.gate === gname) approved = true;
      else if (gname === "acceptance" && slice[j].event === "experiment.accepted") approved = true;
      if (approved) break;
    }
    frontierGate = { gate: gname, approved };
    break; // only the most recent surface decides the frontier
  }
  // The gate still AWAITING approval — the WAITING-park signal the rest of the board reads (unchanged
  // semantics: a frontier gate that has NOT been approved). Null once it's approved.
  const pendingGate: string | null = frontierGate && !frontierGate.approved ? frontierGate.gate : null;
  // The backlog gate now emits gate.surfaced(gate:"backlog") from the kit like every other gate, so
  // the scan above parks on it from the LOG (its most-recent surface, not yet approved) — no next.json
  // one-off. focusOf then resolves {kind:"gate",gate:"backlog"} and the GATES registry (backlog→p-req)
  // lights the node + orchestrator + transport WAITING together.

  // Is the run AT REST at its frontier gate — vs. actively RUNNING (streaming past a just-surfaced
  // gate, or between stories/turns)? At rest the gate is the run's locus REGARDLESS of whether it is
  // still awaiting approval or already approved, so this one condition reflects BOTH a pending park
  // (→ WAITING) AND a completed, all-approved phase the drive quiesced at (→ PARKED between stages) —
  // instead of the stale last role step. The purple WAITING gate is a LIVE-FRONTIER state (only at the
  // live edge; a SCRUBBED-BACK board is replaying past work, never "awaiting a decision" now, so it
  // never parks — it follows the lane progression via the carry below, while the gate's own node still
  // lights from `laneGate` on its gate.surfaced frame).
  //
  // The ONE authoritative "the drive has STOPPED" signal is the drive process itself: `.consort/drive.pid`
  // no longer names a live process (STOP = drive-pid-gone). A LIVE drive is RUNNING, full stop; only a
  // GONE drive is at rest. The consort drive EXITS at every HIL gate ("re-run to continue"), so
  // drive-gone fires the instant a park is reached — as immediate as the old next.json `open_gates`
  // signal but without its staleness: open_gates was observed still listing story N's acceptance gate
  // while the drive was already BUILDING story N+1 (alive), which flipped the board to PARKED mid-run.
  // It also replaces the 15s session-quiet fallback, which mistook a long quiet turn (model thinking, no
  // streamed events) for a stopped drive. NEVER set mid-batch-`/design` (drive alive the whole time), so
  // it cannot reintroduce the between-turns flicker the carry prevents.
  // next.json's `awaiting_human` is the orchestrator's own "parked for a decision" flag; trust it as an
  // authoritative park even if the pid still probes alive (a stale/recycled drive.pid, or the brief
  // window before exit). OR'd with the original drive-gone-and-idle path so neither signal alone can
  // miss a real park.
  //
  // BUT next.json is a STOP-STATE snapshot — rewritten only when the drive pauses — so during an active
  // run it LAGS the log. A drive restarted PAST a gate keeps building while next.json still reads the old
  // park; trusting its stale `awaiting_human` froze the top band on an old "awaiting your decision" while
  // the lane/timeline streamed the live build (the "top part is completely stale" split). So trust
  // `awaiting_human` only when the snapshot is NOT superseded: the newest log event is not AFTER
  // next.json's `generated_at`. A genuine park writes next.json LAST (after the final phase.end), so it
  // is never superseded there — and the independent drive-gone+idle branch still catches a real stop even
  // when the snapshot is stale, so no real park is missed.
  const newestLogTs = slice.length > 0 ? slice[slice.length - 1].timestamp : null;
  const snapshotSuperseded =
    next?.generated_at != null && newestLogTs != null && newestLogTs > next.generated_at;
  const restingAtGate =
    atLive &&
    frontierGate !== null &&
    ((next?.awaiting_human === true && !snapshotSuperseded) ||
      (!snap.driveAlive && !agents.some((a) => a.status === "working")));
  // The active role step to hold focus on while NOT parked, carried across the between-turn hand-offs
  // where laneCurrent blinks to null. Only the lanes the derived `lane` can name (deploy folds under
  // build for focus); null in complete/idle phases, where there is no running step to carry.
  const carriedLaneStep: string | null =
    lane === "design" || lane === "build" || lane === "plan" ? topology.laneLast[lane] ?? null : null;

  // The ONE focus observation, derived once; the return's `focus` AND runPosition.locus share it, so
  // the glow deriver (card-state locusFocus) stays the single source — RunPosition bundles it.
  const focus = focusOf({
    topology: restingAtGate
      ? { ...topology, laneCurrent: null }
      : topology.laneCurrent
        ? topology
        : carriedLaneStep
          ? { ...topology, laneCurrent: { lane, step: carriedLaneStep } }
          : topology,
    gateFocus: restingAtGate
      ? { gate: frontierGate!.gate, status: frontierGate!.approved ? "approved" : "surfaced" }
      : pendingGate
        ? { gate: pendingGate, status: "surfaced" }
        : null,
    blockers,
  });

  return {
    ...base,
    ok: true,
    error: null,
    feature,
    features,
    pinnedFeature: pinnedDivergent,
    phase: derived,
    agents,
    gates,
    blockers,
    // Banner disabled (ENABLE_WAITING_BANNER): the derivation above still ran, so agent
    // bubble states (waiting/issue) and the blockers list stay populated — we just don't
    // surface the top banner. Flip the flag to bring it back.
    waiting: ENABLE_WAITING_BANNER ? waiting : null,
    progress: {
      testTotal,
      testDone,
      testPct,
      storiesTotal: stories.length,
      storiesDone,
      testsHistorical,
      testsUnavailable,
      testByStatus,
    },
    // `lane` is what tells computeDesignPhases to mark every phase complete. At the live
    // edge that comes from the snapshot; scrubbed back it now comes from the playhead, so
    // the design lane stops claiming "all complete" while the run is still designing.
    designPhases: computeDesignPhases(slice, lane),
    stories: storiesWithTestItems,
    // Derived over the FULL slice, never the recentEvents tail: the orchestrator's latest
    // narration (a gate, a dispatch, a build START) for the story in flight can sit many turns
    // behind the gate you're waiting at, so a tail lookup would go stale.
    // Latest orchestrator narration for the action text; the structured `story` is overwritten with
    // the run-position story, so the ▸ chip can't name an earlier feature's story mid merged-suite verify.
    orchestratorActivity: ((a) => (a ? { action: a.action, story: rp.story } : null))(latestOrchestratorActivity(slice)),
    pendingGate,
    // The one focus observation, derived once here; every surface reads it (see focusOf).
    //
    // When the run is AT REST at its frontier gate (restingAtGate), the gate is the locus: focus is
    // that gate at its REAL status — "surfaced" (awaiting a decision → the gate glows, Transport
    // WAITING) or "approved" (a completed, all-approved phase → the gate shows done, NOT the last role
    // turn that ran before it). Suppressing laneCurrent lets the frontier win over any trailing step.
    // This is ONE rule for every completed-turn frontier, not a per-phase case.
    //
    // While the drive is still ACTIVELY running (session live, events streaming), a surfaced gate is
    // NOT a rest — in batch `/design` the drive surfaces each story's spec gate and streams straight on
    // to the next story, the gates unapproved until the human approves the whole set at the end.
    // Letting the gate grab focus bounced the board off the active role step at every turn boundary and
    // orchestrator hand-off (the batch-/design flicker). So keep the active role step; and because
    // laneCurrent blinks to null on the brief handoff / gate.surfaced / reasoning events between turns,
    // carry the lane's LAST role step (topology.laneLast) across them so focus stays on the running
    // step rather than momentarily dropping to the gate. The same carry runs when SCRUBBED back
    // (restingAtGate is false off the live edge), so rewinding the timeline replays the role
    // progression instead of flashing the gate at every between-turns frame.
    focus,
    // The ONE authoritative run position; every "current feature/story/phase/lane" surface reads it.
    runPosition: { feature: rp.feature, story: rp.story, phase: rp.phase, lane, locus: focus },
    // Per-step model/effort/cost/turns for the step cards, folded over the full slice.
    laneStepMeta: laneStepMeta(slice),
    lane,
    totalCost,
    totalTokens,
    eventCount: slice.length,
    recentEvents: slice.slice(-RECENT_EVENT_TAIL),
    atEventIndex: at,
    totalEventCount: total,
    atLive,
    driveAlive: snap.driveAlive,
    snapshotAsOf: next?.generated_at ?? (status ? snap.generatedAt : null),
    topology,
  };
}

// The "Consort is waiting on you" derivation. Two distinct layers, in priority order:
//   (1) a Claude Code PERMISSION prompt in the driving session (freshest, most immediate);
//   (2) a Consort HITL GATE or ESCALATION (from the log, reconciled against next.json).
// Mutates `agents` to mark the surfacing role as waiting, matching prior behavior.
function deriveWaiting(
  events: AgentLogEvent[],
  snap: SnapshotInputs,
  agents: DashboardState["agents"],
  atLive: boolean,
): WaitingOnHuman | null {
  const { next } = snap;
  const nextGeneratedAt = next?.generated_at ?? null;

  let pendingGate = findPendingGate(events);
  // Stale-gate reconcile: if next.json was regenerated AFTER a named GATE was surfaced and
  // no longer lists it open, the human already answered (gate.approved lands in next.json,
  // not the log). Escalations have no gate name and are cleared by a following handoff/
  // phase.start instead, so this applies only to real named gates.
  //
  // Only at the live edge. next.json describes now, so applying it to a past playhead would
  // erase a gate that genuinely WAS pending then — the whole point of scrubbing to it.
  if (
    atLive &&
    pendingGate &&
    pendingGate.variety === "gate" &&
    pendingGate.gate &&
    nextGeneratedAt &&
    pendingGate.ts < nextGeneratedAt
  ) {
    const stillOpen = (next?.state?.open_gates ?? []).includes(pendingGate.gate);
    if (!stillOpen) pendingGate = null;
  }

  const openGates = next?.state?.open_gates ?? [];
  const gateOption = (next?.options ?? []).find((o) => o.kind === "gate");
  const pendingPermission = ENABLE_PERMISSION_BANNER ? snap.pendingPermission : null;

  if (pendingPermission) {
    // Permission prompt wins — it's the live, immediate blocker in the driver session.
    const cmd = pendingPermission.command?.split("\n")[0]?.slice(0, 100) ?? null;
    const article = /^[aeiou]/i.test(pendingPermission.tool) ? "an" : "a";
    return {
      kind: "permission",
      gate: null,
      role: null,
      prompt:
        `Claude Code is asking permission to run ${article} ${pendingPermission.tool} command in the Consort session. ` +
        `Approve it in that terminal to continue.`,
      options: [],
      permission: {
        tool: pendingPermission.tool,
        command: cmd,
        description: pendingPermission.description,
      },
    };
  }

  if (pendingGate?.variety === "escalation") {
    // A role kicked a problem up to you (e.g. a GREEN verify failed). Consort is parked
    // (next.json primary_action = raise-to-hil) until you resolve it and resume.
    const story = pendingGate.story ?? null;
    if (pendingGate.role) {
      const a = agents.find((x) => x.role === pendingGate!.role);
      if (a && a.status === "idle") a.status = "waiting";
    }
    // Prefer next.json's raise-to-hil description (fuller) over the log one-liner.
    const raiseDesc =
      next?.primary_action?.kind === "raise-to-hil" ? next?.primary_action?.describe ?? null : null;
    const ageMs = snap.sessionAgeMs;
    return {
      kind: "escalation",
      gate: null,
      role: pendingGate.role,
      prompt:
        raiseDesc ??
        pendingGate.message ??
        `Consort escalated a problem${story ? ` on ${story}` : ""} and needs you to resolve it before it can proceed.`,
      options: (next?.options ?? []).map((o) => ({ id: o.id, title: o.title })),
      sessionActive: ageMs < SESSION_ACTIVE_MS,
      sessionActiveAgeSec: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
    };
  }

  if (pendingGate || openGates.length > 0 || gateOption) {
    const gateName = pendingGate?.gate ?? openGates[0] ?? null;
    // The role to light "waiting on you". PREFER the gate's REVIEWED role (registry): the
    // orchestrator surfaces EVERY gate, so keying off the surfacer alone always lit the orchestrator
    // — but the deploy/promote gates gate the Release Engineer's work, so its bubble should light.
    // Fall back to whoever SURFACED the gate for the multi-role gates (no registered role):
    // findPendingGate nulls out the moment ANY event follows gate.surfaced – and the RE's
    // deploy/verify legitimately runs while an acceptance gate stays open (gate.surfaced → deploy.* →
    // verify.* → phase.end), so pendingGate.role is null and NO bubble got lit; recover the surfacer
    // from the LAST gate.surfaced event so the parked role is highlighted instead of nothing.
    let surfacedRole: Role | null = (gateName ? GATE_ROLE_BY_KEY[gateName] ?? null : null) ?? pendingGate?.role ?? null;
    if (!surfacedRole) {
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].event === "gate.surfaced") {
          const r = events[i].role;
          if (ROLES.includes(r as Role)) surfacedRole = r as Role;
          break;
        }
      }
    }
    const story = pendingGate?.story ?? null;
    if (surfacedRole) {
      const a = agents.find((x) => x.role === surfacedRole);
      if (a && a.status === "idle") a.status = "waiting";
    }
    const gateLabel = gateName ? `${gateName} gate${story ? ` · ${story}` : ""}` : "a decision";
    const prompt = gateName
      ? `Consort is paused at the ${gateLabel} and needs your review to proceed.`
      : gateOption?.hil_prompt ??
        (next?.options ?? []).find((o) => o.hil_prompt)?.hil_prompt ??
        "Consort is paused and needs your input to proceed.";
    const ageMs = snap.sessionAgeMs;
    return {
      kind: "gate",
      gate: gateName,
      role: surfacedRole,
      prompt,
      options: (next?.options ?? []).map((o) => ({ id: o.id, title: o.title })),
      sessionActive: ageMs < SESSION_ACTIVE_MS,
      sessionActiveAgeSec: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
    };
  }

  return null;
}
