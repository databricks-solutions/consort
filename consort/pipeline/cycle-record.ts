// Cycle recording is an ORCHESTRATION concern, not a role concern.
//
// The Navigator and Driver are pure: the Navigator writes the next failing
// test, the Driver writes the production code and runs the project's test
// command (uv run pytest / npm test / ./mvnw test, per the AC layer, against
// the experiment branch's .env-pointed DB). NEITHER touches git, the cycle
// artifacts, or the runner-outcome bookkeeping. The deterministic driver calls
// the two functions here (via the consort-cycle CLI) to RECORD the cycle:
//
//   beginNextPendingCycle – after the Navigator: stamp a RED cycle (red_at +
//     layer) for the first test-list item that has no cycle yet.
//   greenOpenCycle – after the Driver: record the runner outcome + stamp GREEN
//     on the open RED cycle. Per the "driver runs, orchestration records"
//     contract, the run already happened in the Driver's loop; this records it.
//
// Both read the SAME per-story test-list (storyTestListJson) + cycle artifacts
// the probe reads, so producer (orchestration) and consumer (probe) cannot
// drift – the bug that stalled the live smoke (the Navigator hand-wrote a
// cycle with `status:"red"` instead of the `red_at` the probe reads).

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { execFileSync } from "node:child_process";
import { consortEnv } from "../../consort/config/consort-env.js";
import { join, dirname, basename } from "path";
import {
  storyTestListJson,
  cyclesRootDir,
  acReviewJson,
  acReviewVerdictJson,
  storyReviewJson,
  storyReviewVerdictJson,
  ALL_ARTIFACT_ROOTS,
  designGuideJson,
  featureResolved,
} from "../../consort/config/consort-paths.js";
import { verifyGateIntegrity } from "../../consort/gates/verify-gate-integrity.js";
import { resolveArtifactInputs } from "../../consort/gates/gate-conformance-guard.js";
import { markTestItemGreen } from "../test-list/test-list.js";
import { listExperiments } from "../../consort/experiment/experiment.js";
import { ensureDeployedAndVerify, type VerifyTiming } from "../deploy/deploy.js";
import { featureTestFiles } from "../deploy/feature-test-scope.js";
import { writeEscalation, type Escalation } from "../../consort/gates/escalation.js";
import { readSmellsLog, markSmellResolved, isBuildRefactorRoutableSmell, hasOpenBuildRefactorRoutableSmell, writeSmellsLog, hasOpenSmell } from "../smells/smells.js";
import { checkUxClean, summarizeUxViolations, readAppIconFromGuide, readDesignContract, installBrandAsset, applyBrandIconReference } from "../architecture/design-adherence.js";
import { collectLayeringViolations } from "../architecture/layering-clean.js";
import {
  readGreenFailure,
  writeGreenFailure,
  clearGreenFailure,
  readSupersededTests,
  markSupersessionRefactored,
  markRegressionFixAttempted,
  regressionFixExhausted,
  rearmRegressionFix,
} from "../smells/supersession.js";
import { checkContractClean, supersededTestCandidates } from "../architecture/contract-clean.js";
import { readRefactorVerifyAssessMarker, writeRefactorVerifyAssessMarker, clearRefactorVerifyAssessMarker } from "../smells/refactor-verify-assess.js";
import { checkMigrationAppClean } from "../architecture/migration-app-clean.js";
import { checkShippedMigrationImmutable } from "../architecture/migration-history-clean.js";
import { checkTestSmells, AUTHOR_LAYER_TEST_SMELLS, resilienceViolations } from "../architecture/test-smell-clean.js";
import { readReauthorMarker, writeReauthorMarker } from "../smells/reauthor-resilience.js";
import { emitAgentLogEvent, type AgentLogEventInput } from "../../consort/logging/agent-log.js";
import { commitAllIfChanged } from "@databricks-solutions/lakebase-scm-utils/git";
import { assertCommitTargetNotProtected, ProtectedBranchCommitError } from "@databricks-solutions/lakebase-scm-utils/lakebase";
import {
  beginCycle,
  recordRunnerOutcome,
  markGreen,
  recordBatchSplitGreen,
  coveredTestIds,
  readAcLayer,
  type CycleArtifact,
  type CycleScope,
} from "./run-cycle.js";
import { splitBatchByResult, testidToTestName } from "./batch-decompose.js";
import type { AcLayer } from "../../consort/experiment/experiment.js";

/**
 * Commit the working tree (production code + tests + cycle artifacts) on the
 * current experiment branch after a GREEN or a completed REFACTOR, so each TDD
 * transition is its own commit – the canonical "commit when green, commit the
 * refactor" rhythm.
 *
 * This is what makes `accept`'s `git merge <experiment> into <feature>` carry
 * real commits up to the feature branch, and leaves a clean tree for the
 * promote phase's `prepare-pr` (which refuses an uncommitted working tree).
 * Before this, the build wrote code but never committed it, so the experiment
 * merge was vacuous and promote's prepare-pr aborted on a dirty tree.
 *
 * Best-effort: a missing git repo (hermetic unit runs) or a clean tree
 * (nothing to commit) never breaks the cycle transition – mirroring this
 * file's logging resilience. A genuine failure leaves the tree dirty, which
 * prepare-pr catches downstream rather than the build stamping a false state.
 */
/**
 * Stage + commit the experiment branch's CODE – the canonical build-commit
 * policy, shared by the per-cycle green/refactor commits AND the accept/merge
 * precondition so both leave an identical clean code tree.
 *
 * Commits code + the stable design corpus. Excludes the churny orchestration
 * metadata (.tdd state churns every turn; .lakebase is SCM state): committing
 * those onto the experiment branch makes their committed copy diverge from the
 * feature branch, which then breaks accept's `git checkout <feature>`.
 * prepare-pr's dirty check ignores the same prefixes, so this leaves a clean
 * CODE tree for promote.
 *
 * BUT force-include the project-level design + architecture corpora:
 *   `.tdd/design/`        – the design guide + IA (UX Designer).
 *   `.tdd/architecture/`  – the architecture conventions (the canonical
 *                           role -> module layout the first feature pins).
 * Both are written ONCE in the design phase and never touched during build, so
 * they do NOT churn or diverge. Committing them here carries them onto the
 * feature branch's PR to the parent tier, so the NEXT feature (forked from that
 * tier) inherits them – `designGuideReady` skips re-authoring the design system,
 * and `conventionsReady` makes the architect inherit + conform to the
 * established layout instead of re-deriving it.
 *
 * Returns true when a commit was made. Throws on a genuine git failure (callers
 * that want best-effort wrap it in try/catch).
 */
// FEIP-8023: build/experiment commits must never land on a protected tier – the
// guard + error live in the tier-protection home (branch-utils). Re-exported so
// the build lane's public surface still carries the error its commit path throws.
export { ProtectedBranchCommitError };

export async function commitExperimentCode(
  projectDir: string,
  message: string,
  opts?: { featureCorpus?: string },
): Promise<boolean> {
  // Never commit build output onto a shared tier (FEIP-8023). Checked before
  // staging anything so a wrong-branch commit fails loud instead of polluting it.
  await assertCommitTargetNotProtected(projectDir);
  const featureCorpus = opts?.featureCorpus;
  return commitAllIfChanged({
    cwd: projectDir,
    message,
    // Also exclude per-agent local memory (.claude/agent-memory/): like the
    // artifact-root observability it churns every run and is not feature code;
    // committing it onto the experiment branch would diverge from the feature
    // branch (and it already blocks the fork via assertCleanForFork). Gitignored
    // too. The artifact roots (.consort + legacy) come from the single source of
    // truth, so a root rename never leaves a stale literal here.
    exclude: [...ALL_ARTIFACT_ROOTS, ".lakebase", ".claude/agent-memory"],
    // ...but DO commit the design + architecture artifacts under whichever root
    // this project uses (the design lane's durable output belongs on the branch),
    // and, when a featureCorpus is named (the design-complete commit passes it),
    // THIS feature's per-feature design corpus (feature-spec, architecture,
    // db-design, test-list, stories/**, pipeline.json) so a `--only design` drive
    // leaves the feature branch with its corpus COMMITTED instead of stranded
    // untracked. Scoped to the one feature so build-cycle commits (no featureCorpus)
    // stay code-only (this function is otherwise deliberately corpus-excluding).
    include: [
      ...ALL_ARTIFACT_ROOTS.flatMap((r) => [`${r}/design`, `${r}/architecture`]),
      ...(featureCorpus ? ALL_ARTIFACT_ROOTS.map((r) => `${r}/features/${featureCorpus}`) : []),
    ],
    // Allow-list NEW untracked files to the project's source/test/migration roots
    // (tracked edits anywhere are still staged). A design-lane agent that writes a
    // mis-quoted junk file to the repo root must not get it committed onto the
    // experiment branch, and must not block the fork.
    untrackedAllow: ["app", "src", "lib", "server", "client", "tests", "test", "alembic", "migrations", "db"],
  });
}

/**
 * Accept-only companion to commitExperimentCode: commit the drive's own TRACKED bookkeeping/audit
 * that this story's turns updated — `workflow-state.json`, `smells.json`, `features/<F>/pipeline.json`,
 * plus the rest of the tracked artifact-root corpus (escalations/, intake/, deploy-evidence/, turns/).
 *
 * commitExperimentCode is CODE-ONLY: it excludes the artifact roots so mid-build cycle commits stay
 * clean. That leaves those TRACKED `.consort` state files DIRTY, and the accept's `mergePaired` then
 * checks out the feature branch and git ABORTS on them ("your local changes would be overwritten") —
 * the recurring accept HIL where a human commits them by hand. Commit them here, at ACCEPT only, so
 * they travel onto the feature branch as the audit trail (the scaffold's .gitignore already frames
 * this state as the "committed corpus").
 *
 * Scoped to the artifact roots (force-staged under an exclude-everything), so CODE (already committed
 * above) never re-commits and, crucially, the genuinely-transient churn the .gitignore excludes
 * (next.json, cycles/, experiments/, the ROOT pipeline.json, agent-log.jsonl, the recorder scratch)
 * never rides along — `git add` skips ignored paths. No-op on a clean tree; never commits onto a
 * protected tier. Accept-only by design: running it per-cycle would re-introduce the churn-divergence
 * commitExperimentCode's code-only policy exists to avoid.
 */
export async function commitDriveStateForAccept(projectDir: string, message: string): Promise<boolean> {
  await assertCommitTargetNotProtected(projectDir);
  // An empty untrackedAllow is commitAllIfChanged's `git add -A` mode: it stages every change, TRACKED
  // and NEW-but-not-ignored alike (so a new story's non-ignored artifacts ride along to the feature
  // branch). It does NOT force-add ignored paths, so next.json / cycles/ / the root pipeline.json stay
  // out. (An `include:` of the artifact root would `git add -f` and drag those ignored files in.)
  return commitAllIfChanged({ cwd: projectDir, message, untrackedAllow: [] });
}

/**
 * Commit ONLY the already-TRACKED drive state (`git add -u`): the durable ledger
 * (`features/<F>/pipeline.json`, workflow-state, smells, ...) that changes after a story's accept
 * commit, chiefly the LAST story's acceptance. Untracked run-state (deploy evidence, gate records the
 * branch never tracked) stays out. Used before the PR so the merged ledger shows every story done.
 * No-op when nothing tracked changed; never commits onto a protected tier.
 */
export async function commitTrackedDriveState(projectDir: string, message: string): Promise<boolean> {
  await assertCommitTargetNotProtected(projectDir);
  execFileSync("git", ["add", "-u"], { cwd: projectDir, stdio: "ignore" });
  try {
    execFileSync("git", ["diff", "--cached", "--quiet"], { cwd: projectDir, stdio: "ignore" });
    return false;
  } catch {
    execFileSync("git", ["commit", "-q", "-m", message], { cwd: projectDir, stdio: "ignore" });
    return true;
  }
}

