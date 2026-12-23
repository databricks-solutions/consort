// Parallel feature fan-out — the coordinator behind `consort-drive --parallel`.
//
// There is ONE door for driving work: `consort-drive`. Parallelism is a MODE on it, not a second
// CLI: `consort-drive --parallel --features F2,F3,F4 [--only <phase>]` fans the features out, each
// in its own isolated lane (git worktree + paired Lakebase branch), bounded by a cap, failure-
// isolated. This module is the coordinator the drive delegates to; it NEVER drives a feature
// itself (it spawns a per-lane `consort-drive --feature … --only <phase>` leaf, or chains the
// phases for a full-flow sprint lane). The lane/claim/isolation primitives live in feature-lane.ts.

import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { withFeatureLane, type FeatureLaneArgs, type FeatureLaneContext } from "./feature-lane.js";
import { runFeatureLanes, type FeatureLaneSpec } from "./feature-lane-coordinator.js";
import { initLaneManifest, writeLaneManifest, laneRecordDir, type LaneManifest, type LaneEntry } from "./lane-manifest.js";
import { partitionDelivered } from "./sprint-delivery.js";

/** A sprint lane that stopped because the drive RAISED TO HIL (a resumable escalation awaiting the
 *  human), as opposed to a lane error. The coordinator marks it `waiting`, never `fail`. */
export class LaneRaisedToHilError extends Error {}

/** The valid parallel phases. `sprint` = each lane runs the feature's whole design->build->deploy. */
export const PARALLEL_PHASES = ["design", "build", "deploy", "sprint"] as const;
export type ParallelPhase = (typeof PARALLEL_PHASES)[number];

/** The lane's HITL gate mode — the SAME knob the single door carries, threaded onto the leaf drive so
 *  serial and parallel are ONE coordinator parameterized by cap + this, not two code paths:
 *   - `proxy`  — headless; the Human Proxy auto-approves gates, so a lane drives to done (cap N fan-out).
 *   - `interactive` — a lane halts at its next HITL gate (a committed phase boundary) so the human
 *     approves + the session resumes; used by a serial cap-1 sprint to keep the human in the loop. */
export type LaneGateMode = "proxy" | "interactive";

/** The per-lane `consort-drive` argv for a SINGLE phase (design|build|deploy). A feature drive MUST
 *  name its phase (`--only`); a bare `--feature` is refused by the drive. `sprint` is NOT a single
 *  drive — it chains phases via the consort-next loop (resumeDriveArgs), so it never comes here. The
 *  `gates` mode rides onto the leaf so an interactive cap-1 lane surfaces its gates (default proxy). */
export function driveArgsForPhase(phase: string, featureId: string, gates: LaneGateMode = "proxy"): string[] {
  return ["consort-drive", "--feature", featureId, "--only", phase, "--gates", gates];
}

/** A consort-next `--json` snapshot (only the fields the sprint loop reads). `options` carries the
 *  gate's approve enact — the SAME snapshot the resume loop keys on, so a halt's approve command is
 *  always the CURRENT gate (not a stale on-disk next.json, which the halt path never refreshes). */
export interface NextSnapshot {
  state?: { coarse_phase?: string; derived_phase?: string | null };
  awaiting_human?: boolean;
  primary_action?: { kind?: string; describe?: string; lane?: string };
  options?: { enact?: { bin?: string; args?: string[] } | null }[];
}

/** From a consort-next snapshot, the NEXT phase-bound drive to run for the feature, or null when
 *  the feature's design->build->deploy is finished (coarse_phase done/promote; promote is a
 *  sprint-level step beyond a single feature's flow). We do NOT use consort-next's `resume` enact:
 *  at a phase BOUNDARY it is the COARSE universal resume (a bare `--feature`, no `--only`) which a
 *  feature drive refuses. Instead we key on the engine's derived state: `derived_phase`
 *  (design|build|complete, from the per-story pipeline) + `coarse_phase` (deploy/done/...), and
 *  thread the explicit `--only <phase>` the drive requires. null when nothing is drivable (done or
 *  a genuine HIL the proxy can't auto-resolve); the loop distinguishes those via coarse_phase. */
