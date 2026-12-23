// Reopen a story for genuine RE-DESIGN (hardening #4, recovery). The kit had no clean way
// to send a story back to the design lane: withdraw-gate reverts the gate + drops the story
// from the build queue, and revise resets build state, but BOTH leave the story's design
// artifacts (ACs, test-list, reflect-verdict) on disk – so the drive sees the story as
// already-designed (hasAcs=true) and merely wants to RE-APPROVE the same, still-conflicting
// spec. To make the roles genuinely re-author, those artifacts must be cleared. This does
// that, with a backup (the .consort artifacts are untracked, so a copy is the only safety
// net) – the primitive the stockflow recovery had to improvise by hand.
//
// hasAcs = storyAcIds().length > 0, and storyAcIds reads BOTH story.json.acs[] AND the acs/
// dir, so clearing the dir alone can leave hasAcs=true; we also empty story.json.acs[]. The
// story shell (id/title/asA/iWantTo/soThat) is preserved so the story still exists – only
// its design output is reverted. Filesystem-only + deterministic (injectable clock) => the
// gate/experiment teardown stay their own existing primitives (withdraw-gate, discard).

import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  acsDir,
  storyTestListJson,
  reflectVerdictJson,
  storyPlanJson,
  storyJson,
  storyResolved,
  featureDeployEvidenceJson,
  workflowStateJson,
  architectureJson,
  architectureMd,
  dbDesignJson,
  dbDesignMd,
  designGuideJson,
  designDir,
  cyclesRootDir,
  handbackFile,
  analystRevisionBriefFile,
} from "../config/consort-paths.js";
import { updatePipeline } from "../pipeline/story-pipeline.js";
import { resetStoryBuildState } from "../pipeline/cycle-record.js";
import { PHASE_OWNER_KEY } from "./workflow-phase.js";
import { readRegressionAssessment } from "../smells/supersession.js";

/** A reopen with a `--reason` must DELIVER that reason to the re-authoring role's next turn, else the
 *  role re-authors BLIND and reproduces the very defect the reopen was meant to fix (the F6/S1 case:
 *  the test-strategist reported "the revise brief wasn't in the files I could read" and changed nothing).
 *  Write it where the drive's consumeHandback reads it — handbackFile(role, story) — so it is prepended
 *  to that role's prompt exactly like the auto-revise-route's brief. No-op for an empty reason. */
function writeReopenBrief(consortDir: string, feature: string, story: string, role: string, reason?: string): void {
  const text = (reason ?? "").trim();
  if (!text) return;
  try {
    const hb = handbackFile(consortDir, feature, role, story);
    fs.mkdirSync(dirname(hb), { recursive: true });
    fs.writeFileSync(
      hb,
      `REOPEN RE-AUTHOR BRIEF (${role}): this story was reopened to you for a genuine re-author. ` +
        `Address EXACTLY the following, then produce your normal output — do NOT re-emit the same artifact unchanged:\n\n${text}\n`,
    );
  } catch {
    /* best-effort: the brief is observability for the re-author; never fail the reopen on it */
  }
}

/** The build lane's assess ALREADY produced the concrete re-author remedy for a spec-defect — it is
 *  on disk in the story's `regression-assessment.json` (`specDefect.reason`, else the `diagnosis`),
 *  scanned across the story's per-AC cycle dirs. Reopen AUTO-CARRIES it so the role does NOT re-author
 *  blind: the navigator wrote "re-author T45 as a component test rendering `<StockTable records={[]}/>`",
 *  but a reopen that forwards only a generic `--reason` drops it and the role reproduces the same
 *  defect (the F1/S2 live loop: the operator cannot be expected to copy the diagnosis by hand).
 *  Returns undefined when no spec-defect assessment is on disk. */