async function commitCycleWork(consortDir: string, message: string): Promise<void> {
  try {
    await commitExperimentCode(dirname(consortDir), message);
  } catch (e) {
    // A wrong-branch commit is NOT best-effort bookkeeping – it means the build
    // is about to pollute a shared tier (FEIP-8023). Re-throw so the run fails
    // loud rather than silently proceeding un-committed onto staging/main.
    if (e instanceof ProtectedBranchCommitError) throw e;
    // Otherwise swallow: the commit is bookkeeping for the SCM/promote phase; a
    // still-dirty tree is caught by prepare-pr's dirty-working-tree guard.
  }
}

/**
 * Best-effort emit of a per-AC cycle event (cycle.review / cycle.refactored) to
 * the centralized agent log. The per-AC review/refactor lane is recorded here
 * (reviewAc/refactorAc), NOT via run-cycle's per-test markRefactored, so the
 * emit must live here too or the central log shows RED/GREEN with no REVIEW or
 * REFACTOR (the gap that left cycle.review/cycle.refactored absent). Mirrors
 * run-cycle's logCycleEvent: observability never breaks a cycle transition.
 */
function logCycleEvent(consortDir: string, event: AgentLogEventInput): void {
  try {
    emitAgentLogEvent(event, { consortDir });
  } catch {
    // swallow: never let logging break a review/refactor record
  }
}

export interface StoryTestItem {
  id: string;
  description: string;
  ac_id: string;
  status?: string;
  /** "behavior" (a pytest-bdd / behavior test through the API, RED-first) or
   *  "fitness" (an architectural constraint test – structural OR a data/persistence
   *  invariant run against the real branch DB; MAY be born-green, a regression
   *  guard that already holds, which is not a stall). Surfaced from the per-story
   *  test-list JSON (the test-strategist writes it). "client" (a Vitest/RTL or
   *  Playwright test under client/tests/) is RED-first like "behavior", never a
   *  born-green guard. */
  kind?: "behavior" | "fitness" | "client" | "component";
}

function readStoryItems(consortDir: string, featureId: string, story: string): StoryTestItem[] {
  const file = storyTestListJson(consortDir, featureId, story);
  if (!existsSync(file)) {
    throw new Error(`per-story test-list not found for ${featureId}/${story} at ${file}`);
  }
  const data = JSON.parse(readFileSync(file, "utf8")) as { items?: StoryTestItem[] };
  return Array.isArray(data.items) ? data.items : [];
}

/** The story's ACs in test-list order (distinct ac_id, first-seen order). The #5
 *  parallel-lanes coordinator fans these out: index 0 is the migration-authoring
 *  serial-first AC, the rest become concurrent lanes. Empty when no test-list. */
export function storyAcOrder(consortDir: string, featureId: string, story: string): string[] {
  let items: StoryTestItem[] = [];
  try {
    items = readStoryItems(consortDir, featureId, story);
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const order: string[] = [];
  for (const it of items) {
    if (it.ac_id && !seen.has(it.ac_id)) {
      seen.add(it.ac_id);
      order.push(it.ac_id);
    }
  }
  return order;
}

/** The story's recorded experiment (slug + branch), so cycles tie to its DB. */
function storyExperiment(consortDir: string, featureId: string, story: string): { slug?: string; branch?: string } {
  const exps = listExperiments(consortDir, featureId, story);
  const e = exps[0];
  return { slug: e?.experiment_slug, branch: e?.branch_id };
}

/**
 * Every cycle artifact for the story, scanned straight off disk
 * (cycles/<F>/<S>/<AC>/cycle-NNN.json across ALL ACs). Scanning the dir, not
 * iterating a test-list's ac_ids, means progress is correct even before / apart
 * from the test-list (and matches the probe's own scan).
 */
export function storyCycles(consortDir: string, featureId: string, story: string): CycleArtifact[] {
  const base = join(cyclesRootDir(consortDir), featureId, story);
  if (!existsSync(base)) return [];
  const out: CycleArtifact[] = [];
  for (const acDir of readdirSync(base)) {
    const dir = join(base, acDir);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const f of readdirSync(dir)) {
      if (!/^cycle-\d+\.json$/.test(f)) continue;
      try {
        out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as CycleArtifact);
      } catch {
        /* skip a malformed cycle */
      }
    }
  }
  return out;
}

export interface StoryTestProgress {
  /** Test-list item count (0 if no per-story list yet). */
  total: number;
  /** Test-list items with NO cycle yet (the Navigator's queue). */
  pending: StoryTestItem[];
  /** Cycles that are RED (red_at) but not yet GREEN (green_at) – the Driver's queue. */
  openRed: CycleArtifact[];
  /** Every test-list item has a GREEN cycle (and there is at least one item). */
  allGreen: boolean;
}

/**
 * The story's build progress against its test-list: what the Navigator still
 * owes (pending), what the Driver still owes (openRed), and whether the whole
 * list is green. The SINGLE source the build loop reads, so the orchestration's
 * "navigator vs driver vs done" decision and the cycle CLI's "which test next"
 * can never drift. Tolerant of a missing test-list (returns total:0).
 */
/** The CONSORT_SCOPE_KINDS lane filter (S4-split). A split-AC lane sets it to the kind(s) it owns
 *  ("client" for the e2e lane, "component"[+behavior/fitness] for the unit lane); only those kinds
 *  count for the build STATE (storyTestProgress) AND the verify SELECTION (acTestIdsFor), so the two
 *  lanes build + verify disjoint slices. Unset => null => all kinds (byte-identical to pre-split). */
function scopeKindsSet(): Set<string> | null {
  const raw = (process.env.CONSORT_SCOPE_KINDS ?? "").trim();
  if (!raw) return null;
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

export function storyTestProgress(consortDir: string, featureId: string, story: string): StoryTestProgress {
  let items: StoryTestItem[] = [];
  try {
    items = readStoryItems(consortDir, featureId, story);
  } catch {
    items = [];
  }
  // Parallel per-AC lane scope (#5): when a lane drives ONE AC in its own worktree
  // (CONSORT_SCOPE_AC=<ac>), the whole build state derives from only that AC's
  // test-list items — so testsWritten / codeWritten / allGreen + every per-AC probe
  // (all keyed off this) bound the serial loop to that AC's RED -> GREEN, and the
  // lane reaches "all (scoped) green" (await-acceptance) when its AC is done. Unset
  // (the normal drive / the serial-first AC) => the full story, byte-identical.
  const scopeAc = (process.env.CONSORT_SCOPE_AC ?? "").trim();
  if (scopeAc) items = items.filter((i) => i.ac_id === scopeAc);
  // Split-AC lane scope (S4-split): when a heavy AC is split into per-kind lanes (e.g. AC4.e2e scoped
  // to "client", AC4.unit to "component"), CONSORT_SCOPE_KINDS bounds the build STATE to that lane's
  // kinds — so each lane's RED->GREEN + allGreen cover only its own test slice and the two lanes author
  // disjoint slices concurrently. Unset (the common case) => all kinds, byte-identical to pre-split.
  const scopeKinds = scopeKindsSet();
  if (scopeKinds) items = items.filter((i) => typeof i.kind === "string" && scopeKinds.has(i.kind));
  const allCycles = storyCycles(consortDir, featureId, story);
  const cycles = scopeAc ? allCycles.filter((c) => c.ac_id === scopeAc) : allCycles;
  // A cycle covers one (per-test) or several (P8b batch) test ids; coveredTestIds
  // reads either shape, so progress is correct in both loop-granularity modes.
  const cycledTestIds = new Set(cycles.flatMap((c) => coveredTestIds(c)));
  const greenTestIds = new Set(cycles.filter((c) => c.green_at).flatMap((c) => coveredTestIds(c)));
  const pending = items.filter((i) => !cycledTestIds.has(i.id));
  const openRed = cycles.filter((c) => c.red_at && !c.green_at);
  const allGreen = items.length > 0 && items.every((i) => greenTestIds.has(i.id));
  return { total: items.length, pending, openRed, allGreen };
}

/**
 * The `kind` ("behavior" | "fitness") of the story's FIRST pending test-list item,
 * or undefined when nothing is pending or the item omits it. Used by the
 * escalation layer to recognize that a `cycle-stall` flagged while the next item
 * is a fitness test is a born-green regression guard (not a stuck build), so it
 * must not hard-halt – the GREEN run is the real arbiter.
 */
export function pendingItemKind(
  consortDir: string,
  featureId: string,
  story: string,
): "behavior" | "fitness" | "client" | "component" | undefined {
  return storyTestProgress(consortDir, featureId, story).pending[0]?.kind;
}

/**
 * Reset a story's BUILD state so a revised story genuinely re-drives instead of
 * re-deploying its stale GREENs. `storyTestProgress` derives "pending" from the
 * cycle records on disk (a test with a cycle is not pending), so a revise that
 * only flips the pipeline status to "designing" leaves every test still
 * "covered" – the build lane sees allGreen, does nothing, and the drive goes
 * straight back to deploy with the same code. Removing the story's cycle
 * artifacts makes all its test-list items pending again; the test-list item
 * statuses are also flipped back to "pending" so the recorded state is honest.
 * Idempotent + tolerant of missing files. Returns what it cleared.
 */
export function resetStoryBuildState(
  consortDir: string,
  featureId: string,
  story: string,
): { cyclesCleared: boolean; testItemsReset: number } {
  const cyclesDir = join(cyclesRootDir(consortDir), featureId, story);
  let cyclesCleared = false;
  if (existsSync(cyclesDir)) {
    rmSync(cyclesDir, { recursive: true, force: true });
    cyclesCleared = true;
  }
  let testItemsReset = 0;
  const tlPath = storyTestListJson(consortDir, featureId, story);
  if (existsSync(tlPath)) {
    try {
      const tl = JSON.parse(readFileSync(tlPath, "utf8")) as {
        items?: Array<{ status?: string }>;
      };
      for (const item of tl.items ?? []) {
        if (item.status && item.status !== "pending") {
          item.status = "pending";
          testItemsReset++;
        }
      }
      writeFileSync(tlPath, JSON.stringify(tl, null, 2) + "\n");
    } catch {
      /* a malformed test-list must never block the reset */
    }
  }
  return { cyclesCleared, testItemsReset };
}

export interface CycleRecordArgs {
  consortDir: string;
  featureId: string;
  story: string;
}

export interface BeginResult {
  recorded: boolean;
  cycleId?: string;
  testId?: string;
  acId?: string;
}

/**
 * Stamp a RED cycle for the first test-list item that has no cycle yet (the
 * test the Navigator was just asked to write). Layer is auto-derived from the
 * AC file by beginCycle. Returns recorded:false when every item already has a
 * cycle (nothing pending).
 */
export function beginNextPendingCycle(args: CycleRecordArgs): BeginResult {
  const { consortDir, featureId, story } = args;
  const pending = storyTestProgress(consortDir, featureId, story).pending[0];
  if (!pending) return { recorded: false };
  flagTestListGateDriftIfAny(consortDir, featureId, story); // RED-start gate-integrity backstop

  const exp = storyExperiment(consortDir, featureId, story);
  const art = beginCycle({
    consortDir,
    feature_id: featureId,
    story_id: story,
    ac_id: pending.ac_id,
    test_id: pending.id,
    test_description: pending.description,
    experiment_slug: exp.slug,
    branch_id: exp.branch,
  });
  return { recorded: true, cycleId: art.cycle_id, testId: pending.id, acId: pending.ac_id };
}

/** Default layer-batch cap (P8b): at most this many test-list items per batch
 *  cycle, so a big homogeneous story does not make one giant GREEN turn. */
export const DEFAULT_BATCH_CAP = 3;

/**
 * P8b (loopGranularity=hybrid-a): stamp ONE RED cycle covering the first pending
 * LAYER's test-list items, capped at `cap` (default 3). The batch unit is the
 * layer because the runner contract is per layer-tag (recordRunnerOutcome ->
 * markGreen): one GREEN turn can only cleanly all-green tests sharing one runner.
 * Items are grouped by their AC's `layer`; the batch is the first pending item's
 * layer, all pending items of that layer (in test-list order), capped.
 *
 * Returns recorded:false when nothing is pending. NEVER stamps an empty batch
 * (the empty-test_ids guard): if a layer somehow yields no ids we do not write a
 * cycle that would green nothing.
 */
/** The test-list items the NEXT layer-batch will cover (P8b): the first pending
 *  layer's pending items, in order, capped. Empty when nothing is pending. The
 *  SINGLE source both beginNextPendingBatch (what it stamps) and the Navigator's
 *  RED directive (what tests to write) read, so they cannot drift. */
export function nextPendingBatch(
  consortDir: string,
  featureId: string,
  story: string,
  cap: number = DEFAULT_BATCH_CAP,
): StoryTestItem[] {
  const effCap = cap > 0 ? cap : DEFAULT_BATCH_CAP;
  const pending = storyTestProgress(consortDir, featureId, story).pending;
  if (pending.length === 0) return [];
  const layerOf = (acId: string): string => readAcLayer(consortDir, featureId, acId) ?? "_nolayer";
  const headLayer = layerOf(pending[0].ac_id);
  return pending.filter((it) => layerOf(it.ac_id) === headLayer).slice(0, effCap);
}

export function beginNextPendingBatch(args: CycleRecordArgs, opts?: { cap?: number }): BeginResult {
  const { consortDir, featureId, story } = args;
  const cap = opts?.cap && opts.cap > 0 ? opts.cap : DEFAULT_BATCH_CAP;
  const batch = nextPendingBatch(consortDir, featureId, story, cap);
  if (batch.length === 0) return { recorded: false }; // nothing pending / empty-batch guard
  flagTestListGateDriftIfAny(consortDir, featureId, story); // RED-start gate-integrity backstop

  const headLayer = readAcLayer(consortDir, featureId, batch[0].ac_id) ?? "_nolayer";
  const head = batch[0];
  const exp = storyExperiment(consortDir, featureId, story);
  // chunk index: how many cycles already exist for this layer in the story, + 1.
  const priorForLayer = storyCycles(consortDir, featureId, story).filter(
    (c) => (c.layer ?? "_nolayer") === headLayer,
  ).length;
  const explicitLayer = headLayer === "_nolayer" ? undefined : (headLayer as AcLayer);
  const art = beginCycle({
    consortDir,
    feature_id: featureId,
    story_id: story,
    ac_id: head.ac_id,
    test_id: head.id,
    test_description: head.description,
    experiment_slug: exp.slug,
    branch_id: exp.branch,
    layer: explicitLayer,
    test_ids: batch.map((b) => b.id),
    chunk: `${headLayer}-${priorForLayer + 1}`,
  });
  return { recorded: true, cycleId: art.cycle_id, testId: head.id, acId: head.ac_id };
}

export interface GreenResult {
  recorded: boolean;
  cycleId?: string;
  testId?: string;
  /** Set when the honest GREEN verify FAILED: the cycle stays RED + an escalation
   *  was raised to the HIL (the orchestration will route to raise-to-hil). */
  escalated?: boolean;
  escalation?: Escalation;
  /** The GREEN verify summary (pass or the failure reason). */
  summary?: string;
  /** Set when the verify failed for the FIRST time: the cycle stays RED + a
   *  green-failure marker is written so the orchestration routes a Navigator
   *  assess turn (supersession vs genuine regression) instead of escalating. */
  needsAssess?: boolean;
  /** Set when a test-RESILIENCE smell fired (unspent one-shot): the cycle stays RED + a
   *  reauthor marker is written so the orchestration routes a Navigator RE-AUTHOR turn
   *  (it edits the flaky test resilient), then re-verifies. */
  needsReauthor?: boolean;
}

/** True when a verify failure summary carries a Databricks auth-expiry signature
 *  (the OAuth session/refresh token is dead, so credential minting was refused).
 *  Such a failure is non-assessable + non-repairable – it needs a human
 *  `databricks auth login` – so the cycle escalates immediately instead of
 *  routing an assess/repair loop that can never converge. Mirrors the CLI
 *  wrapper's isAuthFailure classifier + the Python app's DatabricksAuthExpired. */
export function isAuthExpiredSummary(summary: string | undefined): boolean {
  if (!summary) return false;
  return /refresh token is invalid|could not be retrieved because|reauthenticate|databricks auth login|authentication failed|cached token is (missing|expired)|not authenticated|user is not authorized|no valid.*(credential|token)|invalid.*(access token|credential)|\bunauthorized\b/i.test(
    summary,
  );
}

/** True when a verify failure summary carries a DB-provisioning fault signature
 *  (issue #197): the served database is missing schema the tests expect (an
 *  UNMIGRATED branch serving the E2E app – a stale reused server or a DSN
 *  mismatch) or is unreachable. This is an INFRASTRUCTURE fault, not an app-code
 *  regression: assessing it routes a bounded driver repair that can never
 *  converge (the code is correct; the served DB is not). */
export function isProvisioningFaultSummary(summary: string | undefined): boolean {
  if (!summary) return false;
  return /UndefinedTable|relation "[^"]+" does not exist|no such table|42P01|ECONNREFUSED/i.test(summary);
}