export function resumeDriveArgs(next: NextSnapshot, featureId: string, gates: LaneGateMode = "proxy"): string[] | null {
  const coarse = next.state?.coarse_phase;
  const derived = next.state?.derived_phase;
  if (coarse === "done") return null;
  // The NEXT ACTION's lane (consort-next --unbounded: derived under the FULL transition, not the last
  // run's --only bound) names the bound to run. `derived_phase` is the FEATURE's phase: it stays "build"
  // while a story is back in DESIGN (a reflect revise-route, a reopen), so `--only build` stopped on the
  // first design action and the coordinator failed the lane as "stuck". And the resume enact only
  // echoes the last bound (`--only design` after design-complete), so neither can name the next phase.
  // Lane "done" (the done wrap-up, or a raise-to-hil) falls through to the derived mapping below: the
  // wrap-up still has to RUN (coarse promote -> --only deploy carries it), and a raise-to-hil must reach
  // the drive so it exits 3 (a resumable `waiting` lane), never become a coordinator failure here.
  const lane = next.primary_action?.lane;
  if (lane === "design" || lane === "build") return ["consort-drive", "--feature", featureId, "--only", lane, "--gates", gates];
  if (lane === "coarse" || lane === "deploy" || lane === "promote") {
    return ["consort-drive", "--feature", featureId, "--only", "deploy", "--gates", gates];
  }
  let phase: "design" | "build" | "deploy" | null = null;
  // `promote` (PR review + merge up to the parent tier) is NOT done: it is the tail of the deploy
  // bound (driverBoundOptions("deploy") admits coarse+deploy+promote), so re-drive deploy to carry the
  // feature through its merge. Treating promote as done let a lane report success without merging.
  if (coarse === "promote") phase = "deploy";
  else if (derived === "design") phase = "design";
  else if (derived === "build") phase = "build";
  else if (derived === "complete" || coarse === "deploy") phase = "deploy";
  // A FRESH feature (committed request, design not started) reports coarse=feature with derived=null —
  // the per-story pipeline doesn't exist yet. START design (the breakdown): the parallel DESIGN fan-out
  // passed `--only design` explicitly, but the sprint/interactive loop resolves the phase from here, so
  // without this a request-stage feature throws "no phase drive to run".
  else if (coarse === "feature" && !derived) phase = "design";
  if (!phase) return null;
  return ["consort-drive", "--feature", featureId, "--only", phase, "--gates", gates];
}

/** The deterministic parallel opportunity the orchestrator SURFACES (instead of guessing a command):
 *  the LOWEST phase (design < build < deploy) that >=2 ready features share, with the exact one-door
 *  enact. This is how the engine — not the prompt — tells the orchestrator the path. */
export interface ParallelOpportunity {
  ready_phase: "design" | "build" | "deploy";
  features: string[];
  /** The one-door enact: `consort-drive --parallel --features <csv> --only <phase>`. */
  enact: { bin: string; args: string[] };
}

/** Given each sprint feature's ready NEXT phase, the parallel opportunity (or null when none: 0/1
 *  feature ready, or every ready feature at a different phase). Pure + deterministic so it is the
 *  single source of truth both preflight and tests read. Prefers the lowest phase so a fan-out is
 *  offered at the earliest point the features align (parallel design before parallel build). */
export function parallelOpportunity(
  readyByFeature: Record<string, "design" | "build" | "deploy">,
): ParallelOpportunity | null {
  for (const phase of ["design", "build", "deploy"] as const) {
    const features = Object.keys(readyByFeature)
      .filter((f) => readyByFeature[f] === phase)
      .sort();
    if (features.length >= 2) {
      return {
        ready_phase: phase,
        features,
        enact: { bin: "consort-drive", args: ["--parallel", "--features", features.join(","), "--only", phase] },
      };
    }
  }
  return null;
}

/** Spawn one `./scripts/lk <args>` in the lane, inheriting stdio + AUTO_CONTINUE, resolving the exit
 *  code. (The lane's foldable `.consort` state is mirrored to the main project by withFeatureLane's
 *  sync, NOT by RECORD_DIR — RECORD_DIR captures only routing/run-config metadata, not the agent-log
 *  + turns the dashboard folds.) */