function specDefectRemedyForStory(consortDir: string, feature: string, story: string): string | undefined {
  try {
    const storyCyclesDir = join(cyclesRootDir(consortDir), feature, story);
    if (!fs.existsSync(storyCyclesDir)) return undefined;
    for (const ac of fs.readdirSync(storyCyclesDir)) {
      const ra = readRegressionAssessment(consortDir, feature, story, ac);
      if (!ra?.specDefect) continue;
      const text = (ra.specDefect.reason ?? ra.diagnosis ?? "").trim();
      if (text) return `The build-lane assess diagnosed a SPEC-DEFECT for ${ac} — apply this remedy exactly: ${text}`;
    }
  } catch {
    /* best-effort: a missing/unreadable assessment just yields no auto-brief */
  }
  return undefined;
}

/** The reopen brief delivered to the re-authoring role = the navigator's on-disk spec-defect remedy
 *  (auto-carried, so the operator need not know to paste it) COMBINED with the operator's explicit
 *  `--reason` when it adds more than the generic default. Either may be absent. */
function combinedReopenBrief(consortDir: string, feature: string, story: string, explicit?: string): string | undefined {
  const remedy = specDefectRemedyForStory(consortDir, feature, story);
  const reason = (explicit ?? "").trim();
  const isGenericDefault = reason === "" || reason === "reopened for redesign";
  const parts: string[] = [];
  if (remedy) parts.push(remedy);
  if (reason && !isGenericDefault) parts.push(reason);
  if (parts.length === 0 && reason) parts.push(reason); // nothing auto-carried -> keep the generic reason
  return parts.length ? parts.join("\n\n") : undefined;
}

export interface ReopenResult {
  /** Where the cleared artifacts were copied before removal. */
  backupDir: string;
  /** The story-relative paths that were cleared/reverted. */
  cleared: string[];
  /** True when the reverted story carried a MIGRATION (a db-design schema_change). Reverting its design
   *  (and discarding its experiment branch) removes the migration FILE, but the shared feature-branch
   *  Lakebase DB stays STAMPED at the now-orphaned revision → the next build's `alembic upgrade head`
   *  fails ("Can't locate revision"). The caller MUST resync the paired DB to the code head before
   *  rebuilding. Surfaced here (the reopen is filesystem-only and cannot touch Lakebase) so the operator
   *  /drive acts up front, not after a cryptic alembic failure two turns later (the live F6/S1 case). */
  dbResyncNeeded?: boolean;
}

/** True when the story owns a MIGRATION: a db-design.json schema_change (create_table / add_column /
 *  add_constraint / add_index) attributed to it. Pure; false when there is no db-design / no schema
 *  change for the story (so a non-persisting reopen never emits the DB-resync step). */
function storyHasMigration(consortDir: string, feature: string, story: string): boolean {
  try {
    const p = dbDesignJson(consortDir, feature);
    if (!fs.existsSync(p)) return false;
    const db = JSON.parse(fs.readFileSync(p, "utf8")) as { schema_changes?: Array<{ story_id?: string; kind?: string }> };
    return (db.schema_changes ?? []).some(
      (c) => c?.story_id === story && typeof c.kind === "string" && /create_table|add_column|add_constraint|add_index|drop_/.test(c.kind),
    );
  } catch {
    return false;
  }
}

/** Back up + clear a story's design artifacts so the drive re-dispatches the Spec Author
 *  (hasAcs=false) instead of re-approving a stale spec. Never throws on a missing artifact
 *  (each is optional); returns what it did. */