/** Confirm a cycle is genuinely GREEN: returns true only when the project's
 *  verify suite passes against the running app. Injected in tests; the default
 *  is the real deploy-during-build verifier. */
export type GreenVerifier = (args: {
  projectDir: string;
  consortDir: string;
  featureId: string;
  story: string;
  branchId?: string;
  /** The open cycle's test layer (E2E/API/Infra), threaded to the verify so run-tests.sh runs
   *  the slow client Playwright E2E only on an E2E-layer cycle (else the deploy gate). */
  cycleLayer?: string;
  /** Tiered verify: whether this cycle touched a migration (file or @migration test). When false, the
   *  verify skips the slow isolated-branch migration pass (see CycleVerifyArgs.cycleTouchedMigrations).
   *  Undefined on refactor/deploy => the full migration pass runs. */
  cycleTouchedMigrations?: boolean;
  /** Per-cycle SCOPE: the current story's test ids, so the per-cycle verify runs only this story's
   *  tests (the full cross-story suite runs at the unscoped refactor/deploy gates). */
  storyTestIds?: string[];
  /** Per-cycle server SCOPE: whether this story has any client/component/e2e test. When false (a pure
   *  backend/migration story), the per-cycle verify skips the serving app + the client pass (backend
   *  pytest is in-process). Undefined on refactor/deploy => full behavior. */
  storyHasClientTests?: boolean;
}) => Promise<{ passed: boolean; summary: string; failureOutput?: string; timing?: VerifyTiming }>;

/** Tiered verify: did THIS cycle's working-tree changes touch a migration — an `alembic/versions/**`
 *  (or other known migration-dir) file, OR a changed/new TEST file that declares `@pytest.mark.migration`
 *  (the cycle added a reversibility test, which must run this cycle to green honestly)? Drives whether
 *  the slow isolated-branch migration pass runs this cycle. FAIL-SAFE: any git error returns true (run
 *  the pass) so uncertainty never skips coverage; the story-close REFACTOR + feature-deploy gates run
 *  the full migration pass regardless. */