function spawnDrive(lk: string, driveArgs: string[], cwd: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(lk, driveArgs, {
      cwd,
      stdio: "inherit",
      env: { ...process.env, LAKEBASE_CONSORT_AUTO_CONTINUE: "1" },
    });
    child.on("error", (e) => reject(e));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** The exact approve command the human runs to clear a lane's HITL gate (read from the lane's
 *  next.json `options[].enact`). The caller appends `--project-dir <laneWorktree>` so the approval
 *  lands in the LANE's `.consort` (where the resume reads it), not the main project's. */
export interface GateApproveEnact {
  bin: string;
  args: string[];
}

/** The outcome of chaining a feature's phases in its lane: it reached `done`, or (interactive only) it
 *  HALTED at a HITL gate the human must resolve — a clean, resumable pause, not a failure. On a halt it
 *  carries the gate's describe + the approve enact (lane-scoped by the caller). */
export type FeatureDriveOutcome =
  | { done: true }
  | { haltedAtGate: true; describe: string | null; approve: GateApproveEnact | null }
  // RAISED TO HIL: a classified, RESUMABLE escalation (spec-defect, auth, route-contract, …) the drive
  // signals with exit 3 — NOT a hard failure. The human resolves it (e.g. reopen the story + re-author)
  // and re-runs; the lane worktree + mirror are kept alive so the dashboard folds the lane and flashes
  // the escalation turn red, and it resumes in place.
  | { raisedToHil: true; describe: string | null };

/** The `consort-approve-gate` enact for the parked gate, from the FRESH consort-next snapshot the
 *  resume loop already fetched — NOT a re-read of the on-disk next.json. The halt path never spawns a
 *  drive, so it never rewrites next.json; keying off the file left the reported approve command stuck
 *  on the LAST story whose gate was written (e.g. still saying "approve S1" after S1 was approved and
 *  the lane had advanced to S2's gate), trapping the human re-approving an already-cleared gate. Pure
 *  (snapshot in, enact out) so it is the single source of truth and unit-testable. */
export function approveEnactFromNext(next: NextSnapshot): GateApproveEnact | null {
  for (const o of next.options ?? []) {
    if (o.enact?.bin === "consort-approve-gate" && Array.isArray(o.enact.args)) {
      return { bin: o.enact.bin, args: o.enact.args };
    }
  }
  return null;
}

/** Drive ONE feature toward `done` inside its lane by chaining phase drives. A feature drive must name
 *  its phase, so we cannot run a single unbounded `--feature`; instead we ask consort-next for the
 *  next derived phase drive (resumeDriveArgs) and run it, phase after phase. Under `proxy` the gates
 *  auto-approve and the loop runs to `done` (or throws). Under `interactive` the loop returns
 *  `haltedAtGate` the moment consort-next reports `awaiting_human` (parked at a HITL gate) — a clean
 *  pause the caller surfaces + resumes (the lane worktree is kept alive so the gate state persists).
 *  Guarded against a non-advancing loop. */
