// Deploy-verify self-heal (FEIP-7916). A feature-verify failure whose failing
// tests PASS when re-run in ISOLATION is shared-state contamination (a test that
// does not own its DB state, e.g. an absolute whole-table aggregate assertion),
// not broken software. Rather than the terminal deploy-verify HIL, the deploy
// classifies the failure and, when it is contamination, records a one-shot
// marker the orchestrator routes to a Navigator ASSESS -> Driver scope turn
// (reusing the build-lane green-failure assess machinery), then re-verifies.
//
// This module is the PURE core (no substrate, no process spawn): parse the
// failing node-ids, classify via an INJECTED isolation re-run, and persist +
// bound the marker. The deploy path wires the real isolation re-run
// (withEphemeralVerifyBranch); the orchestrator probe reads the marker.

import * as fs from "node:fs";
import * as path from "node:path";
import { findFeatureDir } from "../../consort/config/consort-paths.js";
import { collectDroppedColumns, liveReferenceLines, checkTestSmells, AUTHOR_LAYER_TEST_SMELLS } from "../architecture/test-smell-clean.js";

/**
 * Parse pytest "FAILED <nodeid>" / "ERROR <nodeid>" lines from the combined
 * verify output. The node-id is the `path::test` form pytest prints in its
 * short summary, which can be fed straight back to `pytest <nodeid> ...` for
 * the isolation re-run. Deduped + order-preserving.
 */
export function parseFailedNodeIds(output: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const line of output.split("\n")) {
    const m = line.match(/^(?:FAILED|ERROR)\s+(\S+::[^\s]+)/);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      ids.push(m[1]);
    }
  }
  return ids;
}

/**
 * A RUNNER-AGNOSTIC digest of the failing lines in a verify run's captured output. `parseFailedNodeIds`
 * only recognizes pytest ids (`FAILED <path>::<test>`), so a CLIENT (vitest) or Playwright failure yields
 * nothing — and the terminal deploy-verify escalation then carried a blind output TAIL that a later
 * passing file's output had already scrolled the failure out of, losing the failing test's identity (the
 * reason a client deploy-verify HIL was undiagnosable). This scans the WHOLE output for the failure
 * markers each runner emits — pytest `FAILED/ERROR <id>`, vitest file-level `FAIL <file>` / failed-file
 * pointer `❯ <file>` / per-test `× name`, a `Failed Tests` banner, and assertion detail
 * (`AssertionError`, `Expected…Received`, `Unable to find`, Playwright `Timed out … waiting`) — strips
 * ANSI, dedups, and caps. Pure. Empty only when the output truly carries no recognizable failure line.
 */