function detectCycleTouchedMigrations(projectDir: string): boolean {
  try {
    const list = (args: string[]): string[] =>
      execFileSync("git", args, { cwd: projectDir, encoding: "utf8" }).split("\n").map((l) => l.trim()).filter(Boolean);
    const files = [...list(["diff", "--name-only", "HEAD"]), ...list(["ls-files", "--others", "--exclude-standard"])];
    if (files.some((f) => /(^|\/)(alembic\/versions|migrations|db\/migrations|src\/migrations)\//.test(f))) return true;
    for (const f of files) {
      if (!/(^|\/)tests?\//.test(f) && !/(^|\/)(test_|.*_test\.)/.test(basename(f))) continue;
      try {
        if (/\bmark\.migration\b/.test(readFileSync(join(projectDir, f), "utf8"))) return true;
      } catch {
        /* file deleted this cycle — cannot declare a marker */
      }
    }
    return false;
  } catch {
    return true; // git unavailable / not a repo — fail safe, run the migration pass
  }
}

/** The current story's test ids (every item in its per-story test-list), for the per-cycle verify
 *  SCOPE: the per-cycle GREEN runs only these (its own story) instead of every feature's suite. Empty
 *  on any read error => unscoped (full) verify, the safe default. */
function storyTestIdsFor(consortDir: string, featureId: string, story: string): string[] {
  try {
    const tl = JSON.parse(readFileSync(storyTestListJson(consortDir, featureId, story), "utf8")) as { items?: Array<{ id?: unknown }> };
    return (tl.items ?? []).map((it) => it.id).filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

/** The current AC's test ids — a TIGHTER per-cycle verify scope than the whole story (#2 impacted-test
 *  selection). A RED→GREEN cycle greens ONE AC's test, so the fast regression check it needs per cycle
 *  is that AC's own tests; the sibling ACs' tests (and all cross-story tests) still run at the UNSCOPED
 *  story-close REFACTOR + feature-deploy gates, which is where a cross-AC break is caught before accept.
 *  Returns [] (=> caller falls back to the full story scope) on any read error OR when the AC has no
 *  matching items, so a mis-tagged ac_id can never silently shrink the verify to nothing. */
function acTestIdsFor(consortDir: string, featureId: string, story: string, acId: string): string[] {
  try {
    const tl = JSON.parse(readFileSync(storyTestListJson(consortDir, featureId, story), "utf8")) as {
      items?: Array<{ id?: unknown; ac_id?: unknown; kind?: unknown }>;
    };
    // S4-split: a split-AC lane verifies only its own kind slice (CONSORT_SCOPE_KINDS) — e.g. AC4.e2e
    // runs only the client tests, AC4.unit only the component ones — so a lane never fails on sibling-
    // slice tests it doesn't own. Unset => all of the AC's kinds (byte-identical to pre-split).
    const scopeKinds = scopeKindsSet();
    return (tl.items ?? [])
      .filter((it) => it.ac_id === acId && (!scopeKinds || (typeof it.kind === "string" && scopeKinds.has(it.kind))))
      .map((it) => it.id)
      .filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

/** Per-AC test-kind composition for the whole story (ac_id -> the distinct kinds present among its
 *  tests). The structural input planAcLanes' split decision reads: an AC with both a heavy (client/e2e)
 *  and a light (component/behavior/fitness) kind is a split candidate. Reads the story test-list
 *  directly (same source as acTestIdsFor); {} on any read error (=> planner sees no kinds, never splits). */
export function acKindsForStory(consortDir: string, featureId: string, story: string): Record<string, string[]> {
  try {
    const tl = JSON.parse(readFileSync(storyTestListJson(consortDir, featureId, story), "utf8")) as {
      items?: Array<{ ac_id?: unknown; kind?: unknown }>;
    };
    const out: Record<string, Set<string>> = {};
    for (const it of tl.items ?? []) {
      if (typeof it.ac_id === "string" && typeof it.kind === "string") (out[it.ac_id] ??= new Set()).add(it.kind);
    }
    return Object.fromEntries(Object.entries(out).map(([ac, ks]) => [ac, [...ks]]));
  } catch {
    return {};
  }
}

/** Read the project's Python test sources (tests/ + tests/step_defs, *.py) for the testid->test-fn map
 *  that batch split-on-failure uses to map a failing pytest node-id back to its test-list id. Bounded,
 *  best-effort ([] on any error — split then re-queues everything, the safe degrade). */
function readProjectTestSources(projectDir: string): string[] {
  const out: string[] = [];
  for (const rel of ["tests", join("tests", "step_defs")]) {
    const dir = join(projectDir, rel);
    if (!existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) {
        if (f.endsWith(".py")) { try { out.push(readFileSync(join(dir, f), "utf8")); } catch { /* skip unreadable */ } }
      }
    } catch { /* skip */ }
  }
  return out;
}

/** The kinds a test-list item carries that the CLIENT pass (Vitest real-backend + Playwright E2E)
 *  covers — everything else (behavior/fitness) is a BACKEND pytest, which runs in-process (TestClient
 *  + direct DB) and needs no serving app. */
const CLIENT_TEST_KINDS = new Set(["client", "component", "e2e"]);

/** Does the current story have ANY client/component/e2e test? When FALSE (a pure backend/migration
 *  story — e.g. an expand/contract schema story of only behavior+fitness tests), the per-cycle GREEN
 *  verify can skip starting the serving app AND skip the client Vitest/E2E pass entirely, because the
 *  backend pytest passes are in-process. FAIL-SAFE: any read error returns true (start the server + run
 *  the client pass, the full behavior), and the story-close REFACTOR + feature-deploy gates run the
 *  full client pass regardless. */
function storyHasClientTestsFor(consortDir: string, featureId: string, story: string, acId?: string): boolean {
  try {
    const tl = JSON.parse(readFileSync(storyTestListJson(consortDir, featureId, story), "utf8")) as {
      items?: Array<{ kind?: unknown; ac_id?: unknown }>;
    };
    // AC-scope (parallel-lane waste cut): in a scoped-lane drive the caller passes the current AC, so
    // a backend-only AC (no client/component/e2e test of its OWN) SKIPS the per-cycle client pass + serve
    // entirely — safe because the deterministic supersession hoist owns the cross-story client tests there.
    // Unscoped (acId undefined) stays STORY-level (the full client suite still detects supersession fleet-wide).
    const items = (tl.items ?? []).filter((it) => !acId || it.ac_id === acId);
    return items.some((it) => typeof it.kind === "string" && CLIENT_TEST_KINDS.has(it.kind));
  } catch {
    return true;
  }
}

/** Test files named on FAILED/FAIL/ERROR lines of a verify's captured output (pytest
 *  `FAILED tests/x.py::...`, vitest `FAIL client/tests/x.test.tsx > ...`). Used only to
 *  decide whether a verify failure is CONFINED to the deferred superseded-candidate set. */
function failedTestFiles(output: string): string[] {
  const files = new Set<string>();
  for (const line of output.split("\n")) {
    if (!/\b(FAILED|FAIL|ERROR)\b/.test(line)) continue;
    for (const m of line.matchAll(/([\w./-]+\.(?:py|tsx|ts))\b/g)) files.add(m[1].replace(/^\.\//, ""));
  }
  return [...files];
}

const defaultGreenVerifier: GreenVerifier = async ({ projectDir, branchId, cycleLayer, cycleTouchedMigrations, storyTestIds, storyHasClientTests }) => {
  const r = await ensureDeployedAndVerify({
    projectDir,
    lakebaseBranch: branchId,
    cycleLayer,
    ...(cycleTouchedMigrations !== undefined ? { cycleTouchedMigrations } : {}),
    ...(storyTestIds && storyTestIds.length > 0 ? { storyTestIds } : {}),
    ...(storyHasClientTests !== undefined ? { storyHasClientTests } : {}),
  });
  // DEFER cross-story supersession (serial-first AC of a fan-out, CONSORT_DEFER_SUPERSESSION):
  // the drop migration THIS AC authored is what makes the prior-story tests fail. Those tests
  // are retargeted ONCE by the coordinator's clearSupersession right after this AC, so they must
  // NOT block this AC's green — otherwise the serial-first AC grinds the whole superseded set
  // reactively (the serial head that starves fan-out). Conservative: only flip fail->pass when
  // EVERY failing file is in the deterministic superseded-candidate set (any other failure is a
  // real regression and stays red).
  if (!r.passed && (process.env.CONSORT_DEFER_SUPERSESSION ?? "").trim() && r.failureOutput) {
    const superseded = new Set(supersededTestCandidates({ projectDir }).candidates.map((c) => c.file));
    const failed = failedTestFiles(r.failureOutput);
    if (superseded.size > 0 && failed.length > 0 && failed.every((f) => superseded.has(f))) {
      return {
        passed: true,
        summary: `${r.summary} — deferred ${failed.length} superseded cross-story file(s) to the supersession sweep`,
        ...(r.timing ? { timing: r.timing } : {}),
      };
    }
  }
  // Surface the verify's captured failure output so greenOpenCycle can record it into
  // green-failure.json – the ASSESS turn then starts from the real failure, not a re-scan.
  return { passed: r.passed, summary: r.summary, ...(r.failureOutput ? { failureOutput: r.failureOutput } : {}), ...(r.timing ? { timing: r.timing } : {}) };
};

/**
 * Pick the GREEN/REFACTOR verifier for the current environment. Always `undefined` – greenOpenCycle
 * / refactorAc use the real `defaultGreenVerifier`, on the LIVE drive AND under a build replay.
 *
 * FAITHFUL REPLAY: replayBuildTurn now SYNCS each turn's recorded snapshot onto the tree (mirror +
 * in-scope delete), so at every turn the working tree is byte-identical to record-time. The honest
 * per-turn verify therefore reproduces the RECORDED verdict by construction: a recorded GREEN
 * failure re-fails (the router routes assess -> repair on its own; the repair snapshot lands the
 * code at the turn it was authored), a recorded GREEN pass re-passes. There is no reason to fake a
 * pass – the old `replayTrustVerifier` (which hardcoded passed:true) let the tree never disagree,
 * skipping the recorded self-heal turns and orphaning a repair-authored file. A live verdict that
 * DIVERGES from the recorded one is a genuine regression, surfaced by the replay's divergence guard.
 */
export function greenVerifierForEnv(_env: NodeJS.ProcessEnv = process.env): GreenVerifier | undefined {
  return undefined;
}

/**
 * Record the runner outcome + stamp GREEN on the story's open RED cycle (red_at
 * set, green_at not). Per the "driver runs, orchestration records" contract the
 * Driver already ran the project's test command in its loop; this records that
 * run (recordRunnerOutcome unlocks markGreen's runner contract for
 * layer-tagged cycles) and marks the cycle green. Throws when there is no open
 * RED cycle (the Driver was dispatched with nothing to green – a real defect).
 */
export async function greenOpenCycle(
  args: CycleRecordArgs & { driverChanges?: string; verify?: GreenVerifier; repair?: boolean },
): Promise<GreenResult> {
  const { consortDir, featureId, story } = args;
  const open = storyTestProgress(consortDir, featureId, story).openRed
    .sort((a, b) => (a.red_at! < b.red_at! ? 1 : -1))[0];
  if (!open) {
    throw new Error(`no open RED cycle for ${featureId}/${story}; nothing to mark GREEN`);
  }
  // This green is the Driver's bounded REPAIR re-verify (the Navigator diagnosed a
  // driver-fixable regression). Consume the one repair attempt up front so a still-
  // failing verify escalates instead of routing another repair turn.
  if (args.repair) {
    markRegressionFixAttempted(consortDir, featureId, story, open.ac_id);
  }
  const scope: CycleScope = {
    consortDir,
    feature_id: featureId,
    story_id: story,
    ac_id: open.ac_id,
    experiment_slug: open.experiment_slug,
    branch_id: open.branch_id,
  };
  // HONEST GREEN (follow-up): run the project's verify suite against
  // the running app and record the REAL outcome. The old code hardcoded
  // passed:true – which faked the runner contract and shipped a
  // false-green (a test that broke a sibling test was stamped green). A failure
  // here leaves the cycle RED and raises an escalation to the HIL; the
  // orchestration then routes to raise-to-hil rather than advancing.
  const verify = args.verify ?? defaultGreenVerifier;
  // Tiered verify: tell the verifier whether this per-cycle GREEN touched a migration, so a
  // non-migration behavior/client cycle skips the slow isolated-branch migration pass (the full pass
  // still runs at the story-close REFACTOR + feature-deploy gates, which pass no flag).
  const touchedMigrations = detectCycleTouchedMigrations(dirname(consortDir));
  // Per-cycle SCOPE (#2 impacted-test selection): run only the CURRENT AC's tests in the per-cycle
  // verify — the cycle greens one AC's test, so that AC's tests are the impacted set. Fall back to the
  // whole STORY's tests when the AC has none (a mis-tagged ac_id must never shrink the verify to
  // nothing). The full cross-story suite still runs at the unscoped REFACTOR + feature-deploy gates
  // (they pass no storyTestIds), which is where a cross-AC / cross-story break is caught before accept.
  // ONE door, default on: LAKEBASE_CONSORT_CYCLE_VERIFY_SCOPE=story opts back to whole-story scope (opt
  // 2) — the A/B lever + a safety valve if a story ever needs sibling-AC regressions caught per cycle.
  const acScope = (process.env.LAKEBASE_CONSORT_CYCLE_VERIFY_SCOPE ?? "ac").trim() !== "story";
  const acIds = acScope ? acTestIdsFor(consortDir, featureId, story, open.ac_id) : [];
  // The verify must cover EVERY test this cycle is about to stamp green. A story-loop BATCH cycle is
  // anchored on one AC but greens the whole story's RED batch (Action Tracker r2 F1/S1: cycle-001 on AC1
  // covered T1-T36); scoping the verify to the anchor AC's tests ran only AC1's, so T17 (another AC's
  // pytest-bdd scenario with no matching step) was stamped green unverified and first failed at the story
  // deploy. Union the cycle's covered ids into the scope.
  const covered = coveredTestIds(open);
  // A cycle that TOUCHED a migration changes the schema every AC of the story stands on, so it re-runs the
  // WHOLE story's tests, not only the anchor AC's: the Action Tracker F2/S1 AC1 cycle added an unplanned
  // seed migration that broke AC2's already-green migration fitness test (T38), and with a no-refactor
  // review nothing re-ran T38 before the story deploy. Caught here, the cycle's own assess routes it.
  const baseIds = touchedMigrations || acIds.length === 0 ? storyTestIdsFor(consortDir, featureId, story) : acIds;
  const scopedIds = [...new Set([...baseIds, ...covered])];
  // Per-cycle server SCOPE: a pure backend/migration story (no client/component/e2e test) runs its
  // backend pytest in-process, so the per-cycle verify skips the serving app + the client pass. The
  // unscoped REFACTOR + feature-deploy gates pass no flag => full behavior. In a SCOPED-LANE drive
  // (CONSORT_SCOPE_AC set) this is AC-level: a backend-only AC (e.g. a contract story's schema-diff AC)
  // skips the client pass + serve EVERY cycle instead of re-running the story's full client suite (~25s
  // each) for client tests it doesn't own — the hoist owns the cross-story client supersession there.
  const scopeAcForClient = (process.env.CONSORT_SCOPE_AC ?? "").trim();
  const storyHasClientTests = storyHasClientTestsFor(consortDir, featureId, story, scopeAcForClient ? open.ac_id : undefined);
  let result = await verify({
    projectDir: dirname(consortDir),
    consortDir,
    featureId,
    story,
    branchId: open.branch_id,
    cycleLayer: open.layer,
    cycleTouchedMigrations: touchedMigrations,
    ...(scopedIds.length > 0 ? { storyTestIds: scopedIds } : {}),
    storyHasClientTests,
  });
  // A deterministic test-authoring smell converts a green verify to a fail (below);
  // captured here so the green-failure enrichment records it as a surgical driver
  // fixDirective (path (b)), never a spec-defect reopen (the churn-killer).
  let testSmellRemediation: string | undefined;
  // True when a fired test-smell is an AUTHOR-LAYER (migration-reversibility) class that a
  // Driver code-repair cannot close – escalate to the author on the first failure instead
  // of looping bounded assess->repair rounds (see AUTHOR_LAYER_TEST_SMELLS).
  let authorLayerTestSmell = false;
  // A fired test-RESILIENCE smell (RESILIENCE_TEST_SMELLS): routes an AUTO Navigator RE-AUTHOR
  // turn (the Navigator who authored the flaky test edits it resilient), one-shot, before promote
  // — NOT HIL (author-layer) and NOT a Driver repair. These capture its remediation + flagged files.
  let resilienceSmellRemediation: string | undefined;
  let resilienceFlaggedTests: string[] = [];
  // DB-PROVISIONING short-circuit (issue #197): a verify that failed because the
  // E2E app served an UNMIGRATED/unreachable database is an infra fault, not a
  // regression. The harness never reuses a server anymore (CI=1 + free ports in
  // run-tests.sh), so ONE bounded fresh-boot re-verify clears a stale-reuse
  // false-RED with zero risk to user processes. The SAME signature on the retry
  // is a real provisioning fault: escalate to the HIL with the diagnosis + the
  // manual remediation, never the driver repair loop (the code is correct; the
  // served DB is not). A DIFFERENT failure on retry falls through to the normal
  // failure routing below – the provisioning fault was masking a real one. Runs
  // here so the gates + logs below always see the FINAL outcome.
  if (!result.passed && !consortEnv("REPLAY_BUILD_DIR") && isProvisioningFaultSummary(result.summary)) {
    const retry = await verify({ projectDir: dirname(consortDir), consortDir, featureId, story, branchId: open.branch_id, cycleLayer: open.layer });
    if (retry.passed) {
      result = retry;
    } else if (isProvisioningFaultSummary(retry.summary)) {
      const escalation = writeEscalation(consortDir, {
        source: "db-provisioning",
        reason:
          `The verify of ${open.test_id} (${open.ac_id}) in ${featureId}/${story} fails with a DB-provisioning fault ` +
          `(the E2E app is serving an unmigrated or unreachable database: UndefinedTable / relation does not exist / ` +
          `connection refused), and a fresh-boot re-verify failed the same way. This is an INFRASTRUCTURE fault, ` +
          `NOT an app-code regression – do NOT repair app code. Remediate the provisioning: migrate the branch the ` +
          `app serves (\`uv run alembic upgrade head\` against the served branch's DSN), kill any stale server on ` +
          `the E2E ports (\`lsof -ti tcp:8000,5173 | xargs kill\`), then re-run the verify. (verify: ${retry.summary})`,
        feature_id: featureId,
        story_id: story,
        ac_id: open.ac_id,
      });
      return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, escalated: true, escalation, summary: retry.summary };
    } else {
      // Provisioning cleared by the fresh boot; the routing below sees the failure
      // it was masking, not the 500s.
      result = retry;
    }
  }
  // Proactive migration-self-containment gate. Even when the honest verify PASSES
  // (local `alembic upgrade` runs env.py, so an app-importing migration imports
  // fine), a migration that imports app code at module scope breaks CI's
  // `alembic history` (which does not run env.py). Fail the cycle here with a
  // precise fix directive so the assess->repair loop makes the migration
  // self-contained BEFORE it reaches the PR. Skipped during a build replay (the
  // recorded corpus is trusted; re-gating it would fail on historical migrations).
  if (result.passed && !consortEnv("REPLAY_BUILD_DIR")) {
    try {
      const mig = checkMigrationAppClean({ projectDir: dirname(consortDir) });
      if (!mig.clean && mig.remediation) result = { passed: false, summary: mig.remediation };
    } catch {
      /* advisory scan: a gate error must never fail the cycle */
    }
    // Shipped-migration-immutability gate (issue #196). The honest verify PASSES on
    // doctored history (editing a merged migration greens a mis-premised test
    // locally), so a Driver that rewrites a shipped migration to satisfy a test
    // would otherwise ship schema-history corruption. Fail the cycle here with a
    // revert + flag-the-premise directive BEFORE it reaches the parent tier. Same
    // replay skip + advisory posture as the app-coupling gate above.
    if (result.passed) {
      try {
        const hist = checkShippedMigrationImmutable({ projectDir: dirname(consortDir) });
        if (!hist.clean && hist.remediation) result = { passed: false, summary: hist.remediation };
      } catch {
        /* advisory scan: a gate error must never fail the cycle */
      }
    }
    // Test-authoring-smell gate (issue #199): loose locators, vi.mock TDZ,
    // framenavigated reload detectors, DELETE teardowns, umbrella IntegrityError,
    // and schema-unsatisfiable table refs make tests flaky/unsatisfiable while the
    // APP is correct – the verify cannot be trusted to surface them (a strict-mode
    // collision is data-dependent; a TDZ suite reports "0 tests"). Fail the cycle
    // here with per-smell fixes routed to the test's AUTHOR, never a code repair.
    if (result.passed) {
      try {
        // Deferred serial-first AC: do NOT fail on dropped-column-test-reference (the cross-story
        // superseded set) — the coordinator's supersession sweep clears it once right after this AC.
        const smells = checkTestSmells({
          projectDir: dirname(consortDir),
          // backend-test-mock is checked only in THIS feature's own tests (accepted tests elsewhere are never re-failed).
          mockScopeFiles: featureTestFiles(dirname(consortDir)) ?? [],
          ...((process.env.CONSORT_DEFER_SUPERSESSION ?? "").trim()
            ? { excludeSmells: new Set<string>(["dropped-column-test-reference"]) }
            : {}),
        });
        if (!smells.clean && smells.remediation) {
          result = { passed: false, summary: smells.remediation };
          // Carry the per-occurrence fixes into the green-failure enrichment below
          // so the assess records a SURGICAL driver fixDirective (narrow the catch,
          // drop the pointless teardown), never a design-lane reopen (the churn).
          testSmellRemediation = smells.remediation;
          // ...UNLESS a fired smell is an author-layer (migration-reversibility) class a
          // surgical Driver repair cannot close – those escalate on first failure below.
          authorLayerTestSmell = smells.violations.some((v) => AUTHOR_LAYER_TEST_SMELLS.has(v.smell));
          // A RESILIENCE smell routes the AUTO Navigator reauthor turn (below), not HIL / Driver.
          const resil = resilienceViolations(smells);
          if (resil.length > 0) {
            resilienceSmellRemediation = smells.remediation;
            resilienceFlaggedTests = [...new Set(resil.map((v) => v.file))];
          }
        }
      } catch {
        /* advisory scan: a gate error must never fail the cycle */
      }
    }
  }
  // Record the honest verify RUN against the branch, not just its verdict. The migration + the
  // real-branch test suite ran here, but only cycle.green (the driver's code change) reached the log,
  // so the verify — its branch, outcome, and summary — was invisible. Emit it for BOTH pass and fail
  // (a fail continues to the escalation below, now with the verify result already on the trail).
  logCycleEvent(consortDir, {
    role: "driver",
    level: result.passed ? "info" : "warn",
    event: "cycle.verified",
    feature_id: featureId,
    cycle_id: open.cycle_id,
    slots: {
      ac: open.ac_id ?? "unknown",
      branch: open.branch_id ?? "?",
      outcome: result.passed ? "passed" : "failed",
      summary: (result.summary ?? (result.passed ? "all tests passed" : "verify failed")).slice(0, 500),
    },
  });
  // verify.timing (telemetry): the deterministic per-pass verify wall-clock — the signal
  // the tiered-verify optimization moves, isolated from the LLM turn-time it is folded
  // into at the cycle layer. reversibility_ran records whether the slow isolated-branch
  // migration pass ran this cycle or a non-migration cycle skipped it.
  if (result.timing) {
    const t = result.timing;
    logCycleEvent(consortDir, {
      role: "driver",
      level: "info",
      event: "verify.timing",
      feature_id: featureId,
      cycle_id: open.cycle_id,
      slots: {
        total_ms: t.totalMs,
        main_ms: t.mainMs,
        reversibility_ran: t.reversibilityRan,
        ...(t.migrationMs !== undefined ? { migration_ms: t.migrationMs } : {}),
        ...(t.clientMs !== undefined ? { client_ms: t.clientMs } : {}),
      },
      metadata: { story_id: story, ac_id: open.ac_id },
    });
  }
  if (open.layer && open.experiment_slug) {
    recordRunnerOutcome({ scope, cycleId: open.cycle_id, experimentSlug: open.experiment_slug, passed: result.passed });
  }
  if (!result.passed) {
    // AUTH-EXPIRED short-circuit: a verify that failed because the Databricks
    // OAuth session is dead (credential mint refused) is NOT a supersession or a
    // driver-fixable regression – assessing/repairing it just spins on a failure
    // that can never clear without a human `databricks auth login`. Detect the
    // signature in the verify summary and escalate IMMEDIATELY (source
    // "auth-expired"), before the assess route, on the first failure.
    if (isAuthExpiredSummary(result.summary)) {
      const escalation = writeEscalation(consortDir, {
        source: "auth-expired",
        reason:
          `Databricks auth session expired during verify of ${open.test_id} (${open.ac_id}) in ${featureId}/${story}. ` +
          `Re-authenticate with \`databricks auth login\` and re-run. (verify: ${result.summary})`,
        feature_id: featureId,
        story_id: story,
        ac_id: open.ac_id,
      });
      return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, escalated: true, escalation, summary: result.summary };
    }
    // DETERMINISTIC test-smell scan on a FAILING verify: the scan above runs ONLY when the verify
    // GREENED (the "a smell-laden test still passed" path), so a test that genuinely FAILS the verify
    // never had its smells consulted and fell straight through to the Navigator assess. Scan now (only
    // if not already scanned on the passed path) so an AUTHOR-LAYER smell escalates deterministically
    // here, and a Driver-fixable smell ENRICHES the assess (as testSmellRefs below) with its exact fix.
    if (testSmellRemediation === undefined) {
      try {
        const failSmells = checkTestSmells({ projectDir: dirname(consortDir), mockScopeFiles: featureTestFiles(dirname(consortDir)) ?? [] });
        if (!failSmells.clean && failSmells.remediation) {
          testSmellRemediation = failSmells.remediation;
          authorLayerTestSmell = failSmells.violations.some((v) => AUTHOR_LAYER_TEST_SMELLS.has(v.smell));
          const resil = resilienceViolations(failSmells);
          if (resil.length > 0) {
            resilienceSmellRemediation = failSmells.remediation;
            resilienceFlaggedTests = [...new Set(resil.map((v) => v.file))];
          }
        }
      } catch {
        /* advisory scan: a gate error must never fail the cycle */
      }
    }
    // AUTHOR-LAYER test-smell short-circuit: a smell a surgical Driver repair CANNOT close – a
    // migration-reversibility shape (reversible-invariant-round-trip / relative-migration-revision) or
    // a topology-dependent schema-diff assertion (unpinned-schema-diff-baseline). It needs the test
    // RE-AUTHORED, not a code repair. Routing it through assess->repair just burns bounded rounds on a
    // test the Driver cannot green, then escalates anyway (the observed churn). The scan already
    // deterministically diagnosed it with the exact per-occurrence fix, so escalate on the FIRST
    // failure with that remediation – same posture as auth-expired.
    // TEST-RESILIENCE RE-AUTHOR routing: a flaky-by-construction test (a re-read with no
    // confirmed signal, a fixed-duration wait) the Navigator authored. Route an AUTO Navigator
    // RE-AUTHOR turn (it edits the test resilient), bounded to ONE attempt. On a repeat smell
    // after the one reauthor ran (marker attempts>=1), escalate — the one-shot is spent. This
    // sits BEFORE the author-layer HIL (resilience smells are NOT author-layer) and before the
    // Driver assess/repair (the Navigator owns authoring, not the Driver).
    if (resilienceSmellRemediation && open.ac_id) {
      const prior = readReauthorMarker(consortDir, featureId, story, open.ac_id);
      if ((prior?.attempts ?? 0) >= 1) {
        const escalation = writeEscalation(consortDir, {
          source: "test-authoring-smell",
          reason:
            `A test-RESILIENCE smell for ${open.test_id} (${open.ac_id}) in ${featureId}/${story} PERSISTS after ` +
            `one Navigator re-author – raising to HIL with the remediation instead of looping.\n${resilienceSmellRemediation}`,
          feature_id: featureId,
          story_id: story,
          ac_id: open.ac_id,
        });
        return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, escalated: true, escalation, summary: result.summary };
      }
      writeReauthorMarker(consortDir, featureId, story, open.ac_id, resilienceFlaggedTests, resilienceSmellRemediation);
      return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, needsReauthor: true, summary: result.summary };
    }
    if (authorLayerTestSmell && testSmellRemediation) {
      const escalation = writeEscalation(consortDir, {
        source: "test-authoring-smell",
        reason:
          `A test-authoring smell for ${open.test_id} (${open.ac_id}) in ${featureId}/${story} is not ` +
          `Driver-fixable – the test's AUTHOR must RE-AUTHOR it, not a code repair. Escalating with the ` +
          `exact remediation instead of burning assess->repair rounds that cannot green it.\n${testSmellRemediation}`,
        feature_id: featureId,
        story_id: story,
        ac_id: open.ac_id,
      });
      return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, escalated: true, escalation, summary: result.summary };
    }
    // BATCH SPLIT-ON-FAILURE (adaptive batching / fitness-lane compression): a BATCH cycle (>=2 covered)
    // whose GREEN verify PARTIALLY passed -> BANK the passers (re-scope the cycle green) and RE-QUEUE the
    // failers to `pending` (they drop out of coverage) so nextPendingBatch / the fan-out re-forms them to
    // resolve on their own — instead of failing the whole batch into one coarse repair (the localization
    // objection that kept batchContractStories off). Only on a genuine partial pass; a full-batch failure
    // or a single-test cycle falls through to the normal green-failure / assess path below.
    const coveredBatch = coveredTestIds(open);
    if (coveredBatch.length >= 2 && result.failureOutput) {
      const testidMap = testidToTestName(readProjectTestSources(dirname(consortDir)));
      const { banked, requeue } = splitBatchByResult({ batchIds: coveredBatch, output: result.failureOutput, testidToName: testidMap });
      if (banked.length > 0 && requeue.length > 0) {
        recordBatchSplitGreen(scope, open.cycle_id, banked);
        for (const tid of banked) {
          try { markTestItemGreen(consortDir, featureId, story, tid); } catch { /* status propagation is observability, not a gate */ }
        }
        clearGreenFailure(consortDir, featureId, story, open.ac_id);
        return {
          recorded: true,
          cycleId: open.cycle_id,
          testId: banked[0],
          summary: `batch split: banked ${banked.length} passed, re-queued ${requeue.length} failed to pending (${requeue.map((u) => u.id).join(", ")})`,
        };
      }
    }
    const gf = readGreenFailure(consortDir, featureId, story, open.ac_id);
    if (!gf?.assessed) {
      // First failure: the break may be a PRIOR test the new AC legitimately
      // supersedes (only the full-suite verify reveals it). Route a Navigator
      // assess turn instead of escalating; the marker bounds it to one pass.
      //
      // ENRICH (not replace) that assess with the DETERMINISTIC contract-clean
      // gate: when a migration DROPPED a column the running code still references
      // (the contract half of expand/contract, hard rule 9), the gate parses the
      // migration's net forward drops + greps the code tree to LOCALIZE the
      // residual refs precisely. A column drop ALSO supersedes prior tests that
      // assert it, and ONLY the Navigator assess can flag those, so contract-clean
      // does NOT short-circuit the assess; it records its findings as an advisory
      // the assess directive injects, so the Navigator's fix covers the code refs
      // (no re-localizing – the live ceiling) AND flags the superseded tests in
      // the same turn.
      let contractRefs: string | undefined;
      let supersededTestRefs: string | undefined;
      try {
        const contract = checkContractClean({ projectDir: dirname(consortDir) });
        if (!contract.clean && contract.remediation) contractRefs = contract.remediation;
        // The test-side counterpart: prior tests that reference a dropped symbol are
        // supersession candidates the Navigator flags (path (a)) without searching.
        const superseded = supersededTestCandidates({ projectDir: dirname(consortDir) });
        if (superseded.advisory) supersededTestRefs = superseded.advisory;
      } catch {
        /* advisory only: a gate error must never fail the cycle */
      }
      writeGreenFailure(consortDir, featureId, story, open.ac_id, {
        assessed: false,
        summary: result.summary,
        // The verify's captured failure output (failing node-ids + top error) – the general
        // pre-localization for failures the deterministic gates cannot localize (a missing
        // client component, a broken import), so the ASSESS turn starts from the real failure.
        ...(result.failureOutput ? { failureOutput: result.failureOutput } : {}),
        ...(contractRefs ? { contractRefs } : {}),
        ...(supersededTestRefs ? { supersededTestRefs } : {}),
        ...(testSmellRemediation ? { testSmellRefs: testSmellRemediation } : {}),
      });
      return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, needsAssess: true, summary: result.summary };
    }
    // Already assessed + repaired this round, STILL failing. A single repair often
    // only PARTIALLY closes a multi-item build-quality gate (the Driver deletes an
    // orphan module + dedups one block but leaves another, so the fitness/verify
    // stays red). Self-heal across a bounded number of assess->repair rounds
    // (refactor-until-clean): while rounds remain, RE-ARM for a FRESH Navigator
    // assess that re-runs the gate on the RESIDUAL, then another Driver repair. The
    // honest verify still gates every round, so this never green-washes; it only
    // gives the Driver a few focused passes to converge before the HIL.
    if (!regressionFixExhausted(gf)) {
      // Carry the CURRENT verify's summary + output into the re-armed record. A
      // repair often changes the failure MODE (round 1 "app not reachable" ->
      // round 2 "client Vitest failed"); without this, the next assess reads the
      // frozen first-round summary and mis-routes to a phantom.
      rearmRegressionFix(consortDir, featureId, story, open.ac_id, {
        summary: result.summary,
        failureOutput: result.failureOutput,
      });
      return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, needsAssess: true, summary: result.summary };
    }
    // Rounds exhausted: escalate to the HIL, carrying the Navigator's diagnosis ONLY when
    // it was recorded against the SAME failure this verify hit. green-failure.json's `summary`
    // is the failure the recorded `diagnosis` explains; if the CURRENT verify's summary DIFFERS,
    // the failure MODE changed since that diagnosis (a repair fixed one break and exposed another
    // – or, the observed bug, the driver was sandbox-blocked and re-raised without a fresh
    // diagnosis), so the recorded root-cause no longer explains what is failing. Blending a stale
    // diagnosis with a fresh summary produces a self-contradictory escalation (e.g. an "e2e 500"
    // diagnosis glued to a "client Vitest failed" summary) that misleads the human. When the mode
    // changed, drop the stale diagnosis and say so; the current verify result stands as the truth.
    const diagnosisMatchesMode = !!gf.diagnosis && (gf.summary === undefined || gf.summary === result.summary);
    const staleDiagnosis = !!gf.diagnosis && !diagnosisMatchesMode;
    const escalation = writeEscalation(consortDir, {
      source: "driver-green",
      reason:
        `GREEN verify failed for ${open.test_id} (${open.ac_id}) in ${featureId}/${story} after ${gf.fixAttempts ?? 0} self-heal round(s)` +
        (diagnosisMatchesMode ? ` – ${gf.diagnosis}` : "") +
        (staleDiagnosis
          ? " – (the failure MODE changed since the last recorded diagnosis, which was for a different failure – re-diagnose from the CURRENT failure below; do not trust a prior root-cause)"
          : "") +
        `: ${result.summary}`,
      feature_id: featureId,
      story_id: story,
      ac_id: open.ac_id,
    });
    return { recorded: false, cycleId: open.cycle_id, testId: open.test_id, escalated: true, escalation, summary: result.summary };
  }
  // Verify passed: clear the failure marker + consume any supersession attempt.
  clearGreenFailure(consortDir, featureId, story, open.ac_id);
  if (readSupersededTests(consortDir, featureId, story, open.ac_id)) {
    markSupersessionRefactored(consortDir, featureId, story, open.ac_id);
  }
  markGreen(scope, open.cycle_id, args.driverChanges);
  // Propagate green to the artifacts the acceptance/deploy consumers read: the
  // test-list item (master + per-story) and the AC (-> passing when all its
  // tests are green). Without this the cycle is green but the Release Engineer
  // sees the test-list item still `pending` + the AC `draft` and refuses to
  // deploy (the await-acceptance stall). A P8b batch cycle covers SEVERAL test
  // ids; propagate to EACH so every batched item flips green together (a per-test
  // cycle is just the single-element case). Best-effort: never fail a green here.
  for (const tid of coveredTestIds(open)) {
    try {
      markTestItemGreen(consortDir, featureId, story, tid);
    } catch {
      /* status propagation is observability for downstream consumers, not a gate */
    }
  }
  // Commit the now-green increment on the experiment branch (working software
  // at each passing test), so accept can merge real commits up + promote's
  // prepare-pr sees a clean tree.
  const greened = coveredTestIds(open);
  const greenedLabel = greened.length > 1 ? `${greened.join(", ")} (${open.ac_id} batch)` : `${open.test_id} (${open.ac_id})`;
  await commitCycleWork(consortDir, `green: ${greenedLabel}`);
  return { recorded: true, cycleId: open.cycle_id, testId: open.test_id, summary: result.summary };
}

// ─── Per-AC REVIEW / REFACTOR (driver-navigator-tdd handoff) ───────
//
// Once an AC's tests are all GREEN, the Navigator REVIEWs the AC's diff against
// the architecture + design guide and the Driver REFACTORs on request – the
// per-slice handoff from /driver-navigator-tdd, at AC grain. The review verdict
// is the Navigator's output (review-verdict.json: { refactor, notes }); the
// orchestration records the transition (review.json: reviewed_at /
// refactor_requested / refactored_at) – same producer/consumer split as the
// RED/GREEN recording. Both roles read architecture.md + design-guide.md.

export interface AcReviewState {
  acId: string;
  /** Every test-list item for this AC has a green cycle (AC ready to REVIEW). */
  allTestsGreen: boolean;
  /** review.json has reviewed_at (the Navigator REVIEWed this AC). */
  reviewed: boolean;
  /** The REVIEW requested a refactor. */
  refactorRequested: boolean;
  /** review.json has refactored_at (the Driver completed the refactor). */
  refactored: boolean;
}

interface ReviewRecord {
  reviewed_at?: string;
  refactor_requested?: boolean;
  refactor_notes?: string;
  refactored_at?: string;
}

function readReview(consortDir: string, featureId: string, story: string, acId: string): ReviewRecord {
  const f = acReviewJson(consortDir, featureId, story, acId);
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, "utf8")) as ReviewRecord;
  } catch {
    return {};
  }
}