async function driveFeatureToDoneInLane(lk: string, cwd: string, featureId: string, gates: LaneGateMode = "proxy"): Promise<FeatureDriveOutcome> {
  const MAX_PHASES = 12; // design+build+deploy is 3; the ceiling just bounds a pathological loop
  let prevPhase: string | null = null;
  for (let i = 0; i < MAX_PHASES; i++) {
    let next: NextSnapshot;
    try {
      const raw = execFileSync(lk, ["consort-next", "--feature", featureId, "--json", "--unbounded"], { cwd, encoding: "utf8" });
      next = JSON.parse(raw) as NextSnapshot;
    } catch (e) {
      throw new Error(`consort-next failed for ${featureId}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const coarse = next.state?.coarse_phase;
    // ONLY `done` (merged into the parent tier) is complete. `promote` still owes the merge, so it
    // falls through to resumeDriveArgs, which re-drives deploy (whose bound carries promote → merge).
    if (coarse === "done") return { done: true };
    // INTERACTIVE: parked at a HITL gate the human must resolve — a clean, resumable halt (NOT the
    // proxy's throw). The lane worktree stays alive, so the gate state + progress are intact on resume.
    if (gates === "interactive" && next.awaiting_human) {
      return { haltedAtGate: true, describe: next.primary_action?.describe ?? null, approve: approveEnactFromNext(next) };
    }
    const driveArgs = resumeDriveArgs(next, featureId, gates);
    if (!driveArgs) {
      throw new Error(
        `feature ${featureId}: no phase drive to run (coarse=${coarse}, derived=${next.state?.derived_phase}, ` +
          `awaiting_human=${next.awaiting_human}) – a genuine HIL stop the proxy could not auto-resolve ` +
          `(likely a raise-to-hil escalation)`,
      );
    }
    const phase = driveArgs[driveArgs.indexOf("--only") + 1];
    if (phase === prevPhase) {
      // The last phase drive exited 0 but the engine did not advance off it – a stuck loop; fail fast
      // rather than burn MAX_PHASES re-running an expensive phase that makes no progress.
      throw new Error(`feature ${featureId}: phase "${phase}" did not advance after a successful drive (stuck)`);
    }
    prevPhase = phase;
    const code = await spawnDrive(lk, driveArgs, cwd);
    if (code === 3) {
      // Exit 3 = the drive RAISED TO HIL: a classified, RESUMABLE escalation (spec-defect, auth,
      // route-contract, …), NOT a hard failure. Returning a halt (rather than throwing) keeps the lane
      // worktree + mirror alive, so the dashboard folds the lane and flashes the escalation turn red,
      // and the human resumes in place after resolving it (e.g. reopen the story + re-author). Capture
      // the escalation describe from consort-next's stop-state (best-effort).
      let describe: string | null = null;
      try {
        const snap = JSON.parse(
          execFileSync(lk, ["consort-next", "--feature", featureId, "--json", "--unbounded"], { cwd, encoding: "utf8" }),
        ) as NextSnapshot;
        describe = snap.primary_action?.describe ?? null;
      } catch {
        /* best-effort: the generic report wording covers a missing describe */
      }
      return { raisedToHil: true, describe };
    }
    if (code !== 0) throw new Error(`feature ${featureId} ${driveArgs.join(" ")} exited ${code}`);
  }
  throw new Error(`feature ${featureId}: exceeded ${MAX_PHASES} phase iterations without reaching done`);
}

/** Drive ONE feature to `done` (or the next HITL gate) in a PERSISTENT interactive lane — the serial
 *  sprint's one-door execution. The worktree lives at `persistentPath`, reused across `/sprint`
 *  re-invocations and KEPT ALIVE on a gate halt (so the gitignored `.consort` gate state survives for
 *  the resume), torn down only on `done`/failure. Returns the lane's outcome (incl. the gate's approve
 *  enact on a halt) + the worktree path, so the caller can surface a lane-scoped approve command. */
export async function driveFeatureInPersistentLane(args: {
  projectDir: string;
  featureId: string;
  featureBranch: string;
  persistentPath: string;
  baseRef?: string;
  laneMirrorDir?: string;
}): Promise<{ outcome: FeatureDriveOutcome; laneDir: string }> {
  const outcome = await withFeatureLane(
    {
      projectDir: args.projectDir,
      featureId: args.featureId,
      featureBranch: args.featureBranch,
      baseRef: args.baseRef,
      persistentPath: args.persistentPath,
      laneMirrorDir: args.laneMirrorDir,
      // Keep the lane alive on EITHER resumable pause: a gate halt or a raise-to-HIL. Both need the
      // worktree + mirror preserved so the human resolves them in the lane and a re-run resumes in place
      // (a raise-to-HIL used to tear the lane down, discarding the agent-log the dashboard folds).
      keepAlive: (r) =>
        (r as { haltedAtGate?: true }).haltedAtGate === true || (r as { raisedToHil?: true }).raisedToHil === true,
    },
    (ctx) => driveFeatureToDoneInLane(join(ctx.cwd, "scripts", "lk"), ctx.cwd, args.featureId, "interactive"),
  );
  return { outcome, laneDir: args.persistentPath };
}

/** Provision a lane (worktree + per-lane claim) and run the phase in it. design|build|deploy run ONE
 *  phase-bound drive; sprint chains phases to `done`. The feature's paired Lakebase branch is the DB. */
function makeDriveInLane(args: {
  projectDir: string;
  phase: string;
  baseRef?: string;
  /** The lane's HITL gate mode, threaded onto the leaf drive (default proxy). */
  gates?: LaneGateMode;
  /** Per-feature mirror dir under the main `.consort` (the lane's drive records here; survives teardown). */
  recordDirFor?: (featureId: string) => string;
}): (spec: FeatureLaneSpec) => Promise<void> {
  return async (spec: FeatureLaneSpec): Promise<void> => {
    const featureLaneArgs: FeatureLaneArgs = {
      projectDir: args.projectDir,
      featureId: spec.featureId,
      featureBranch: spec.featureBranch,
      // design + from-scratch sprint fork the new branch from baseRef; build/deploy/design-complete
      // sprint leave it undefined (the branch exists). The lane is branch-existence-aware.
      baseRef: args.baseRef,
      // Mirror this lane's foldable .consort (agent-log/turns/next.json) to the main project so the
      // dashboard can show the lane's steps live + after its worktree is torn down.
      laneMirrorDir: args.recordDirFor?.(spec.featureId),
    };
    return withFeatureLane(featureLaneArgs, async (ctx: FeatureLaneContext): Promise<void> => {
      const lk = join(ctx.cwd, "scripts", "lk");
      if (args.phase === "sprint") {
        const outcome = await driveFeatureToDoneInLane(lk, ctx.cwd, spec.featureId, args.gates ?? "proxy");
        // A lane is CLEAN only when it reached `done` — the full flow through a SUCCESSFUL MERGE. A
        // raise-to-HIL (or any non-done terminal) is NOT success, so THROW: withFeatureLane then keeps
        // the worktree (never pruned on a non-merge) + its forensics, and the coordinator records the
        // lane as blocked rather than succeeded. The proxy fan-out previously dropped this outcome,
        // marking a HIL lane "ok" and pruning its worktree.
        if (!(outcome as { done?: true }).done) {
          const o = outcome as { raisedToHil?: true; describe?: string | null };
          const msg =
            `feature ${spec.featureId}: ${o.raisedToHil ? "RAISED TO HIL" : "did not reach a merged done"}` +
            `${o.describe ? ` – ${o.describe}` : ""} (worktree kept for diagnosis; not pruned)`;
          // A raise-to-HIL is a resumable pause awaiting the human, not a lane error: typed so the
          // coordinator marks the lane `waiting` (the dashboard reads it as awaiting you), not `fail`.
          throw o.raisedToHil ? new LaneRaisedToHilError(msg) : new Error(msg);
        }
        return;
      }
      const code = await spawnDrive(lk, driveArgsForPhase(args.phase, spec.featureId, args.gates ?? "proxy"), ctx.cwd);
      if (code !== 0) throw new Error(`feature ${spec.featureId} drive exited ${code}`);
    });
  };
}

export interface RunParallelFeaturesArgs {
  projectDir: string;
  phase: string;
  featureIds: string[];
  cap: number;
  baseRef?: string;
  /** HITL gate mode for the lanes (default proxy). A serial cap-1 sprint passes `interactive` so the
   *  one coordinator keeps the human in the loop; a cap-N fan-out leaves it proxy (headless). */
  gates?: LaneGateMode;
  /** For hermetic tests: override the per-feature runner (default provisions a real lane). */
  driveInLane?: (spec: FeatureLaneSpec) => Promise<void>;
  /** For hermetic tests: sink for the results table (default process.stdout). */
  write?: (s: string) => void;
  /** For hermetic tests: sink for the lane manifest (default writes `.consort/parallel/lanes.json`). */
  writeManifest?: (m: LaneManifest) => void;
  /** Sprint fan-out: features ALREADY delivered (sprint-delivery record). Shown as done, never driven. */
  delivered?: string[];
  /** Sprint fan-out: called when a lane reaches `done` (merged), to record the delivery durably. */
  onDelivered?: (featureId: string) => void;
}

/** Fan `featureIds` out concurrently (bounded by `cap`), each in its own lane running `phase`.
 *  Prints a per-feature OK/FAIL table + peak concurrency, and returns a process exit code
 *  (0 = all OK, 1 = any failed). Failure-isolated: one lane's failure never aborts the others. */
export async function runParallelFeatures(args: RunParallelFeaturesArgs): Promise<number> {
  const write = args.write ?? ((s: string) => process.stdout.write(s));
  const writeManifest = args.writeManifest ?? ((m: LaneManifest) => writeLaneManifest(args.projectDir, m));
  // A delivered feature is never re-driven: its lane was reclaimed at merge, so a fresh lane would
  // re-claim it off the parent tier and rebuild it from the PR-time ledger snapshot.
  const { toDrive, skipped } = partitionDelivered(args.featureIds, args.delivered ?? []);
  const features: FeatureLaneSpec[] = toDrive.map((id) => ({
    featureId: id,
    // Consort names a feature's branch feature-<id-lowercased> (F2-stock-adjustment -> feature-f2-stock-adjustment).
    featureBranch: `feature-${id.toLowerCase()}`,
  }));

  // Publish the manifest so the dashboard knows these N features are being driven CONCURRENTLY (it
  // renders one swimlane per lane from it). Update each lane's status as it starts/finishes.
  const manifest = initLaneManifest(args.projectDir, args.phase, args.cap, args.featureIds);
  writeManifest(manifest);
  const mark = (featureId: string, patch: Partial<LaneEntry>): void => {
    const e = manifest.lanes.find((l) => l.featureId === featureId);
    if (e) Object.assign(e, patch);
    writeManifest(manifest);
  };
  for (const id of skipped) {
    write(`[parallel] ${id}: already delivered (merged) – not re-driven.\n`);
    mark(id, { status: "ok" });
  }

  const baseDrive =
    args.driveInLane ??
    makeDriveInLane({
      projectDir: args.projectDir,
      phase: args.phase,
      baseRef: args.baseRef,
      gates: args.gates ?? "proxy",
      recordDirFor: (id) => laneRecordDir(args.projectDir, id),
    });
  const driveInLane = async (spec: FeatureLaneSpec): Promise<void> => {
    mark(spec.featureId, { status: "running", startedAt: new Date().toISOString() });
    try {
      await baseDrive(spec);
      mark(spec.featureId, { status: "ok", endedAt: new Date().toISOString() });
      args.onDelivered?.(spec.featureId);
    } catch (e) {
      // A raise-to-HIL is `waiting` (awaiting the human, resumable); anything else is a lane error.
      const status = e instanceof LaneRaisedToHilError ? "waiting" : "fail";
      mark(spec.featureId, { status, endedAt: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) });
      throw e; // rethrow so runFeatureLanes records it as not-ok (failure-isolated; the worktree is kept)
    }
  };
  // SERIAL (cap 1): a feature error HALTS the run and is raised to HITL — the coordinator stops and
  // does NOT advance to the next feature. Only a true fan-out (cap >= 2) stays failure-isolated.
  const serial = args.cap === 1;
  const result = await runFeatureLanes({ features, cap: args.cap, driveInLane, stopOnFailure: serial });

  write(`\n=== Parallel ${args.phase} results ===\n`);
  for (const outcome of result.results) {
    const status = outcome.ok ? "OK" : "FAIL";
    write(`${outcome.featureId}: ${status}${outcome.error ? ` (${outcome.error})` : ""}\n`);
  }
  const failed = result.results.filter((r) => !r.ok).length;
  write(
    `\nSummary: ${result.results.length - failed}/${result.results.length} succeeded, ` +
      `peak concurrency ${result.peakInFlight}, duration ${(result.durationMs / 1000).toFixed(1)}s\n`,
  );
  // Serial halt: report the failing feature, WHY it failed, and the features held (never started
  // because the run stopped), then RAISE TO HITL (exit 3) so the caller surfaces it to the human
  // instead of exiting 1-as-if-isolated. Never silently blow past a feature error when running serially.
  if (serial && failed > 0) {
    const firstFail = result.results.find((r) => !r.ok);
    const started = new Set(result.results.map((r) => r.featureId));
    const held = args.featureIds.filter((id) => !started.has(id));
    write(
      `\n[parallel] RAISED TO HITL — serial ${args.phase} HALTED on ${firstFail?.featureId}.\n` +
        `        reason: ${firstFail?.error ?? "unknown error"}\n` +
        (held.length ? `        held (not started — the run stopped here): ${held.join(", ")}\n` : "") +
        `        The lane worktree is kept for diagnosis (consort-diagnose). Resolve the root cause, ` +
        `then re-run to resume from ${firstFail?.featureId} — the run does NOT move on to the next feature on its own.\n`,
    );
    return 3;
  }
  return failed > 0 ? 1 : 0;
}

/** One sprint lane's terminal state in an INTERACTIVE parallel sprint (plan item E). A `halted` lane is
 *  a CLEAN, resumable pause at a HITL gate (NOT a failure): its persistent worktree is kept alive, the
 *  human approves IN THE LANE, and a re-run resumes it in place. `fail` is a real error (isolated — one
 *  lane failing never aborts the others). */
export interface SprintLaneOutcome {
  // `halted` = paused at a HITL gate; `hil` = RAISED TO HIL (an escalation needing reopen/re-author).
  // Both are CLEAN, resumable pauses (worktree kept alive), distinct from `fail` (a real error). The
  // manifest marks both as `waiting` (paused awaiting human), never `running`.
  featureId: string;
  // `held` = never started: a SERIAL (cap 1) sprint HALTED at an earlier feature's failure, so this
  // one was deliberately not run (NOT a failure of its own — do not render it as "blocked").
  kind: "done" | "halted" | "hil" | "fail" | "held";
  /** halted/hil: the gate/escalation describe + (halted only) the lane-scoped approve enact. */
  describe?: string | null;
  approve?: GateApproveEnact | null;
  laneDir?: string;
  /** fail: the error message. */
  error?: string;
}

export interface RunParallelSprintInteractiveArgs {
  projectDir: string;
  featureIds: string[];
  cap: number;
  baseRef?: string;
  /** The STABLE per-feature persistent worktree path (reused across `/sprint --parallel` re-runs); the
   *  caller owns the naming so it matches the serial cap-1 lane. */
  persistentPathFor: (featureId: string) => string;
  /** Per-feature mirror dir under the main `.consort` (the dashboard's per-lane source). */
  laneMirrorDirFor?: (featureId: string) => string;
  /** For hermetic tests: override the per-feature drive (default drives a real persistent interactive lane). */
  driveInLane?: (spec: FeatureLaneSpec) => Promise<{ outcome: FeatureDriveOutcome; laneDir: string }>;
  /** For hermetic tests: sink for the lane manifest (default writes `.consort/parallel/lanes.json`). */
  writeManifest?: (m: LaneManifest) => void;
  /** Features ALREADY delivered (sprint-delivery record): shown done, never re-driven. */
  delivered?: string[];
  /** Called when a lane reaches `done` (merged), to record the delivery durably. */
  onDelivered?: (featureId: string) => void;
}

/** The INTERACTIVE parallel sprint (plan item E): fan the committed features out CONCURRENTLY (bounded
 *  by `cap`), each in its OWN persistent interactive lane, and AGGREGATE the per-lane outcomes — instead
 *  of the proxy fan-out's drive-everything-to-done. Each lane halts at its next HITL gate (A's
 *  `driveFeatureInPersistentLane`, keep-alive-on-halt), so one run drives every lane to its first gate
 *  and returns the full picture: which lanes are parked at which gate (approve in the lane + re-run to
 *  resume), which are done, which failed. Failure-isolated: a lane throwing is recorded as `fail` and
 *  never aborts the others. Publishes the lane manifest so the dashboard renders the swimlanes. */
export async function runParallelSprintInteractive(args: RunParallelSprintInteractiveArgs): Promise<SprintLaneOutcome[]> {
  const writeManifest = args.writeManifest ?? ((m: LaneManifest) => writeLaneManifest(args.projectDir, m));
  const { toDrive, skipped } = partitionDelivered(args.featureIds, args.delivered ?? []);
  const features: FeatureLaneSpec[] = toDrive.map((id) => ({ featureId: id, featureBranch: `feature-${id.toLowerCase()}` }));
  const manifest = initLaneManifest(args.projectDir, "sprint", args.cap, args.featureIds);
  writeManifest(manifest);
  const mark = (featureId: string, patch: Partial<LaneEntry>): void => {
    const e = manifest.lanes.find((l) => l.featureId === featureId);
    if (e) Object.assign(e, patch);
    writeManifest(manifest);
  };
  for (const id of skipped) mark(id, { status: "ok" });

  const drive =
    args.driveInLane ??
    ((spec: FeatureLaneSpec) =>
      driveFeatureInPersistentLane({
        projectDir: args.projectDir,
        featureId: spec.featureId,
        featureBranch: spec.featureBranch,
        persistentPath: args.persistentPathFor(spec.featureId),
        baseRef: args.baseRef,
        laneMirrorDir: args.laneMirrorDirFor?.(spec.featureId),
      }));

  const outcomes = new Map<string, SprintLaneOutcome>();
  const driveInLane = async (spec: FeatureLaneSpec): Promise<void> => {
    mark(spec.featureId, { status: "running", startedAt: new Date().toISOString() });
    try {
      const { outcome, laneDir } = await drive(spec);
      if ((outcome as { done?: true }).done === true) {
        outcomes.set(spec.featureId, { featureId: spec.featureId, kind: "done" });
        mark(spec.featureId, { status: "ok", endedAt: new Date().toISOString() });
        args.onDelivered?.(spec.featureId);
      } else if ((outcome as { raisedToHil?: true }).raisedToHil === true) {
        const h = outcome as { describe: string | null };
        outcomes.set(spec.featureId, { featureId: spec.featureId, kind: "hil", describe: h.describe, laneDir });
        // RAISED TO HIL: resumable, awaiting a human resolution (reopen + re-author). `waiting`, not
        // `running` — the drive is NOT working this lane. The dashboard flashes the escalation turn red
        // from the lane mirror's folded focus; this status just drives the swimlane's paused label.
        mark(spec.featureId, { status: "waiting" });
      } else {
        const h = outcome as { describe: string | null; approve: GateApproveEnact | null };
        outcomes.set(spec.featureId, { featureId: spec.featureId, kind: "halted", describe: h.describe, approve: h.approve, laneDir });
        // Parked at a HITL gate: resumable, awaiting a human approval. `waiting`, not `running` — the
        // drive is NOT actively working this lane (marking it `running` made a paused lane read as
        // live). The dashboard reads the SPECIFIC gate from the lane mirror's folded focus.
        mark(spec.featureId, { status: "waiting" });
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      outcomes.set(spec.featureId, { featureId: spec.featureId, kind: "fail", error });
      mark(spec.featureId, { status: "fail", endedAt: new Date().toISOString(), error });
      // PARALLEL (cap >= 2): do NOT rethrow — we want the FULL aggregate (every lane's terminal state),
      // not a fail-fast. SERIAL (cap 1): RETHROW so the coordinator's stopOnFailure drains the queue and
      // the sprint HALTS here (the later features stay never-started = `held`), raising to HITL instead
      // of blowing past the error to the next feature.
      if (args.cap === 1) throw e;
    }
  };

  // SERIAL (cap 1): HALT on the first feature failure — do not advance to the next feature. A true
  // fan-out (cap >= 2) stays failure-isolated (drain + aggregate every lane).
  await runFeatureLanes({ features, cap: args.cap, driveInLane, stopOnFailure: args.cap === 1 });
  // Aggregate in the input feature order (reads naturally in the report + matches the manifest). A
  // feature with no recorded outcome was NEVER STARTED — in a serial halt the sprint stopped at an
  // earlier feature's failure, so report it as `held`, never a spurious "blocked"/fail.
  for (const id of skipped) outcomes.set(id, { featureId: id, kind: "done" });
  return args.featureIds.map(
    (id) => outcomes.get(id) ?? { featureId: id, kind: "held" as const },
  );
}

/** `--sprint --parallel` whose backlog was not committed at entry. PLANNING is serial (one shared
 *  sub-machine), so drive it first; a planning pause (a gate, or requests the PO must author) is reported
 *  and ends this invocation. Once planning completes, fan the committed backlog out in the SAME
 *  invocation. undefined = nothing to parallelize (a lone-feature sprint): the caller drives it serially. */
export async function planThenFanOutSprint<P extends { pendingGate?: unknown; pendingInput?: unknown }>(steps: {
  drivePlanning: () => Promise<P>;
  onPlanningPaused: (planning: P) => number;
  fanOut: () => Promise<number | undefined>;
}): Promise<number | undefined> {
  const planning = await steps.drivePlanning();
  if (planning.pendingGate || planning.pendingInput) return steps.onPlanningPaused(planning);
  return steps.fanOut();
}