export function verifyFailureDigest(output: string, cap = 60): string[] {
  const markers: RegExp[] = [
    /^(?:FAILED|ERROR)\s+\S+::/, // pytest node id
    /^\s*FAIL\s+\S+\.(?:tsx?|jsx?|spec\.[a-z]+)/i, // vitest/playwright file-level fail
    /^\s*❯\s+\S+\.(?:tsx?|jsx?)/, // vitest failed-file pointer
    /^\s*(?:×|✗|✘)\s+\S/, // per-test fail glyph
    /Failed Tests/, // vitest failed-tests banner
    /\bAssertionError\b|\bExpected\b.*\bReceived\b|Unable to find|Timed out .*waiting/, // assertion detail
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of output.split("\n")) {
    // eslint-disable-next-line no-control-regex
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC (\u001b) is required to strip ANSI colour codes
    const line = raw.replace(/\u001b\[[0-9;]*m/g, "").trim(); // strip ANSI colour codes
    if (!line) continue;
    if (markers.some((re) => re.test(line)) && !seen.has(line)) {
      seen.add(line);
      out.push(line);
      if (out.length >= cap) break;
    }
  }
  return out;
}

/**
 * Classify which of the deploy-verify FAILING node-ids are SUPERSEDED: their test
 * file references a column a CONTRACT migration in this feature DROPPED. At the
 * deploy-verify stage the test factually failed at HEAD, so a dropped-column
 * reference IS the cause — unlike the authoring-time `dropped-column-test-reference`
 * smell (which must stay conservative and skip downgrade/round-trip files to avoid
 * false positives), here the failure already happened, so a reference to a
 * now-dropped column is proof the test is stale and needs refactoring, NOT a
 * terminal regression HIL. Returns the superseded node-ids (subset of the input).
 * Pure: file reads keyed by the test file, deduped so each file is read once.
 */
export function classifyDeployVerifySupersession(
  failingNodeIds: string[],
  projectDir: string,
  migrationDirs: string[],
): string[] {
  const dropped = collectDroppedColumns(projectDir, migrationDirs);
  if (dropped.size === 0) return [];
  const out: string[] = [];
  const fileSuperseded = new Map<string, boolean>();
  for (const nodeId of failingNodeIds) {
    const file = nodeId.split("::")[0];
    if (!file) continue;
    let superseded = fileSuperseded.get(file);
    if (superseded === undefined) {
      superseded = false;
      try {
        const body = fs.readFileSync(path.join(projectDir, file), "utf8");
        for (const col of dropped) {
          if (liveReferenceLines(body, col).length > 0) {
            superseded = true;
            break;
          }
        }
      } catch {
        /* file gone / unreadable — not classifiable as superseded */
      }
      fileSuperseded.set(file, superseded);
    }
    if (superseded) out.push(nodeId);
  }
  return out;
}

/**
 * Columns a migration TIGHTENED: made NOT NULL (`op.alter_column(t, col, …, nullable=False)`, or
 * `op.add_column(t, sa.Column(col, …, nullable=False))` with no `server_default`) or put under a new
 * FK (`op.create_foreign_key(name, t, ref, [col], …)`). A test written before the tightening may write
 * rows without that column, so once the migration lands those writes fail at HEAD – supersession by
 * TIGHTENING, the mirror of a contract DROP. Pure: reads the migration sources in `migrationDirs`.
 */
export function collectTightenedColumns(projectDir: string, migrationDirs: string[]): Set<string> {
  const out = new Set<string>();
  for (const dir of migrationDirs) {
    const abs = path.join(projectDir, dir);
    let files: string[] = [];
    try {
      files = fs.readdirSync(abs).filter((f) => f.endsWith(".py"));
    } catch {
      continue;
    }
    for (const f of files) {
      let src = "";
      try {
        src = fs.readFileSync(path.join(abs, f), "utf8");
      } catch {
        continue;
      }
      const upgrade = src.split(/\ndef\s+downgrade\s*\(/)[0]; // only the forward direction tightens
      for (const m of upgrade.matchAll(/alter_column\(\s*["']\w+["']\s*,\s*["'](\w+)["'][^)]*?nullable\s*=\s*False/g)) out.add(m[1]);
      for (const m of upgrade.matchAll(/add_column\(\s*["']\w+["']\s*,\s*sa\.Column\(\s*["'](\w+)["']([^\n]*)/g)) {
        if (/nullable\s*=\s*False/.test(m[2]) && !/server_default/.test(m[2])) out.add(m[1]);
      }
      for (const m of upgrade.matchAll(/create_foreign_key\([^)]*?\[\s*["'](\w+)["']\s*\]/g)) out.add(m[1]);
    }
  }
  return out;
}

/**
 * The tightened columns the deploy-verify FAILURE itself names in a constraint violation
 * (`null value in column "<col>"`, or an FK violation's `Key (<col>)=`). Ties the supersession
 * signal to the OBSERVED error so a column tightened long ago cannot route an unrelated
 * failure; the Navigator still adjudicates each test. Pure.
 */
export function tightenedColumnsInFailure(output: string, tightened: Set<string>): string[] {
  if (tightened.size === 0) return [];
  const named = new Set<string>();
  for (const m of output.matchAll(/null value in column "(\w+)"/g)) named.add(m[1]);
  for (const m of output.matchAll(/violates foreign key constraint[^\n]*\n?[^\n]*?Key \((\w+)\)=/g)) named.add(m[1]);
  return [...named].filter((c) => tightened.has(c)).sort();
}

/**
 * Classify which of the deploy-verify FAILING node-ids are a DRIVER-FIXABLE TEST-AUTHORING
 * SMELL: their test file carries a deterministic `checkTestSmells` finding that is NOT an
 * AUTHOR_LAYER (re-author-only) class — e.g. an over-broad migration-creator finder asserting
 * `len == 1` (`migration-creator-uniqueness`), a whole-table aggregate, a loose locator. These
 * fail the full-feature deploy-verify DETERMINISTICALLY (they do NOT pass in isolation, and need
 * no dropped column), so neither the contamination nor the supersession classifier catches them —
 * yet the APP is correct and the fix is a known localized test edit the Driver can apply. Returns
 * one entry per failing node-id whose file carries such a smell, carrying the smell + its fix (the
 * ground the Navigator's assess turn confirms against and the Driver applies). AUTHOR_LAYER smells
 * (reversible-invariant-round-trip, relative-migration-revision, unpinned-schema-diff-baseline) are
 * EXCLUDED: they need re-authoring, not a surgical repair, so they stay on the terminal-HIL path.
 * Pure: delegates to the single-source `checkTestSmells` (no re-implemented detection here).
 */
export function classifyDeployVerifyTestSmell(
  failingNodeIds: string[],
  projectDir: string,
  migrationDirs: string[],
): { node_id: string; smell: string; fix: string }[] {
  if (failingNodeIds.length === 0) return [];
  let violations: ReturnType<typeof checkTestSmells>["violations"];
  try {
    // backend-test-mock is checked in the FAILING tests' files only: an accepted mock is fixed forward when it breaks.
    const mockScopeFiles = [...new Set(failingNodeIds.map((n) => n.split("::")[0]).filter(Boolean))];
    violations = checkTestSmells({ projectDir, migrationDirs, mockScopeFiles }).violations;
  } catch {
    return []; // a guard error is advisory, never a false self-heal (nor a false escalate)
  }
  // Map each flagged FILE to its first Driver-fixable (non-author-layer) smell + fix.
  const fixableByFile = new Map<string, { smell: string; fix: string }>();
  for (const v of violations) {
    if (AUTHOR_LAYER_TEST_SMELLS.has(v.smell)) continue;
    if (!fixableByFile.has(v.file)) fixableByFile.set(v.file, { smell: v.smell, fix: v.detail });
  }
  const out: { node_id: string; smell: string; fix: string }[] = [];
  for (const nodeId of failingNodeIds) {
    const file = nodeId.split("::")[0];
    const hit = file ? fixableByFile.get(file) : undefined;
    if (hit) out.push({ node_id: nodeId, smell: hit.smell, fix: hit.fix });
  }
  return out;
}

export interface DeployVerifyAssessMarker {
  version: 1;
  /** The story this contamination marker belongs to, or absent for a
   *  FEATURE-ship deploy (no story – the merged-increment verify). The marker
   *  then lives at features/<F>/deploy-verify-assess.json instead of the story dir. */
  story_id?: string;
  /** What kind of self-healable deploy-verify failure this is. Absent =
   *  `"contamination"` (shared-state: the failing tests PASS in isolation; scope
   *  them to own their DB state). `"supersession"` = the failing tests reference a
   *  column this feature's CONTRACT migration DROPPED, so they fail at HEAD (they
   *  do NOT pass in isolation) and are stale – refactor the stale reference.
   *  `"test-smell"` = the failing tests' FILE carries a deterministic, DRIVER-FIXABLE
   *  authoring smell (a non-AUTHOR_LAYER `checkTestSmells` finding, e.g. an over-broad
   *  migration-creator finder asserting `len == 1`) — they fail deterministically (NOT
   *  contamination, NOT a dropped column), but the APP is correct and the fix is a known
   *  localized test edit. All three route the same assess -> scope -> refactor machinery;
   *  only the directive framing + the Driver's edit differ. Absent preserves the
   *  pre-supersession byte-identical contamination behavior. `dependence` (the inverse of
   *  contamination): a FEATURE-SCOPED story-deploy verify failed but the SAME verify unscoped (every
   *  feature's tests) PASSED, so a test in scope relies on rows another test created instead of
   *  seeding its own. Same test-owns-state fix, opposite direction. */
  kind?: "contamination" | "supersession" | "test-smell" | "dependence" | "integration" | "test-design";
  /** For a `supersession` marker: the contract-dropped columns the failing tests
   *  reference (the ground the Navigator's assess turn confirms against). */
  dropped_columns?: string[];
  /** For a `supersession` marker: the TIGHTENED columns (a migration made them NOT NULL or
   *  added an FK on them) that the failing tests' writes violate – an earlier test's fixture
   *  inserts a row without the now-required value. The fix is to SUPPLY that value. */
  tightened_columns?: string[];
  /** For a `supersession` marker: the BEHAVIOR the deploying story's acceptance criteria define (id +
   *  then-clause). A story-level deploy-verify runs the whole feature's suite after the story's OWN tests
   *  already passed, so a failing test there belongs to ANOTHER story; when this story's AC redefines what
   *  that older test pinned (a message, a status, a shape), the older assertion is superseded. The
   *  Navigator adjudicates against THESE clauses; with no AC defining the new behavior it is a regression. */
  behavior_acs?: { id: string; then: string }[];
  /** For a `test-smell` marker: per failing test file, the deterministic smell the
   *  `checkTestSmells` guard found + its fix (the ground the Navigator's assess turn
   *  confirms against, and the Driver applies). */
  smell_fixes?: { node_id: string; smell: string; fix: string }[];
  /** The pytest node-ids that failed in the full suite – for a contamination
   *  marker the ones the classifier found PASS in isolation; for a supersession
   *  marker the ones referencing a dropped column. The tests to scope/refactor. */
  failing_node_ids: string[];
  /** The OBSERVED failure output (bounded tail of the deploy-verify run) that
   *  produced `failing_node_ids`. Carried so the Navigator's ASSESS turn
   *  adjudicates superseded-vs-genuine from the ACTUAL runtime error (`column X
   *  does not exist` ⇒ superseded; an assertion mismatch ⇒ a real regression),
   *  not a static re-read of the tests. Absent on an older/empty-output marker. */
  failure_output?: string;
  /** True once the Navigator has assessed this failure (flagged the tests to
   *  scope or declared a genuine regression). Set by the assess-finalize step. */
  assessed: boolean;
  /** Assess+scope attempts spent. One-shot: at 1, the marker stops being
   *  assess-eligible and a repeat deploy-verify failure takes the terminal HIL. */
  attempts: number;
  /** The node-ids the Navigator's ASSESS turn confirmed as contamination-fragile
   *  and chose to scope (its scope set). Set by the assess-finalize step from the
   *  Navigator's scope directives. Present + non-empty routes the Driver SCOPE turn;
   *  empty (the Navigator vetoed / found it genuine) routes the terminal HIL. */
  flagged_tests?: string[];
  /** True once the Driver's SCOPE turn refactored the flagged tests to own their
   *  DB state. Set by the refactor-finalize step. Gates the one re-deploy. */
  refactored?: boolean;
}

/** The Navigator's ASSESS-DEPLOY output: per contamination-fragile test, HOW to
 *  scope it to own its DB state (seed + assert its own rows, or assert a delta,
 *  never an absolute whole-table total). Read by the refactor-finalize step to
 *  decide the scope set, and injected into the Driver's SCOPE turn as guidance. */
export interface DeployVerifyScope {
  version: 1;
  /** Absent for a feature-ship scope file (no story). */
  story_id?: string;
  directives: { node_id: string; directive: string }[];
}

/** The scope/marker files live at STORY scope (next to the story's
 *  deploy-evidence.json) when a storyId is given, else at FEATURE scope
 *  (features/<F>/) for the feature-ship deploy's own self-heal. */
function scopePath(consortDir: string, featureId: string, storyId?: string): string | undefined {
  const fdir = findFeatureDir(consortDir, featureId);
  if (!fdir) return undefined;
  return storyId
    ? path.join(fdir, "stories", storyId, "deploy-verify-scope.json")
    : path.join(fdir, "deploy-verify-scope.json");
}

/** Read the Navigator's scope directives (undefined when it wrote none – its veto). */
export function readDeployVerifyScope(
  consortDir: string,
  featureId: string,
  storyId?: string,
): DeployVerifyScope | undefined {
  const file = scopePath(consortDir, featureId, storyId);
  if (!file || !fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as DeployVerifyScope;
  } catch {
    return undefined;
  }
}

/** The marker lives at story scope (next to the story's deploy-evidence.json)
 *  when a storyId is given, else at feature scope for the feature-ship deploy. */
function markerPath(consortDir: string, featureId: string, storyId?: string): string | undefined {
  const fdir = findFeatureDir(consortDir, featureId);
  if (!fdir) return undefined;
  return storyId
    ? path.join(fdir, "stories", storyId, "deploy-verify-assess.json")
    : path.join(fdir, "deploy-verify-assess.json");
}

export function readDeployVerifyAssessMarker(
  consortDir: string,
  featureId: string,
  storyId?: string,
): DeployVerifyAssessMarker | undefined {
  const file = markerPath(consortDir, featureId, storyId);
  if (!file || !fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as DeployVerifyAssessMarker;
  } catch {
    return undefined;
  }
}

/** Record a fresh contamination marker (assessed:false, attempts:0). Idempotent
 *  on re-detection of the same failure: it refreshes the failing node-ids but
 *  preserves the spent `attempts` so the one-shot bound is not reset by a repeat
 *  deploy of the same story/feature. `storyId` absent = the feature-ship marker. */
export function writeDeployVerifyAssessMarker(
  consortDir: string,
  featureId: string,
  storyId: string | undefined,
  failingNodeIds: string[],
  opts?: {
    kind?: "contamination" | "supersession" | "test-smell" | "dependence" | "integration" | "test-design";
    droppedColumns?: string[];
    tightenedColumns?: string[];
    behaviorAcs?: { id: string; then: string }[];
    smellFixes?: { node_id: string; smell: string; fix: string }[];
    failureOutput?: string;
  },
): string | undefined {
  const file = markerPath(consortDir, featureId, storyId);
  if (!file) return undefined;
  const prior = readDeployVerifyAssessMarker(consortDir, featureId, storyId);
  const supersession = opts?.kind === "supersession";
  const testSmell = opts?.kind === "test-smell";
  // Carry a BOUNDED tail of the observed failure so the marker (and the assess
  // directive built from it) stays readable; the tail holds the pytest short
  // summary + the last FAILURES blocks, which is what names the real cause.
  const failureTail = opts?.failureOutput ? opts.failureOutput.slice(-6000) : undefined;
  const marker: DeployVerifyAssessMarker = {
    version: 1,
    ...(storyId ? { story_id: storyId } : {}),
    ...(supersession ? { kind: "supersession" as const } : {}),
    ...(testSmell ? { kind: "test-smell" as const } : {}),
    ...(opts?.kind === "dependence" ? { kind: "dependence" as const } : {}),
    ...(opts?.kind === "integration" ? { kind: "integration" as const } : {}),
    ...(opts?.kind === "test-design" ? { kind: "test-design" as const } : {}),
    ...(supersession && opts?.droppedColumns?.length ? { dropped_columns: opts.droppedColumns } : {}),
    ...(supersession && opts?.tightenedColumns?.length ? { tightened_columns: opts.tightenedColumns } : {}),
    ...(supersession && opts?.behaviorAcs?.length ? { behavior_acs: opts.behaviorAcs } : {}),
    ...(testSmell && opts?.smellFixes?.length ? { smell_fixes: opts.smellFixes } : {}),
    failing_node_ids: failingNodeIds,
    ...(failureTail ? { failure_output: failureTail } : {}),
    assessed: false,
    attempts: prior?.attempts ?? 0,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(marker, null, 2) + "\n", "utf8");
  return file;
}

/** Mark the failure assessed (the Navigator turn ran) and count the attempt, so
 *  the next probe finds it no longer assess-eligible until the re-verify clears
 *  or re-detects it. `flaggedTests` (the Navigator's scope set) is recorded when
 *  given: non-empty routes the Driver SCOPE turn; omitted/empty leaves the marker
 *  with nothing to scope (the Navigator vetoed), so the finalize escalates. */
export function markDeployVerifyAssessed(
  consortDir: string,
  featureId: string,
  storyId: string | undefined,
  flaggedTests?: string[],
): void {
  const file = markerPath(consortDir, featureId, storyId);
  const m = readDeployVerifyAssessMarker(consortDir, featureId, storyId);
  if (!file || !m) return;
  m.assessed = true;
  m.attempts += 1;
  if (flaggedTests && flaggedTests.length > 0) m.flagged_tests = flaggedTests;
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + "\n", "utf8");
}

/** Mark the Driver's SCOPE turn done (the flagged tests were refactored to own
 *  their state). Gates the one re-deploy: a refactored marker is no longer
 *  refactor-pending, so the transition falls through to re-deploy + re-verify. */
export function markDeployVerifyRefactored(
  consortDir: string,
  featureId: string,
  storyId?: string,
): void {
  const file = markerPath(consortDir, featureId, storyId);
  const m = readDeployVerifyAssessMarker(consortDir, featureId, storyId);
  if (!file || !m) return;
  m.refactored = true;
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + "\n", "utf8");
}

/** The assessed failure has a non-empty scope set the Driver has not yet
 *  refactored: routes the one Driver SCOPE turn (buildMode refactor-deploy). */
export function deployVerifyRefactorPending(
  consortDir: string,
  featureId: string,
  storyId?: string,
): boolean {
  const m = readDeployVerifyAssessMarker(consortDir, featureId, storyId);
  return !!m && m.assessed === true && (m.flagged_tests?.length ?? 0) > 0 && m.refactored !== true;
}

/** Clear the marker (the re-verify passed – the scope worked). */
export function clearDeployVerifyAssessMarker(
  consortDir: string,
  featureId: string,
  storyId?: string,
): void {
  const file = markerPath(consortDir, featureId, storyId);
  if (file && fs.existsSync(file)) fs.rmSync(file);
}

/** One-shot bound: a contamination marker is assess-eligible while it exists,
 *  is not yet assessed, and is under the single-attempt cap. */
export function deployVerifyNeedsAssess(
  consortDir: string,
  featureId: string,
  storyId?: string,
): boolean {
  const m = readDeployVerifyAssessMarker(consortDir, featureId, storyId);
  return !!m && !m.assessed && m.attempts < 1;
}

/**
 * Classify a feature-verify failure. Re-run the failing node-ids in ISOLATION
 * (a fresh clean DB, injected by the deploy path). If they ALL pass alone, the
 * failure was shared-state contamination (self-healable via a scope turn); if
 * any still fails alone, it is genuine broken software (the terminal HIL). With
 * no parseable node-ids there is nothing to isolate, so it is treated as genuine.
 */
export async function classifyDeployVerifyFailure(
  failingNodeIds: string[],
  runIsolated: (nodeIds: string[]) => Promise<boolean>,
): Promise<"contamination" | "genuine"> {
  if (failingNodeIds.length === 0) return "genuine";
  const passedAlone = await runIsolated(failingNodeIds);
  return passedAlone ? "contamination" : "genuine";
}

/** The deploying story's acceptance criteria (id + then-clause) from `stories/<S>/acs/*.json` – the
 *  BEHAVIOR it defines, which a behavior-supersession assess adjudicates older failing tests against.
 *  Pure read; [] when the story or its ACs are absent. */
export function storyBehaviorAcs(consortDir: string, featureId: string, storyId: string): { id: string; then: string }[] {
  const fdir = findFeatureDir(consortDir, featureId);
  if (!fdir) return [];
  const dir = path.join(fdir, "stories", storyId, "acs");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out: { id: string; then: string }[] = [];
  for (const f of files) {
    try {
      const ac = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { id?: string; then?: string };
      if (ac.then) out.push({ id: ac.id ?? f.replace(/\.json$/, ""), then: ac.then });
    } catch {
      /* unreadable AC – skip */
    }
  }
  return out;
}