/** Per-AC review state, in test-list AC order (first occurrence of each ac_id). */
export function acReviewStates(consortDir: string, featureId: string, story: string): AcReviewState[] {
  let items: StoryTestItem[] = [];
  try {
    items = readStoryItems(consortDir, featureId, story);
  } catch {
    items = [];
  }
  const greenTestIds = new Set(
    storyCycles(consortDir, featureId, story).filter((c) => c.green_at).flatMap((c) => coveredTestIds(c)),
  );
  const acOrder: string[] = [];
  const acTests = new Map<string, string[]>();
  for (const it of items) {
    if (!acTests.has(it.ac_id)) {
      acTests.set(it.ac_id, []);
      acOrder.push(it.ac_id);
    }
    acTests.get(it.ac_id)!.push(it.id);
  }
  return acOrder.map((acId) => {
    const tests = acTests.get(acId)!;
    const r = readReview(consortDir, featureId, story, acId);
    return {
      acId,
      allTestsGreen: tests.length > 0 && tests.every((t) => greenTestIds.has(t)),
      reviewed: Boolean(r.reviewed_at),
      refactorRequested: Boolean(r.refactor_requested),
      refactored: Boolean(r.refactored_at),
    };
  });
}

/** First AC whose tests are all green but not yet REVIEWed (-> Navigator REVIEW). */
export function firstReviewPendingAc(consortDir: string, featureId: string, story: string): string | null {
  return acReviewStates(consortDir, featureId, story).find((a) => a.allTestsGreen && !a.reviewed)?.acId ?? null;
}

