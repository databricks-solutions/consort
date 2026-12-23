// Parallel feature build lanes — the lane ISOLATION primitive.
//
// To build N independent features CONCURRENTLY, each lane needs an isolated runtime so
// two lanes never collide. A FEATURE already owns its own git branch (feature-<id>) and
// its own paired Lakebase branch, so per-feature isolation falls out of giving each lane
// a worktree on that branch; the app port auto-relocates (resolveServeBaseUrl), so
// concurrent lanes self-allocate.
//
// Two phases, one primitive — the lane differs only in how its worktree is seeded:
//   - BUILD: the feature branch already EXISTS (carries the design corpus + the built base),
//     so the worktree checks it out directly (`git worktree add <path> <branch>`).
//   - DESIGN: the feature branch does NOT exist yet (the design corpus is what the lane
//     produces), so with `baseRef` set the worktree is checked out DETACHED at that ref (the
//     ref carrying the committed feature-request + product artifacts) and the serialized claim
//     below CREATES the branch (git checkout -b) + its paired Lakebase branch from the base.
//
// Recipe (proven LIVE by a serial build + two concurrent lanes on the stockflow bed):
//   - working tree: a git WORKTREE on the feature's branch (build: checked out to the
//     existing branch carrying its design corpus + built base; design: detached at baseRef,
//     the claim then forks the feature branch from it).
//   - runtime: copy the gitignored .lakebase (SCM claim) + .env (DSN) into the lane; a
//     bare worktree has neither.
//   - claim: the drive claims the paired branch as an un-skippable Step 0 on EVERY entry
//     (design/build/deploy) — but that Step 0 is NOT serialized across lanes, so N drives
//     claiming at once race the shared SCM state (seen live: a lane lost the claim + failed).
//     So the lane PRE-CLAIMS its feature SERIALLY here, and the drive's Step 0 then finds it
//     already claimed and no-ops (idempotent). The claim also checks the branch out in the
//     lane cwd, so design's detached worktree lands ON the freshly-created feature branch.
//       * SERIALIZED across concurrent lanes — a process-wide gate serializes the fast claim;
//         the long design/build work that follows stays fully parallel.
//       * --reset-stale-branch — a reused paired branch left `db-ahead-of-code` by an
//         earlier run (its migration git-reset away, the DB branch not) blocks the claim;
//         the reset drops it + re-forks CLEAN from the tier, giving a clean base per run
//         (the tool's own documented remedy). Safe concurrently: each lane re-forks only
//         its OWN feature's branch, and the resets are serialized with the claim.
//
// Everything is injectable so the coordinator tests stay hermetic (no real git/Lakebase).

import { stopLaneServers } from "./lane-servers.js";
import { laneRootDir } from "./lane-root.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, cpSync, readFileSync, writeFileSync, realpathSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { ARTIFACT_ROOT } from "../config/consort-paths.js";

/** The abs ~/.claude.json path (the workspace-trust registry claude -p reads). */
function claudeConfigPath(): string {
  return join(homedir(), ".claude.json");
}