export function reopenStoryForRedesign(
  consortDir: string,
  feature: string,
  story: string,
  opts: { now?: () => Date; reason?: string } = {},
): ReopenResult {
  const now = opts.now ?? (() => new Date());
  const storyRoot = storyResolved(consortDir, feature, story);
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(consortDir, `.backup-${basename(storyRoot)}-redesign-${stamp}`);
  const cleared: string[] = [];

  const rel = (p: string): string => p.slice(storyRoot.length).replace(/^[/\\]/, "") || basename(p);
  const backup = (p: string): void => {
    const dest = join(backupDir, rel(p));
    fs.mkdirSync(dirname(dest), { recursive: true });
    fs.cpSync(p, dest, { recursive: true });
  };

  // 1. Remove the design artifacts (backed up) so the story reverts to "needs design".
  for (const p of [
    acsDir(consortDir, feature, story),
    storyTestListJson(consortDir, feature, story),
    reflectVerdictJson(consortDir, feature, story),
    storyPlanJson(consortDir, feature, story),
  ]) {
    if (!fs.existsSync(p)) continue;
    backup(p);
    fs.rmSync(p, { recursive: true, force: true });
    cleared.push(rel(p));
  }

  // 2. hasAcs also counts story.json.acs[]; empty it (backed up), preserving every other
  //    field, so hasAcs is DEFINITIVELY false and the drive re-dispatches the Spec Author.
  const sj = storyJson(consortDir, feature, story);
  if (fs.existsSync(sj)) {
    try {
      const obj = JSON.parse(fs.readFileSync(sj, "utf8")) as Record<string, unknown>;
      if (Array.isArray(obj.acs) && obj.acs.length > 0) {
        backup(sj);
        fs.writeFileSync(sj, JSON.stringify({ ...obj, acs: [] }, null, 2) + "\n");
        cleared.push(rel(sj) + " (acs[] emptied)");
      }
    } catch {
      /* leave a malformed story.json untouched */
    }
  }

  // Drop the FEATURE deploy gate, reset the pipeline entry -> designing (spec gate + experiment +
  // acceptance), and clear the coarse phase, so the drive re-enters the design lane. Shared with
  // reopenStoryFromRole (the scoped reopen) so both revisions re-gate cleanly.
  // The brief is built BEFORE the reset (the auto-carried remedy is read from the cycle records it clears).
  const redesignBrief = combinedReopenBrief(consortDir, feature, story, opts.reason);
  resetBuildStateForReopen(consortDir, feature, story, backupDir, cleared);

  // A full reopen re-dispatches the Spec Author (hasAcs=false) – deliver the brief to its turn
  // (the navigator's on-disk spec-defect remedy, auto-carried, + any explicit reason).
  writeReopenBrief(consortDir, feature, story, "spec-author", redesignBrief);
  return { backupDir, cleared, dbResyncNeeded: storyHasMigration(consortDir, feature, story) };
}

/** Drop the feature deploy gate + reset the story's pipeline entry to `designing` (clearing the
 *  spec gate, experiment record, and acceptance) + clear the coarse phase, backing each up. Shared
 *  by the full reopen (`reopenStoryForRedesign`) and the scoped `reopenStoryFromRole`: a design
 *  revision of ANY scope invalidates the spec gate + the build, so the gate must be re-surfaced +
 *  re-approved (fresh integrity) and the experiment rebuilt, not left approved over changed design. */