/** First AC REVIEWed with a refactor request not yet satisfied (-> Driver REFACTOR).
 *
 * Two sources of "refactor pending":
 *  1. The Navigator's REVIEW verdict explicitly requested it (refactor_requested).
 *  2. A deterministic build-refactor-routable gate (layering-clean / ux-adherence /
 *     import-time-build-coupling) raised a still-open BLOCKING smell for this story.
 *     That gate IS the refactor signal, so a reviewed-but-unrefactored AC must route
 *     to the Driver's REFACTOR even when the Navigator's verdict said refactor:false
 *     (the bug that stalled F5: the gate blocked, the verdict said "looks good", so
 *     no refactor was queued and the smell escalated straight to HIL instead of
 *     self-healing). refactorAc resolves the smell + the post-refactor verify
 *     preserves behavior; one attempt per AC, after which a residual violation
 *     re-surfaces with no refactor pending and escalates (backstop intact).
 */
export function firstRefactorPendingAc(consortDir: string, featureId: string, story: string): string | null {
  const states = acReviewStates(consortDir, featureId, story);
  const explicit = states.find((a) => a.reviewed && a.refactorRequested && !a.refactored);
  if (explicit) return explicit.acId;
  if (hasOpenBuildRefactorRoutableSmell(consortDir, story)) {
    return states.find((a) => a.reviewed && !a.refactored)?.acId ?? null;
  }
  return null;
}