/** Canonical path key claude keys trust by (realpath, so a /tmp vs /private/var symlink matches). */
function trustKey(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** Is the MAIN project dir already trusted (the human accepted the dialog / setup.sh set it)? Only
 *  when true do we propagate trust to a lane worktree — we never grant NEW trust, only carry forward
 *  the human's existing decision for THIS project to its ephemeral worktree. */
function defaultIsProjectTrusted(projectDir: string): boolean {
  try {
    const cfg = JSON.parse(readFileSync(claudeConfigPath(), "utf8")) as {
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
    };
    return cfg.projects?.[trustKey(projectDir)]?.hasTrustDialogAccepted === true;
  } catch {
    return false;
  }
}

/** Add (trusted=true) or remove (false) a lane worktree's trust entry in ~/.claude.json. Keyed by the
 *  worktree's realpath (the cwd claude -p runs in). Best-effort + idempotent; removal on teardown keeps
 *  ~/.claude.json from accreting dead /tmp entries. */
function defaultSetLaneTrust(laneDir: string, trusted: boolean): void {
  try {
    const p = claudeConfigPath();
    const cfg = JSON.parse(readFileSync(p, "utf8")) as {
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
    };
    if (!cfg.projects) cfg.projects = {};
    const key = trustKey(laneDir);
    if (trusted) {
      (cfg.projects[key] ??= {}).hasTrustDialogAccepted = true;
    } else {
      delete cfg.projects[key];
    }
    writeFileSync(p, `${JSON.stringify(cfg, null, 2)}\n`);
  } catch {
    /* best-effort: a lane on default perms still runs (it just loses the project allowlist) */
  }
}

/**
 * Reset a lane's COPIED `.lakebase/workflow-state.json` to the unclaimed `scaffold-complete`
 * baseline: keep the project identity (project_id / tier_topology / parent_branch / version /
 * $schema), drop the inherited claim (feature_id / branch / lakebase_branch_uid / claimed_at).
 * The file itself MUST stay present — the claim CLI errors `no-state-file` without it — but its
 * CLAIM is a per-lane fact. Inheriting the main worktree's feature_id makes the lane's own claim
 * see a foreign claim and refuse it; the scaffold-complete baseline lets each lane fork its OWN
 * feature cleanly, regardless of main's claim state (so the coordinator never has to park it).
 * Best-effort: if the file is absent/unparseable the claim surfaces the real error.
 */
/** The lane `.consort` top-level entries EXCLUDED from the durable `recorded-artifacts/` snapshot: only
 *  the NON-foldable runtime — the nested lane mirrors, the RECORD_DIR metadata, and the live reasoning
 *  sidecar. Everything else (the per-feature design corpus, planning, cycles, deploy, sprints, …) IS a
 *  produced artifact and is mirrored for the dashboard's phase -> artifacts drill-down. Crucially, the
 *  FOLDABLE timeline — `agent-log.jsonl`, `turns/`, `next.json` — is KEPT in the snapshot (it is NOT in
 *  this exclude set): the snapshot is the lane's ONE durable corpus, and the timeline must survive the
 *  worktree teardown so the dashboard can scrub back into a left/ended feature lane and still show its
 *  event log + the turn steps lighting up the agent boxes. (The root-level copies are the live tail and
 *  can be reclaimed with the worktree; the snapshot is what persists for the whole sprint.) */
const LANE_SNAPSHOT_EXCLUDE = new Set(["lanes", "record", "agent-live.log"]);

/** Copy a lane worktree's FOLDABLE `.consort` state (the agent-log event stream, the per-turn
 *  directories, and the stop-state pointer) into `mirrorDir` under the MAIN project, so the dashboard
 *  can fold the lane's board even after its ephemeral worktree is torn down. Also mirrors the produced
 *  ARTIFACT tree into `mirrorDir/recorded-artifacts/` (everything under `.consort` except the runtime
 *  entries), so the lane's phase -> artifacts drill-down has content. Best-effort + idempotent; called
 *  on a timer during the run (near-live) and once on teardown. */
function syncLaneState(laneConsort: string, mirrorDir: string): void {
  try {
    mkdirSync(mirrorDir, { recursive: true });
    // Write the lane's WORKTREE root (the parent of its `.consort`) so the dashboard can read produced
    // APP CODE (client/, app/, tests/, … — outside `.consort`, so never in `recorded-artifacts/`) from
    // the live worktree at HEAD. Best-effort; a torn-down worktree simply makes those files unreadable.
    try {
      writeFileSync(join(mirrorDir, "worktree.path"), dirname(laneConsort), "utf8");
    } catch {
      /* best-effort */
    }
    for (const rel of ["agent-log.jsonl", "turns", "next.json"]) {
      const src = join(laneConsort, rel);
      if (!existsSync(src)) continue;
      try {
        cpSync(src, join(mirrorDir, rel), { recursive: true });
      } catch {
        /* best-effort per-artifact */
      }
    }
    // The produced artifact tree, in the replay-corpus `recorded-artifacts/` layout the dashboard
    // reads: the whole `.consort` tree MINUS the runtime entries. A `filter` copies subtrees without
    // naming any layout segment.
    try {
      cpSync(laneConsort, join(mirrorDir, "recorded-artifacts"), {
        recursive: true,
        filter: (src) => {
          const rel = relative(laneConsort, src);
          return rel === "" || !LANE_SNAPSHOT_EXCLUDE.has(rel.split(sep)[0]);
        },
      });
    } catch {
      /* best-effort: the artifact mirror is a dashboard aid */
    }
  } catch {
    /* best-effort: the mirror is a dashboard aid, never load-bearing for the run */
  }
}

export function resetLaneClaim(workflowStatePath: string): void {
  try {
    if (!existsSync(workflowStatePath)) return;
    const row = JSON.parse(readFileSync(workflowStatePath, "utf8"));
    delete row.feature_id;
    delete row.branch;
    delete row.lakebase_branch_uid;
    delete row.claimed_at;
    row.state = "scaffold-complete";
    writeFileSync(workflowStatePath, `${JSON.stringify(row, null, 2)}\n`);
  } catch {
    /* best-effort; a missing/invalid row is surfaced by the claim itself */
  }
}

export interface FeatureLaneArgs {
  /** The project's main worktree (the repo the lane worktree is added from). */
  projectDir: string;
  /** Feature id — the lane claims this feature so `--only build` has its claim. */
  featureId: string;
  /** The feature's git branch (e.g. `feature-<id-lowercased>`); the lane worktree is
   *  checked out to it, carrying the feature's design corpus + the built base. */
  featureBranch: string;
  /** DESIGN lane only: the base ref to fork the (not-yet-existing) feature branch from –
   *  the ref carrying the committed feature-request + product artifacts (e.g. the current
   *  HEAD / tier). When set, the worktree is checked out DETACHED at this ref and the
   *  serialized claim below CREATES the feature branch (git checkout -b) + its paired
   *  Lakebase branch from here. When UNSET (build lane), the worktree checks out the
   *  EXISTING feature branch (which already carries the design corpus + the built base). */
  baseRef?: string;
  /** When set, the lane's foldable `.consort` (agent-log/turns/next.json) is synced here — a subdir
   *  under the MAIN project (`.consort/lanes/<feature>`) — periodically during the run and once on
   *  teardown, so the dashboard can show this lane's steps live and after the worktree is gone. */
  laneMirrorDir?: string;
  /** PERSISTENT lane (interactive cap-1 sprint): a STABLE worktree path reused across `/sprint`
   *  re-invocations. When set and the path already exists, the lane is REUSED as-is (its `.consort` —
   *  gates.json + in-flight progress, which are gitignored/uncommitted — stays intact, so a HITL gate
   *  halt resumes in the SAME tree). When absent (parallel fan-out) a fresh ephemeral worktree is made
   *  and always torn down. */
  persistentPath?: string;
  /** PERSISTENT lane: keep the worktree ALIVE (skip teardown) when this returns true for `run`'s
   *  result — i.e. the feature halted at a gate and will resume. Teardown still runs on `done`/throw. */
  keepAlive?: (result: unknown) => boolean;
  // ── injection seams (hermetic tests) ──────────────────────────────────────
  addWorktree?: (a: { projectDir: string; path: string; branch: string; createFromRef?: string }) => void;
  /** For hermetic tests: override the kept-lane lookup (default scans `git worktree list`). */
  findKeptLane?: (projectDir: string, featureId: string) => string | undefined;
  removeWorktree?: (a: { projectDir: string; path: string }) => void;
  /** Stop the lane's served app before its worktree is removed (default stopLaneServers). */
  stopServers?: (worktreePath: string) => void;
  claimFeature?: (a: { cwd: string; featureId: string }) => void;
  /** Is the MAIN project trusted? (default: read ~/.claude.json). Only then is trust propagated. */
  isProjectTrusted?: (projectDir: string) => boolean;
  /** Add/remove the lane worktree's ~/.claude.json trust entry (default: real ~/.claude.json write). */
  setLaneTrust?: (laneDir: string, trusted: boolean) => void;
}

export interface FeatureLaneContext {
  /** The lane's isolated git worktree path — the cwd the feature build runs in. */
  cwd: string;
  /** The feature's git branch, checked out in this lane worktree. */
  featureBranch: string;
}

function cleanFeatureId(featureId: string): string {
  return featureId.replace(/[^a-zA-Z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase();
}

// SERIALIZE the claim across concurrent lanes (same coordinator process): the claim +
// its --reset-stale-branch re-fork touch shared SCM state, so one must finish before the
// next starts. The long builds that follow run fully in parallel.
let claimGate: Promise<void> = Promise.resolve();
function serializeClaim(doClaim: () => void): Promise<void> {
  const run = claimGate.then(async () => {
    doClaim();
  });
  claimGate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Provision an isolated lane for one feature, hand its worktree to `run`, and ALWAYS tear
 * the worktree down afterwards (best-effort; `git worktree prune` is the backstop). `run`
 * executes the feature build inside `ctx.cwd` against the feature's (reset-clean) paired
 * Lakebase branch. A throw in `run` still tears down.
 */
export async function withFeatureLane<T>(
  args: FeatureLaneArgs,
  run: (ctx: FeatureLaneContext) => Promise<T> | T,
): Promise<T> {
  const addWorktree =
    args.addWorktree ??
    ((a) => {
      // Decide by whether the feature branch ALREADY exists, not by phase name, so one rule covers
      // every mode: build/deploy (branch exists, carries the design corpus + built base) and a
      // sprint on a design-complete feature → check the branch out; design (branch absent, its
      // corpus is what the lane produces) and a sprint from a feature-request-only base (branch
      // absent + a createFromRef) → DETACHED worktree at the base, the serialized claim then
      // creates the branch (git checkout -b from this HEAD) + its paired Lakebase branch.
      let branchExists = false;
      try {
        execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${a.branch}`], { cwd: a.projectDir });
        branchExists = true;
      } catch {
        branchExists = false;
      }
      if (!branchExists && a.createFromRef) {
        execFileSync("git", ["worktree", "add", "--detach", a.path, a.createFromRef], {
          cwd: a.projectDir,
          stdio: "ignore",
        });
      } else {
        // branch exists → check it out; or no base given → let git surface a clear invalid-ref error
        execFileSync("git", ["worktree", "add", a.path, a.branch], { cwd: a.projectDir, stdio: "ignore" });
      }
    });
  const removeWorktree =
    args.removeWorktree ??
    ((a) => {
      try {
        execFileSync("git", ["worktree", "remove", "--force", a.path], { cwd: a.projectDir, stdio: "ignore" });
      } catch {
        /* reaped by `git worktree prune`; never fail teardown */
      }
    });
  const claimFeature =
    args.claimFeature ??
    ((a) => {
      // Claim this feature, resetting a stale (db-ahead-of-code) paired branch to a clean
      // re-fork from the tier. Capture output so a failure is DIAGNOSABLE.
      execFileSync(
        join(a.cwd, "scripts", "lk"),
        ["lakebase-scm-claim-feature-branch", a.featureId, "--reset-stale-branch"],
        { cwd: a.cwd, stdio: ["ignore", "pipe", "pipe"] },
      );
    });
  const isProjectTrusted = args.isProjectTrusted ?? defaultIsProjectTrusted;
  const setLaneTrust = args.setLaneTrust ?? defaultSetLaneTrust;

  // PERSISTENT lane (interactive cap-1): a STABLE path reused across `/sprint` re-invocations. If it
  // already exists it is REUSED as-is (its gitignored `.consort` — gates.json + progress — is intact,
  // so a HITL gate halt resumes in the same tree). Else (parallel fan-out) a fresh ephemeral worktree.
  // A parallel fan-out lane that ended NON-clean (raised / failed) is KEPT for diagnosis + resume (never
  // pruned on a non-merge). A re-run must RESUME that kept lane — its gitignored .consort run state
  // (resolved escalations, cycles, the experiment it is on) lives only there — rather than mkdtemp a new
  // one: the kept worktree still has the feature branch checked out, so a fresh `git worktree add` of the
  // same branch FAILED ("already checked out"), and a lane whose kept tree sat on its experiment branch
  // silently restarted from scratch in a second tree. Look the kept lane up among git's registered
  // worktrees by the lane path prefix (the ONE naming used here).
  const kept = args.persistentPath ? undefined : (args.findKeptLane ?? findKeptLaneWorktree)(args.projectDir, args.featureId);
  const worktreePath =
    args.persistentPath ?? kept ?? mkdtempSync(join(laneRootDir(args.projectDir), `feature-lane-${cleanFeatureId(args.featureId)}-`));
  const reuse = (args.persistentPath != null && existsSync(worktreePath)) || kept != null;
  // Propagate the MAIN project's EXISTING trust to this worktree (never grant new trust): a lane runs
  // `claude -p` with cwd = this dir, untrusted by default, so the role turns would drop the project's
  // .claude/settings.json allowlist. Carrying the human's already-made trust decision keeps it; removed
  // on teardown so ~/.claude.json never accretes dead paths. (Finding F-B, lanes.)
  const laneTrusted = isProjectTrusted(args.projectDir);
  let added = reuse; // a reused persistent worktree already exists (git worktree present)
  let syncTimer: ReturnType<typeof setInterval> | undefined;
  let keep = false; // persistent lane halted at a gate → keep the worktree for the resume
  try {
    if (!reuse) {
      addWorktree({ projectDir: args.projectDir, path: worktreePath, branch: args.featureBranch, createFromRef: args.baseRef });
      added = true;
      // `git worktree add` checks out only TRACKED files; the scoped drive reads the gitignored
      // .lakebase (project/Lakebase config, kit refs, the SCM state row) + .env (the DSN) from its
      // cwd. Copy them in, then RESET the copied workflow-state.json's claim to the unclaimed
      // baseline (resetLaneClaim): the file must be present (the claim errors `no-state-file`
      // without it) but its inherited feature_id must NOT be — else the lane's claim refuses a
      // foreign claim (the live F2/F4 "already claimed other").
      for (const rel of [".lakebase", ".env"]) {
        const src = join(args.projectDir, rel);
        if (existsSync(src)) {
          try {
            cpSync(src, join(worktreePath, rel), { recursive: true });
          } catch {
            /* best-effort provision */
          }
        }
      }
      resetLaneClaim(join(worktreePath, ".lakebase", "workflow-state.json"));
    }
    if (laneTrusted) setLaneTrust(worktreePath, true); // carry the project's trust (idempotent on reuse)
    // Mirror the lane's foldable .consort to the main project — PERIODICALLY while it runs (so the
    // dashboard shows the lane's steps live) and ONCE more on teardown (so it survives the worktree
    // removal). This is the dashboard's per-lane data source; RECORD_DIR does NOT capture the
    // agent-log + turns the fold needs, so we sync them directly.
    const laneConsort = join(worktreePath, ARTIFACT_ROOT);
    if (args.laneMirrorDir) syncLaneState(laneConsort, args.laneMirrorDir);
    if (args.laneMirrorDir) {
      syncTimer = setInterval(() => syncLaneState(laneConsort, args.laneMirrorDir as string), 2000);
      if (typeof syncTimer.unref === "function") syncTimer.unref();
    }
    // Claim THIS feature in the lane (SERIALIZED) on FIRST provision only — a reused persistent lane is
    // already claimed (the claim is in its kept .lakebase), and re-resetting would strip it.
    if (!reuse) await serializeClaim(() => claimFeature({ cwd: worktreePath, featureId: args.featureId }));
    const result = await run({ cwd: worktreePath, featureBranch: args.featureBranch });
    keep = args.keepAlive ? args.keepAlive(result) : false;
    return result;
  } catch (e) {
    // DIRECTIVE: a worktree is pruned ONLY on a clean, successful completion (a merged lane). A run that
    // THREW — a hard failure, a deploy-verify fail, a raise-to-HIL surfaced as a throw — is NEVER pruned:
    // the worktree + its forensics (Playwright test-results, the full .consort, logs) are kept so the
    // failure can be diagnosed or resumed. Pruning a failed run (as the proxy fan-out used to) destroys
    // exactly the evidence the human needs.
    keep = true;
    throw e;
  } finally {
    if (syncTimer) clearInterval(syncTimer);
    // final sync WHILE the worktree still exists (captures the lane's terminal state for the dashboard)
    if (args.laneMirrorDir) syncLaneState(join(worktreePath, ARTIFACT_ROOT), args.laneMirrorDir);
    // KEEP the worktree + its trust unless the lane reached a clean, prunable success (keepAlive=false,
    // no throw). A gate halt, a raise-to-HIL, or any failure keeps it — a worktree is pruned ONLY on a
    // successful completion.
    if (!keep) {
      if (laneTrusted) setLaneTrust(worktreePath, false); // remove the lane's trust entry (no dead keys)
      // Stop the app servers the lane's deploys left running BEFORE its worktree goes: removing the worktree
      // never stopped them, so every lane leaked its uvicorn processes (ports + connections to deleted
      // Lakebase branches; ~100 orphans after Action Tracker sprint 2).
      (args.stopServers ?? ((w: string) => void stopLaneServers(w)))(worktreePath);
      if (added) removeWorktree({ projectDir: args.projectDir, path: worktreePath });
      if (existsSync(worktreePath)) {
        try {
          rmSync(worktreePath, { recursive: true, force: true });
        } catch {
          /* the worktree remove already unlinked it in the common case */
        }
      }
    }
  }
}

/** The path of a KEPT lane worktree for `featureId` (a prior non-clean run's, still registered with git),
 *  or undefined. Lanes are created as `<tmp>/feature-lane-<clean-id>-<random>`; this matches that prefix
 *  among `git worktree list --porcelain` entries that still exist on disk. Best-effort: any git error
 *  reads undefined (a fresh lane is provisioned as before). */
export function findKeptLaneWorktree(projectDir: string, featureId: string): string | undefined {
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: projectDir, encoding: "utf8" });
    const prefix = `feature-lane-${cleanFeatureId(featureId)}-`;
    for (const line of out.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const p = line.slice("worktree ".length).trim();
      const base = p.split("/").pop() ?? "";
      if (base.startsWith(prefix) && existsSync(p)) return p;
    }
  } catch {
    /* best-effort */
  }
  return undefined;
}