function resetBuildStateForReopen(
  consortDir: string,
  feature: string,
  story: string,
  backupDir: string,
  cleared: string[],
): void {
  // The FEATURE-level deploy gate. Reopening ANY story makes the feature no-longer-complete, so its
  // `deploy-evidence.json` is STALE – yet the deploy gate is derived from it and would stay OPEN over
  // a mid-redesign story. Back it up + clear it (feature-level, so an explicit backup name).
  const fde = featureDeployEvidenceJson(consortDir, feature);
  if (fs.existsSync(fde)) {
    const dest = join(backupDir, "feature-deploy-evidence.json");
    fs.mkdirSync(dirname(dest), { recursive: true });
    fs.cpSync(fde, dest);
    fs.rmSync(fde, { force: true });
    cleared.push("../deploy-evidence.json (feature deploy gate)");
  }

  // A stale analyst-revision brief from a PRIOR reopen must not leak into this re-author. Clear it
  // (backed up); reopenStoryFromRole re-writes a fresh one after this reset when fromRole is the
  // test-strategist.
  const arb = analystRevisionBriefFile(consortDir, feature, story);
  if (fs.existsSync(arb)) {
    const dest = join(backupDir, ".analyst-revision.md");
    fs.mkdirSync(dirname(dest), { recursive: true });
    fs.cpSync(arb, dest);
    fs.rmSync(arb, { force: true });
    cleared.push(".analyst-revision.md (stale fan-out brief)");
  }

  // Reset the PIPELINE entry so the derivation re-enters the DESIGN lane for this story. The feature
  // phase is derived from each entry's status + acceptance, so a still-`accepted` entry keeps the
  // feature reading complete and routes to DEPLOY. Clear the entry to a bare `designing` – dropping
  // the spec gate, experiment, AND acceptance in one write – and pull it off the build lane. Idempotent.
  try {
    let didClear = false;
    updatePipeline(consortDir, feature, (pipeline) => {
      if (pipeline.stories[story]) {
        pipeline.stories[story] = { status: "designing" };
        pipeline.build_queue = pipeline.build_queue.filter((s) => s !== story);
        if (pipeline.build_active === story) pipeline.build_active = null;
        didClear = true;
      }
    });
    if (didClear) cleared.push("pipeline entry -> designing (spec gate + experiment + acceptance cleared)");
  } catch {
    /* no/ malformed pipeline: the artifact clear above already reverts the design output */
  }

  // Reset the COARSE driver phase (workflow-state.json) so the probe RE-DERIVES the true phase from
  // this feature's now-reset artifacts (the un-owned re-derive path). It is a STORED slot, not
  // derived, so the pipeline reset above does not move it. Backed up.
  try {
    const wsFile = workflowStateJson(consortDir);
    if (fs.existsSync(wsFile)) {
      const ws = JSON.parse(fs.readFileSync(wsFile, "utf8")) as Record<string, unknown>;
      if (ws.phase !== undefined || ws[PHASE_OWNER_KEY] !== undefined) {
        const dest = join(backupDir, "workflow-state.json");
        fs.mkdirSync(dirname(dest), { recursive: true });
        fs.cpSync(wsFile, dest);
        delete ws.phase;
        delete ws[PHASE_OWNER_KEY];
        fs.writeFileSync(wsFile, JSON.stringify(ws, null, 2) + "\n");
        cleared.push("coarse phase cleared (drive re-derives design/build from artifacts)");
      }
    }
  } catch {
    /* best-effort: the derivation still re-reads the reset pipeline + deploy-evidence */
  }

  // Clear this story's per-cycle GREEN-FAILURE markers. A reopen re-authors the
  // build, so any `green-failure.json` from the old build (a driver-fixable
  // regression, OR — the loop this closes — a `specDefect` marker for a test-
  // authoring smell) is ORPHANED: `consort-resolve-escalation --list` reads only
  // escalation records + blocking smells, so it reports "none pending", yet
  // `consort-next`/the drive still derive BLOCKED from the surviving marker and a
  // resume re-raises it. Removing the markers (backed up) with the design artifacts
  // keeps the three state views coherent, so the reopen deterministically unblocks.
  // The story's WHOLE build-cycle record goes too, not only the green-failure markers: build progress
  // (testsWritten / codeWritten / allGreen) DERIVES from these cycle records, and a reopened story is
  // re-designed, so cycles written against the OLD test-list would read the re-authored tests (often the
  // same T-ids) as already red/green and the drive would skip the Navigator's RED (Action Tracker F7/S2:
  // the driver greened a story whose RED test file was never written). Backed up first, then cleared via
  // the same reset rebuild-story uses (cycles + per-story test-item statuses back to pending).
  try {
    const storyCyclesDir = join(cyclesRootDir(consortDir), feature, story);
    if (fs.existsSync(storyCyclesDir)) {
      fs.cpSync(storyCyclesDir, join(backupDir, "cycles"), { recursive: true });
      for (const acEntry of fs.readdirSync(storyCyclesDir)) {
        if (fs.existsSync(join(storyCyclesDir, acEntry, "green-failure.json"))) {
          cleared.push(`cycles/${acEntry}/green-failure.json (orphaned build marker)`);
        }
      }
      const reset = resetStoryBuildState(consortDir, feature, story);
      if (reset.cyclesCleared) cleared.push("cycles/ (the story's build-cycle records)");
      if (reset.testItemsReset > 0) cleared.push(`${reset.testItemsReset} test item status(es) -> pending`);
    }
  } catch {
    /* best-effort: an unremovable cycle record does not block the design-artifact reset */
  }
}