/**
 * Record the Navigator's REVIEW of an AC: read its verdict (review-verdict.json,
 * the Navigator's output { refactor, notes }) and stamp review.json with
 * reviewed_at + refactor_requested. No verdict present => refactor_requested
 * false ("looks good"), so a Navigator that finds nothing to fix never stalls.
 */
/**
 * Deterministic gate-integrity backstop, run at RED cycle start. A gated `test_list` is approved
 * with captured artifact hashes (approve-gate / ADR-0004); if its `test-list.json`/`.md` has been
 * MUTATED on disk since approval, the build is about to run on a frozen-but-changed list. Verify the
 * stored hashes against the CURRENT artifacts — reusing the gate's own `resolveArtifactInputs` so the
 * artifact-name set matches by construction — and on drift flag the blocking `test-list-drift` smell
 * (idempotent via hasOpenSmell). Skips cleanly when the gate is not approved or the artifacts are not
 * yet present/conformant. Best-effort: never throws into the cycle-record path. This completes the
 * previously-inert hash capture (verifyGateIntegrity had no production caller).
 */
export function flagTestListGateDriftIfAny(consortDir: string, featureId: string, story: string): void {
  try {
    if (hasOpenSmell(consortDir, "test-list-drift", story)) return;
    const resolved = resolveArtifactInputs("test_list", featureResolved(consortDir, featureId), undefined, consortDir, featureId);
    if (!("inputs" in resolved)) return; // artifacts absent / non-conformant -> nothing to verify yet
    let detail: string | undefined;
    try {
      const res = verifyGateIntegrity({ consortDir, featureId, gate: "test_list", currentInputs: resolved.inputs });
      if (res.status === "drift") {
        detail = `the approved test_list gate's artifact(s) changed on disk since approval: ${res.drifts.map((d) => d.artifact).join(", ")} , the frozen test-list was mutated in-build. Reconcile via the design lane (consort-reopen-story), do not edit the gated list under the build.`;
      }
    } catch (e) {
      // verifyGateIntegrity throws on an artifact-NAME mismatch (an artifact added/removed since
      // approval) , also post-approval drift of the frozen list.
      detail = `the approved test_list gate's artifact SET changed since approval (${e instanceof Error ? e.message : String(e)}) , the frozen test-list was mutated in-build.`;
    }
    if (detail) writeSmellsLog(consortDir, [{ smell: "test-list-drift", cycle_ids: [], detail, story_id: story }]);
  } catch {
    /* best-effort: a gate-integrity scan error must not block recording the RED cycle */
  }
}

/**
 * Deterministic UI-track backstop, run at REVIEW (no model cooperation). Scans the
 * project's client/ for a feature page that is unreachable (not routed in App.tsx)
 * or bare (renders structure but consumes no design tokens/classes) and, if found,
 * flags the story-scoped `ux-adherence` smell (idempotently). Because `ux-adherence`
 * is build-refactor-routable, the open smell then routes the Driver's REFACTOR turn
 * in-loop (firstRefactorPendingAc / refactorStoryPending), self-healing the gap the
 * Navigator's prose review used to miss. No client/ workspace -> checkUxClean returns
 * clean, so non-UI projects are a complete no-op. Best-effort: never throws into the
 * review path (a scan error must not block recording the verdict).
 */
function flagUxAdherenceIfDirty(consortDir: string, story: string): void {
  try {
    // Read the design guide (when present) so the scan enforces its declared contract: the
    // component-class vocabulary (token-consumption) AND the brand app_icon. The SAME read the
    // DRIVER self-check uses (readDesignContract) — absent/malformed guide -> conservative defaults.
    const { designClasses, appIcon } = readDesignContract(consortDir);
    // DETERMINISTIC brand-asset install: copy the real image bytes from the staged
    // intake asset into the design-guide's `install_to` (e.g. client/public/warehouse.png)
    // so the built app actually SERVES it. A coding agent cannot `cp` a binary via text
    // writes – without this the icon is declared + referenced but never present, and the
    // app ships the placeholder. The driver only has to REFERENCE it (index.html + shell).
    // The favicon reference is DETERMINISTIC too (applyBrandIconReference): bytes AND
    // the index.html href are wired in the same step, so a shipped app never keeps the
    // scaffold placeholder while the brand asset sits installed-but-unreferenced.
    if (appIcon) {
      installBrandAsset(dirname(consortDir), consortDir, appIcon);
      applyBrandIconReference(dirname(consortDir), appIcon.install_to);
    }
    const ux = checkUxClean({ projectDir: dirname(consortDir), designClasses, appIcon });
    if (!ux.clean && !hasOpenSmell(consortDir, "ux-adherence", story)) {
      writeSmellsLog(consortDir, [{ smell: "ux-adherence", cycle_ids: [], detail: summarizeUxViolations(ux), story_id: story }]);
    }
  } catch {
    /* a UX scan failure is observability, not a gate; never break the review */
  }
}

/**
 * Deterministic layering backstop, run at REVIEW (no model cooperation) — the layering twin of
 * flagUxAdherenceIfDirty. The Navigator's review is supposed to run `consort-layering-clean`, but a
 * rubber-stamp verdict (`refactor:false` with no gate run — the live S3 review) leaves no smell, so
 * a route->model layering violation would ship unrefactored. Run the layering checks here against
 * the feature's architecture.json regardless of the verdict; a violation flags the blocking
 * `layering-violation` smell (idempotently), which firstRefactorPendingAc then routes to the Driver's
 * REFACTOR even when the verdict said refactor:false. Non-service / architecture-less features are
 * exempt (no architecture.json / service_backed:false). Best-effort: never break the review.
 */
function flagLayeringIfDirty(consortDir: string, featureId: string, story: string): void {
  try {
    const archPath = join(featureResolved(consortDir, featureId), "architecture.json");
    if (!existsSync(archPath)) return;
    // The SAME read-only scan the DRIVER self-check runs (collectLayeringViolations) — so the
    // driver clears in-turn exactly what this backstop would otherwise flag into a refactor lap.
    const violations = collectLayeringViolations(dirname(consortDir), readFileSync(archPath, "utf8"));
    if (violations.length > 0 && !hasOpenSmell(consortDir, "layering-violation", story)) {
      writeSmellsLog(consortDir, [
        {
          smell: "layering-violation",
          cycle_ids: [],
          detail: `layering-clean (deterministic review backstop) found: ${violations.join("; ").slice(0, 500)}`,
          story_id: story,
        },
      ]);
    }
  } catch {
    /* a layering scan failure is observability, not a gate; never break the review */
  }
}

/**
 * Deterministic supersession backstop, run at REVIEW (no model cooperation) — the
 * supersession twin of flagLayeringIfDirty/flagUxAdherenceIfDirty. When a migration
 * DROPPED a column that PRIOR tests still assert, the new AC supersedes those tests.
 * The green-failure path (recordGreenResult) catches this ONLY when the GREEN verify
 * actually fails on them; a LAYER-SCOPED green verify that never runs the prior
 * story's tests, paired with a rubber-stamp `refactor:false` review, lets the
 * supersession slip to the deploy gate as a red suite (the routing gap behind the
 * S2 supersession miss). Run supersededTestCandidates (deterministic: net-dropped
 * migration symbols × references in the test tree) here and, on candidates, flag the
 * build-refactor-routable `superseded-tests` smell (idempotently). refactorPending /
 * firstRefactorPendingAc then routes the Driver's REFACTOR even on refactor:false;
 * the refactor-verify failure routes the Navigator's supersession assess, which
 * decides superseded-vs-regression (never a blind auto-retire). Conservative: fires
 * ONLY on a real column drop (no drop -> candidates empty -> no-op), so an ordinary
 * review is untouched. Best-effort: never break the review.
 */
function flagSupersededTestsIfDirty(consortDir: string, story: string): void {
  try {
    if (hasOpenSmell(consortDir, "superseded-tests", story)) return;
    const superseded = supersededTestCandidates({ projectDir: dirname(consortDir) });
    if (superseded.candidates.length > 0 && superseded.advisory) {
      writeSmellsLog(consortDir, [
        {
          smell: "superseded-tests",
          cycle_ids: [],
          detail: `superseded-test candidates (deterministic review backstop): ${superseded.advisory.slice(0, 600)}`,
          story_id: story,
        },
      ]);
    }
  } catch {
    /* a supersession scan failure is observability, not a gate; never break the review */
  }
}

export function reviewAc(consortDir: string, featureId: string, story: string, acId: string): { reviewed: boolean; refactorRequested: boolean } {
  let verdict: { refactor?: boolean; notes?: string } = {};
  const vf = acReviewVerdictJson(consortDir, featureId, story, acId);
  if (existsSync(vf)) {
    try {
      verdict = JSON.parse(readFileSync(vf, "utf8")) as { refactor?: boolean; notes?: string };
    } catch {
      verdict = {};
    }
  }
  const refactorRequested = verdict.refactor === true;
  const file = acReviewJson(consortDir, featureId, story, acId);
  const prior = readReview(consortDir, featureId, story, acId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      { ...prior, reviewed_at: new Date().toISOString(), refactor_requested: refactorRequested, ...(verdict.notes ? { refactor_notes: verdict.notes } : {}) },
      null,
      2,
    ) + "\n",
  );
  // The Navigator's review verdict is a first-class cycle transition: emit it so
  // the central log shows REVIEW between GREEN and (optional) REFACTOR.
  logCycleEvent(consortDir, {
    role: "navigator",
    level: "info",
    event: "cycle.review",
    feature_id: featureId,
    slots: {
      ac: acId,
      refactor: refactorRequested,
      rationale: verdict.notes ?? (refactorRequested ? "refactor requested" : "looks good"),
      story,
    },
  });
  flagUxAdherenceIfDirty(consortDir, story);
  flagLayeringIfDirty(consortDir, featureId, story);
  flagSupersededTestsIfDirty(consortDir, story);
  return { reviewed: true, refactorRequested };
}

export interface RefactorResult {
  /** The refactor was recorded (refactored_at stamped + committed). */
  refactored: boolean;
  /** Set when the post-refactor verify FAILED: refactored_at was NOT stamped (the
   *  AC stays refactor-pending) + an escalation was raised to the HIL (the driver's
   *  next readState routes to raise-to-hil). */
  escalated?: boolean;
  escalation?: Escalation;
  /** The post-refactor verify summary (pass or the failure reason). */
  summary?: string;
  /** Set when the FIRST refactor-verify failure was routed to a bounded Navigator
   *  supersession assess (a refactor-verify-assess marker was written) instead of
   *  escalating. The drive routes the assess; a repeat failure then escalates. */
  needsAssess?: boolean;
}

/**
 * Record that the Driver completed the requested REFACTOR for an AC.
 *
 * A refactor must be BEHAVIOR-PRESERVING, so before stamping refactored_at we
 * re-run the project's verify suite against the running app (the same honest
 * check greenOpenCycle uses). A refactor commonly edits code shared by sibling
 * tests, so a regression here is real and was previously invisible: the old
 * code stamped refactored_at + committed unconditionally, so a refactor that
 * broke a sibling AC's test advanced anyway. On failure we leave the AC
 * refactor-pending and raise an escalation to the HIL (same channel as a failed
 * GREEN); the orchestration then routes to raise-to-hil rather than advancing.
 */
export async function refactorAc(
  consortDir: string,
  featureId: string,
  story: string,
  acId: string,
  opts?: { verify?: GreenVerifier },
): Promise<RefactorResult> {
  // Honest post-refactor verify against the story's experiment branch.
  const exp = storyExperiment(consortDir, featureId, story);
  const verify = opts?.verify ?? defaultGreenVerifier;
  const result = await verify({ projectDir: dirname(consortDir), consortDir, featureId, story, branchId: exp.branch });
  if (!result.passed) {
    const escalation = writeEscalation(consortDir, {
      source: "driver-refactor",
      reason: `REFACTOR verify failed for ${acId} in ${featureId}/${story}: ${result.summary}`,
      feature_id: featureId,
      story_id: story,
      ac_id: acId,
    });
    return { refactored: false, escalated: true, escalation, summary: result.summary };
  }

  const file = acReviewJson(consortDir, featureId, story, acId);
  const prior = readReview(consortDir, featureId, story, acId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...prior, refactored_at: new Date().toISOString() }, null, 2) + "\n");
  // Build-level self-heal: a refactor-routable build smell (layering-violation,
  // ux-adherence, import-time-build-coupling) that the Navigator flagged + this
  // refactor just addressed is resolved, so it no longer derives a (now
  // refactor-less) terminal escalation on the next readState. The post-refactor
  // verify above preserved behavior; the deploy/promote gate is the final teeth
  // if a residual violation remains.
  for (const d of readSmellsLog(consortDir).detected) {
    if (!d.resolution && isBuildRefactorRoutableSmell(d.smell) && (d.story_id === undefined || d.story_id === story)) {
      markSmellResolved(consortDir, d.smell, { story_id: d.story_id, kind: "accepted", note: `refactored: ${acId}` });
    }
  }
  // The Driver's refactor is a cycle transition: emit it so the central log
  // closes the per-AC RED -> GREEN -> REVIEW -> REFACTOR sequence. The notes the
  // Navigator requested are the closest signal to what changed.
  const change = typeof prior.refactor_notes === "string" && prior.refactor_notes.length > 0
    ? `addressed: ${prior.refactor_notes}`
    : "structure improved";
  logCycleEvent(consortDir, {
    role: "driver",
    level: "info",
    event: "cycle.refactored",
    feature_id: featureId,
    slots: { ac: acId, change, story },
  });
  // Commit the behavior-preserving refactor as its own commit (the second half
  // of the "commit when green, then commit the refactor" rhythm).
  await commitCycleWork(consortDir, `refactor: ${acId} (${change})`);
  return { refactored: true, summary: result.summary };
}

// ── Story-level review/refactor ("story" loop granularity, the default) ───────
// When the build runs story-scoped turns the Navigator REVIEWs the WHOLE story
// in one turn and the Driver REFACTORs it in one turn, instead of cycling per
// AC. The transition is recorded ONCE at the story's cycles root
// (storyReviewJson), the story-scoped analogue of the per-AC review.json above,
// with the identical producer/consumer split: the Navigator writes
// review-verdict.json ({ refactor, notes }); reviewStory stamps reviewed_at +
// refactor_requested; refactorStory stamps refactored_at after an honest
// behavior-preserving verify. The per-AC functions remain for the opt-in "ac" /
// "hybrid-a" granularities.

export interface StoryReviewState {
  /** Every test-list item in the story has a green cycle (story ready to REVIEW). */
  allTestsGreen: boolean;
  /** review.json has reviewed_at (the Navigator REVIEWed the story). */
  reviewed: boolean;
  /** The REVIEW requested a refactor. */
  refactorRequested: boolean;
  /** review.json has refactored_at (the Driver completed the refactor). */
  refactored: boolean;
}

function readStoryReview(consortDir: string, featureId: string, story: string): ReviewRecord {
  const f = storyReviewJson(consortDir, featureId, story);
  if (!existsSync(f)) return {};
  try {
    return JSON.parse(readFileSync(f, "utf8")) as ReviewRecord;
  } catch {
    return {};
  }
}

/** Whether every test-list item in the story is green (story ready to REVIEW).
 *  Mirrors the probe's codeWritten: test-list-driven when a list exists, else a
 *  legacy fallback over the raw RED/GREEN cycles. */
function storyAllTestsGreen(consortDir: string, featureId: string, story: string): boolean {
  const p = storyTestProgress(consortDir, featureId, story);
  if (p.total === 0) {
    const reds = storyCycles(consortDir, featureId, story).filter((c) => Boolean(c.red_at));
    return reds.length > 0 && reds.every((c) => Boolean(c.green_at));
  }
  return p.allGreen;
}

export function storyReviewState(consortDir: string, featureId: string, story: string): StoryReviewState {
  const r = readStoryReview(consortDir, featureId, story);
  return {
    allTestsGreen: storyAllTestsGreen(consortDir, featureId, story),
    reviewed: Boolean(r.reviewed_at),
    refactorRequested: Boolean(r.refactor_requested),
    refactored: Boolean(r.refactored_at),
  };
}

/** The story's REVIEW is pending: all its tests are green but the Navigator has
 *  not yet REVIEWed the story (-> Navigator story-level REVIEW turn). */
export function reviewPending(consortDir: string, featureId: string, story: string): boolean {
  const s = storyReviewState(consortDir, featureId, story);
  return s.allTestsGreen && !s.reviewed;
}

/** The story has a REFACTOR pending (-> Driver story-level REFACTOR turn), from
 *  either source (mirrors firstRefactorPendingAc): the Navigator's REVIEW verdict
 *  requested it, OR a still-open build-refactor-routable smell for the story (the
 *  gate IS the refactor signal, so a reviewed-but-unrefactored story routes to
 *  REFACTOR even when the verdict said refactor:false). One attempt; a residual
 *  violation after refactorStory re-surfaces with no refactor pending + escalates. */
export function refactorPending(consortDir: string, featureId: string, story: string): boolean {
  const s = storyReviewState(consortDir, featureId, story);
  if (!s.reviewed || s.refactored) return false;
  if (s.refactorRequested) return true;
  return hasOpenBuildRefactorRoutableSmell(consortDir, story);
}

/** Record the Navigator's REVIEW of the WHOLE story: read its verdict
 *  (review-verdict.json at the story root) and stamp the story review.json with
 *  reviewed_at + refactor_requested. No verdict present => refactor_requested
 *  false ("looks good"), so a Navigator that finds nothing to fix never stalls.
 *  Story-scoped sibling of reviewAc. */
export function reviewStory(
  consortDir: string,
  featureId: string,
  story: string,
): { reviewed: boolean; refactorRequested: boolean } {
  let verdict: { refactor?: boolean; notes?: string } = {};
  const vf = storyReviewVerdictJson(consortDir, featureId, story);
  if (existsSync(vf)) {
    try {
      verdict = JSON.parse(readFileSync(vf, "utf8")) as { refactor?: boolean; notes?: string };
    } catch {
      verdict = {};
    }
  }
  const refactorRequested = verdict.refactor === true;
  const file = storyReviewJson(consortDir, featureId, story);
  const prior = readStoryReview(consortDir, featureId, story);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      { ...prior, reviewed_at: new Date().toISOString(), refactor_requested: refactorRequested, ...(verdict.notes ? { refactor_notes: verdict.notes } : {}) },
      null,
      2,
    ) + "\n",
  );
  logCycleEvent(consortDir, {
    role: "navigator",
    level: "info",
    event: "cycle.review",
    feature_id: featureId,
    slots: {
      ac: story,
      refactor: refactorRequested,
      rationale: verdict.notes ?? (refactorRequested ? "refactor requested" : "looks good"),
      story,
    },
  });
  flagUxAdherenceIfDirty(consortDir, story);
  flagLayeringIfDirty(consortDir, featureId, story);
  flagSupersededTestsIfDirty(consortDir, story);
  return { reviewed: true, refactorRequested };
}

/** Record that the Driver completed the requested REFACTOR for the WHOLE story.
 *  Story-scoped sibling of refactorAc: the same honest behavior-preserving verify
 *  (re-run the project's suite against the story's experiment branch) gates
 *  stamping refactored_at; on failure the story stays refactor-pending and an
 *  escalation is raised to the HIL. */
export async function refactorStory(
  consortDir: string,
  featureId: string,
  story: string,
  opts?: { verify?: GreenVerifier },
): Promise<RefactorResult> {
  const exp = storyExperiment(consortDir, featureId, story);
  const verify = opts?.verify ?? defaultGreenVerifier;
  const result = await verify({ projectDir: dirname(consortDir), consortDir, featureId, story, branchId: exp.branch });
  if (!result.passed) {
    // AUTH-EXPIRED short-circuit (mirrors greenOpenCycle): a refactor-verify that failed because the
    // Databricks OAuth session is dead / the credential was unauthorized is NOT a supersession or a
    // driver-fixable regression. Routing the Navigator supersession ASSESS burns a turn and then, with
    // nothing superseded, mislabels it a "genuine regression" HIL (the live F4/S1 case: the client
    // Vitest backend boot hit "OAuth: User is not authorized"). Detect the signature in the summary and
    // escalate IMMEDIATELY (source "auth-expired") with the re-authenticate-then-resume remediation,
    // BEFORE the assess route — consistent with the green path, so the two never disagree.
    if (isAuthExpiredSummary(result.summary)) {
      const escalation = writeEscalation(consortDir, {
        source: "auth-expired",
        reason:
          `Databricks auth session expired/unauthorized during the REFACTOR verify of ${featureId}/${story}. ` +
          `This is NOT a regression — re-authenticate with \`databricks auth login\` and re-run to resume ` +
          `(no reset; merged work intact). (verify: ${result.summary})`,
        feature_id: featureId,
        story_id: story,
      });
      return { refactored: false, escalated: true, escalation, summary: result.summary };
    }
    // A refactor-verify break may be a PRIOR test the current story legitimately
    // supersedes (e.g. this story retired a field and an earlier story's test
    // still asserts it), which only the full-suite verify reveals. Route a bounded
    // Navigator supersession ASSESS instead of the terminal HIL, mirroring the
    // GREEN / deploy-verify assess. The one-shot marker bounds it; the honest
    // re-verify still gates, so this never green-washes. On the FIRST failure,
    // record the marker (with the deterministic superseded advisory) + set
    // needsAssess; a repeat failure after the assess falls through to escalate.
    const rf = readRefactorVerifyAssessMarker(consortDir, featureId, story);
    if (!rf?.assessed) {
      let supersededAdvisory: string | undefined;
      try {
        const superseded = supersededTestCandidates({ projectDir: dirname(consortDir) });
        if (superseded.advisory) supersededAdvisory = superseded.advisory;
      } catch {
        /* advisory only: a gate error must never change the halt */
      }
      writeRefactorVerifyAssessMarker(consortDir, featureId, story, {
        summary: result.summary,
        ...(supersededAdvisory ? { supersededAdvisory } : {}),
      });
      return { refactored: false, needsAssess: true, summary: result.summary };
    }
    const escalation = writeEscalation(consortDir, {
      source: "driver-refactor",
      reason: `REFACTOR verify failed for story ${featureId}/${story}: ${result.summary}`,
      feature_id: featureId,
      story_id: story,
    });
    return { refactored: false, escalated: true, escalation, summary: result.summary };
  }

  // The refactor verify PASSED. Clear any refactor-verify-assess marker (a prior
  // supersession round self-healed: the flagged tests were refactored + the suite
  // is green again), so a later story does not see a stale marker.
  clearRefactorVerifyAssessMarker(consortDir, featureId, story);
  const file = storyReviewJson(consortDir, featureId, story);
  const prior = readStoryReview(consortDir, featureId, story);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...prior, refactored_at: new Date().toISOString() }, null, 2) + "\n");
  for (const d of readSmellsLog(consortDir).detected) {
    if (!d.resolution && isBuildRefactorRoutableSmell(d.smell) && (d.story_id === undefined || d.story_id === story)) {
      // Re-verify BEFORE resolving: a refactor that did not address a smell must
      // NOT resolve it (the stockflow S1 case: the ux-adherence icon smell was
      // marked "accepted" after a refactor that never touched the icon – the
      // placeholder still shipped). ux-adherence is deterministically re-checkable
      // here; a still-dirty result leaves the smell OPEN (and the acceptance gate
      // blocks on it). Other routable smells keep resolve-on-green (the passing
      // suite IS their verification).
      if (d.smell === "ux-adherence") {
        const ux = checkUxClean({ projectDir: dirname(consortDir), appIcon: readAppIconFromGuide(consortDir) });
        if (!ux.clean) continue;
      }
      markSmellResolved(consortDir, d.smell, { story_id: d.story_id, kind: "accepted", note: `refactored story: ${story}` });
    }
  }
  const change = typeof prior.refactor_notes === "string" && prior.refactor_notes.length > 0
    ? `addressed: ${prior.refactor_notes}`
    : "structure improved";
  logCycleEvent(consortDir, {
    role: "driver",
    level: "info",
    event: "cycle.refactored",
    feature_id: featureId,
    slots: { ac: story, change, story },
  });
  await commitCycleWork(consortDir, `refactor: story ${story} (${change})`);
  return { refactored: true, summary: result.summary };
}