/** The design lane in EXECUTION order. Reopening `--from` a role reverts that role's output + every
 *  later role's, keeps the upstream design, and the drive's design derivation (nextDesignAction)
 *  then re-derives the resume point from artifact PRESENCE (testListReady <- storyTestListJson,
 *  reflectionPassed <- reflect-verdict, dbaDesigned <- db-design.json, architectAnnotated <-
 *  architecture.json + per-AC notes, ...), so it resumes AT that role, re-runs the tail, re-surfaces
 *  the spec gate, and rebuilds. `spec-author` is the full reopen (reopenStoryForRedesign). */
export type DesignLaneRole = "spec-author" | "ux-designer" | "architect-reviewer" | "dba" | "test-strategist" | "navigator";
export const DESIGN_LANE_ORDER: DesignLaneRole[] = [
  "spec-author",
  "ux-designer",
  "architect-reviewer",
  "dba",
  "test-strategist",
  "navigator",
];

/** Reopen a story to a SPECIFIC design role — the proportionate alternative to the full
 *  reopenStoryForRedesign. Reverts `fromRole`'s output + everything downstream (keeping the upstream
 *  design), then resets the build state (deploy gate + pipeline -> designing + coarse phase) so the
 *  drive re-derives the resume point at `fromRole`, re-runs the design tail, and re-gates cleanly.
 *  `test-strategist` / `navigator` are STORY-local (only that story is affected); the feature-level
 *  roles (`architect-reviewer` / `dba` / `ux-designer`) revert feature-shared artifacts, so a
 *  sibling story not yet gated re-derives too — the CLI surfaces that. `spec-author` == full reopen. */
export function reopenStoryFromRole(
  consortDir: string,
  feature: string,
  story: string,
  fromRole: DesignLaneRole,
  opts: { now?: () => Date; reason?: string } = {},
): ReopenResult {
  if (fromRole === "spec-author") return reopenStoryForRedesign(consortDir, feature, story, opts);

  const now = opts.now ?? (() => new Date());
  const storyRoot = storyResolved(consortDir, feature, story);
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(consortDir, `.backup-${basename(storyRoot)}-reopen-${fromRole}-${stamp}`);
  const cleared: string[] = [];

  const backupTo = (p: string, name: string): void => {
    const dest = join(backupDir, name);
    fs.mkdirSync(dirname(dest), { recursive: true });
    fs.cpSync(p, dest, { recursive: true });
  };
  const clearFile = (p: string, label: string, backupName: string): void => {
    if (!fs.existsSync(p)) return;
    backupTo(p, backupName);
    fs.rmSync(p, { recursive: true, force: true });
    cleared.push(label);
  };

  // The artifacts each role produces, whose ABSENCE re-triggers that role in nextDesignAction.
  // Clearing from `fromRole` onward makes the drive resume at `fromRole`. storyPlanJson (the design-
  // spec analyzer's terminal output) is downstream of every role, so any reopen clears it.
  const clearForRole: Record<Exclude<DesignLaneRole, "spec-author">, () => void> = {
    "ux-designer": () => {
      clearFile(designGuideJson(consortDir), "design/design-guide.json (UX)", "design-guide.json");
      clearFile(join(designDir(consortDir), "design-guide.md"), "design/design-guide.md (UX)", "design-guide.md");
      clearFile(join(designDir(consortDir), "ia.md"), "design/ia.md (UX)", "ia.md");
    },
    "architect-reviewer": () => {
      clearFile(architectureJson(consortDir, feature), "architecture.json (feature)", "architecture.json");
      clearFile(architectureMd(consortDir, feature), "architecture.md (feature)", "architecture.md");
      // architectAnnotated also keys on per-AC architectural_notes; strip them so the architect
      // re-annotates from scratch (the ACs themselves — the spec-author's work — are kept).
      stripArchitecturalNotes(consortDir, feature, story, backupDir, cleared);
    },
    "dba": () => {
      clearFile(dbDesignJson(consortDir, feature), "db-design.json (feature)", "db-design.json");
      clearFile(dbDesignMd(consortDir, feature), "db-design.md (feature)", "db-design.md");
    },
    "test-strategist": () => {
      clearFile(storyTestListJson(consortDir, feature, story), "test-list-per-story.json (test-strategist)", "test-list-per-story.json");
    },
    "navigator": () => {
      clearFile(reflectVerdictJson(consortDir, feature, story), "reflect-verdict.json (reflect)", "reflect-verdict.json");
    },
  };

  const startIdx = DESIGN_LANE_ORDER.indexOf(fromRole);
  for (const role of DESIGN_LANE_ORDER.slice(startIdx)) {
    if (role === "spec-author") continue; // unreachable (handled above), keeps the type total
    clearForRole[role]();
  }
  // The design-spec plan is terminal (downstream of the whole lane) — stale after any revision.
  clearFile(storyPlanJson(consortDir, feature, story), "plan.json (design-spec)", "plan.json");

  // Deliver the brief to the role the drive resumes at, so it re-authors WITH the diagnosis: the
  // navigator's on-disk spec-defect remedy is AUTO-CARRIED (the operator need not know to paste it),
  // combined with any explicit --reason. Built BEFORE the build-state reset, which clears the cycle
  // records the remedy is read from.
  const brief = combinedReopenBrief(consortDir, feature, story, opts.reason);
  resetBuildStateForReopen(consortDir, feature, story, backupDir, cleared);
  writeReopenBrief(consortDir, feature, story, fromRole, brief);
  // The test-strategist's work is a FAN-OUT to per-kind analysts. The role handback (above) reaches
  // the supervisor but is consumed before it runs the fan-out, so ALSO persist the brief where the
  // fan-out bin reads it — else the analysts re-author from the unchanged recipe and the reopen never
  // converges. Durable (cleared on the next reopen's reset); other roles have no fan-out, so skip.
  if (fromRole === "test-strategist" && brief) {
    try {
      const f = analystRevisionBriefFile(consortDir, feature, story);
      fs.mkdirSync(dirname(f), { recursive: true });
      fs.writeFileSync(f, brief);
    } catch {
      /* best-effort: the brief is observability for the re-author; never fail the reopen on it */
    }
  }
  return { backupDir, cleared, dbResyncNeeded: storyHasMigration(consortDir, feature, story) };
}

/** Strip the `architectural_notes` field from every AC of a story (backed up), so architectAnnotated
 *  flips false and the Architect re-annotates. Keeps the ACs (the Spec Author's work) intact. */
function stripArchitecturalNotes(
  consortDir: string,
  feature: string,
  story: string,
  backupDir: string,
  cleared: string[],
): void {
  const dir = acsDir(consortDir, feature, story);
  if (!fs.existsSync(dir)) return;
  let stripped = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = join(dir, name);
    try {
      const ac = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
      if (!("architectural_notes" in ac)) continue;
      fs.mkdirSync(join(backupDir, "acs"), { recursive: true });
      fs.cpSync(p, join(backupDir, "acs", name));
      delete ac.architectural_notes;
      fs.writeFileSync(p, JSON.stringify(ac, null, 2) + "\n");
      stripped++;
    } catch {
      /* leave a malformed ac.json untouched */
    }
  }
  if (stripped > 0) cleared.push(`acs/*.json architectural_notes stripped (${stripped}) — architect re-annotates`);
}
