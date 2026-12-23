// Reopen-for-redesign (hardening #4, recovery): clearing a story's design artifacts so the
// drive re-dispatches the Spec Author instead of re-approving a stale spec. The subtlety the
// stockflow recovery hit: hasAcs = storyAcIds() > 0, and storyAcIds reads BOTH the acs/ dir
// AND story.json.acs[], so a robust reopen must clear the dir AND empty story.json.acs[].

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { reopenStoryForRedesign, reopenStoryFromRole } from "../../consort/gates/reopen-story";
import { storyAcIds, handbackFile, analystRevisionBriefFile } from "../../consort/config/consort-paths";

let tdd: string;
beforeEach(() => {
  tdd = mkdtempSync(join(tmpdir(), "reopen-"));
});
afterEach(() => {
  rmSync(tdd, { recursive: true, force: true });
});
function write(rel: string, body: unknown): void {
  const p = join(tdd, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
}

const F = "F3-inbound-receipt";
const S = "S3-validate-receipt-form";
const sp = (rel: string): string => join(tdd, `features/${F}/stories/${S}/${rel}`);

describe("reopenStoryForRedesign", () => {
  it("backs up + clears the design artifacts so hasAcs becomes false", () => {
    write(`features/${F}/stories/${S}/story.json`, { id: S, asA: "op", iWantTo: "validate", soThat: "clean data", acs: ["AC1-a", "AC2-b"] });
    write(`features/${F}/stories/${S}/acs/AC1-a.json`, { id: "AC1-a", given: "g", when: "w", then: "t" });
    write(`features/${F}/stories/${S}/acs/AC2-b.json`, { id: "AC2-b", given: "g", when: "w", then: "t" });
    write(`features/${F}/stories/${S}/test-list-per-story.json`, { items: [] });
    write(`features/${F}/stories/${S}/reflect-verdict.json`, { version: 1, passed: true, findings: [] });
    write(`features/${F}/stories/${S}/plan.json`, { steps: [] });

    expect(storyAcIds(tdd, F, S).length, "hasAcs is true before reopen").toBeGreaterThan(0);

    const res = reopenStoryForRedesign(tdd, F, S, { now: () => new Date("2026-08-27T00:00:00Z") });

    // Design artifacts are gone.
    expect(existsSync(sp("acs"))).toBe(false);
    expect(existsSync(sp("test-list-per-story.json"))).toBe(false);
    expect(existsSync(sp("reflect-verdict.json"))).toBe(false);
    expect(existsSync(sp("plan.json"))).toBe(false);
    // hasAcs is now DEFINITIVELY false (dir gone AND story.json.acs[] emptied).
    expect(storyAcIds(tdd, F, S).length).toBe(0);
    // The story shell is preserved; only acs[] is emptied.
    const sj = JSON.parse(readFileSync(sp("story.json"), "utf8")) as { acs: unknown[]; asA: string };
    expect(sj.acs).toEqual([]);
    expect(sj.asA).toBe("op");
    // Everything cleared was backed up first (the only safety net for untracked .consort files).
    expect(existsSync(join(res.backupDir, "acs/AC1-a.json"))).toBe(true);
    expect(existsSync(join(res.backupDir, "story.json"))).toBe(true);
    expect(res.cleared).toContain("acs");
  });

  it("no artifacts to clear => empty result (story already needs design)", () => {
    write(`features/${F}/stories/${S}/story.json`, { id: S, acs: [] });
    const res = reopenStoryForRedesign(tdd, F, S);
    expect(res.cleared).toHaveLength(0);
  });

  it("clears the story's ORPHANED green-failure markers (the specDefect resume-loop)", () => {
    write(`features/${F}/stories/${S}/story.json`, { id: S, asA: "op", iWantTo: "x", soThat: "y", acs: ["AC1-a"] });
    write(`features/${F}/stories/${S}/acs/AC1-a.json`, { id: "AC1-a", given: "g", when: "w", then: "t" });
    // A green-failure marker with specDefect — the state that a reopen historically
    // LEFT behind: --list reads none, but consort-next derives BLOCKED off THIS and
    // a resume re-raises it. The reopen must clear it (backed up).
    const gfPath = `cycles/${F}/${S}/AC1-a/green-failure.json`;
    write(gfPath, { assessed: true, summary: "TEST-AUTHORING-SMELL", specDefect: { fromRole: "test-strategist", reason: "broad-integrity-except" } });

    const res = reopenStoryForRedesign(tdd, F, S, { now: () => new Date("2026-08-27T00:00:00Z") });

    expect(existsSync(join(tdd, gfPath)), "orphaned green-failure marker is gone").toBe(false);
    expect(existsSync(join(res.backupDir, "cycles/AC1-a/green-failure.json")), "marker was backed up first").toBe(true);
    expect(res.cleared.some((c) => c.includes("green-failure.json"))).toBe(true);
  });

  it("clears the story's WHOLE build-cycle record (backed up), so a re-designed story's RED is never skipped", () => {
    // Action Tracker F7/S2: stale cycle records from an earlier build attempt survived a rollback, so the
    // drive read the re-authored tests (same T-ids) as written and the Driver greened a story whose RED
    // test file did not exist. Build progress DERIVES from these records; a reopen must clear them.
    write(`features/${F}/stories/${S}/story.json`, { id: S, asA: "op", iWantTo: "x", soThat: "y", acs: ["AC1-a"] });
    write(`features/${F}/stories/${S}/acs/AC1-a.json`, { id: "AC1-a", given: "g", when: "w", then: "t" });
    write(`cycles/${F}/${S}/AC1-a/cycle-001.json`, { ac_id: "AC1-a", test_ids: ["T1"], red_at: "2026-12-17T00:00:00Z", green_at: "2026-12-17T00:01:00Z" });
    const res = reopenStoryForRedesign(tdd, F, S, { now: () => new Date("2026-12-17T01:00:00Z") });
    expect(existsSync(join(tdd, `cycles/${F}/${S}`)), "the story's cycle records are gone").toBe(false);
    expect(existsSync(join(res.backupDir, "cycles/AC1-a/cycle-001.json")), "backed up first").toBe(true);
    expect(res.cleared.some((c) => c.includes("build-cycle records"))).toBe(true);
  });

  describe("reopenStoryFromRole (scoped — the proportionate go-back)", () => {
    // A fully-designed + built + accepted story: the case where a build failure turns out to be an
    // upstream DESIGN defect (a flaky/mis-calibrated test) and only a slice must be re-authored.
    function seedFullyDesigned(): void {
      write(`features/${F}/stories/${S}/story.json`, { id: S, asA: "op", iWantTo: "x", soThat: "y", acs: ["AC1-a"] });
      write(`features/${F}/stories/${S}/acs/AC1-a.json`, { id: "AC1-a", given: "g", when: "w", then: "t", architectural_notes: "layer: service" });
      write(`features/${F}/architecture.json`, { feature_id: F, service_backed: true });
      write(`features/${F}/db-design.json`, { feature_id: F, tables: [] });
      write(`features/${F}/stories/${S}/test-list-per-story.json`, { feature_id: F, story_id: S, items: [{ id: "T1" }] });
      write(`features/${F}/stories/${S}/reflect-verdict.json`, { version: 1, passed: true, findings: [] });
      write(`features/${F}/stories/${S}/plan.json`, { steps: [] });
      write(`features/${F}/pipeline.json`, {
        version: 1, feature_id: F,
        stories: { [S]: { status: "done", gate: { status: "approved", history: [] }, experiment: { status: "merged", branch: "exp1", instance: 1 }, acceptance: { decision: "accepted", history: [] } } },
        build_queue: [S], build_active: S,
      });
      write(`features/${F}/deploy-evidence.json`, { deployed: true });
      write(`workflow-state.json`, { phase: "deploy", phase_feature_id: F });
    }

    it("--from test-strategist: clears test-list+reflect+plan, KEEPS ACs+architecture+db, re-gates", () => {
      seedFullyDesigned();
      const res = reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-09-07T00:00:00Z") });
      // Reverted from the test-strategist downstream.
      expect(existsSync(sp("test-list-per-story.json"))).toBe(false);
      expect(existsSync(sp("reflect-verdict.json"))).toBe(false);
      expect(existsSync(sp("plan.json"))).toBe(false);
      // KEPT (upstream): the ACs (hasAcs still true), the architecture, and the schema — NOT re-run.
      expect(storyAcIds(tdd, F, S).length).toBeGreaterThan(0);
      expect(existsSync(join(tdd, `features/${F}/architecture.json`))).toBe(true);
      expect(existsSync(join(tdd, `features/${F}/db-design.json`))).toBe(true);
      const ac = JSON.parse(readFileSync(sp("acs/AC1-a.json"), "utf8")) as { architectural_notes?: unknown };
      expect(ac.architectural_notes).toBeDefined(); // architect not reverted
      // Re-gated: pipeline -> designing, deploy-evidence gone (so the spec gate re-surfaces cleanly).
      const pl = JSON.parse(readFileSync(join(tdd, `features/${F}/pipeline.json`), "utf8")) as { stories: Record<string, unknown> };
      expect(pl.stories[S]).toEqual({ status: "designing" });
      expect(existsSync(join(tdd, `features/${F}/deploy-evidence.json`))).toBe(false);
      expect(existsSync(join(res.backupDir, "test-list-per-story.json"))).toBe(true); // backed up
    });

    it("DELIVERS the --reason to the re-authoring role as a handback brief (so it re-authors WITH the diagnosis, not blind)", () => {
      // Regression (F6/S1): a reopen --from test-strategist --reason re-authored BLIND — the test-strategist
      // reported "the revise brief wasn't in the files I could read" and changed nothing, reproducing the
      // defect. The reason must land where the drive's consumeHandback reads it (handbackFile(role, story)).
      seedFullyDesigned();
      reopenStoryFromRole(tdd, F, S, "test-strategist", {
        now: () => new Date("2026-09-07T00:00:00Z"),
        reason: "AC4's e2e seeds batch/serial out-of-band; re-author as a prop-driven component test.",
      });
      const brief = handbackFile(tdd, F, "test-strategist", S);
      expect(existsSync(brief)).toBe(true);
      const body = readFileSync(brief, "utf8");
      expect(body).toContain("REOPEN RE-AUTHOR BRIEF (test-strategist)");
      expect(body).toContain("prop-driven component test");
    });

    it("writes NO brief when no reason is given AND no on-disk diagnosis (no stray handback)", () => {
      seedFullyDesigned();
      reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-09-07T00:00:00Z") });
      expect(existsSync(handbackFile(tdd, F, "test-strategist", S))).toBe(false);
    });

    it("AUTO-CARRIES the navigator's on-disk spec-defect remedy into the brief even with NO --reason (the operator need not know to paste it)", () => {
      // The build-lane assess already wrote the concrete remedy to regression-assessment.json; a reopen
      // must deliver IT without the operator copying it by hand (the F1/S2 live loop: reopen --from
      // test-strategist with a generic reason re-authored the SAME empty-state e2e).
      seedFullyDesigned();
      write(`cycles/${F}/${S}/AC1-a/regression-assessment.json`, {
        diagnosis: "Not a code regression; the test is wrong.",
        specDefect: { fromRole: "test-strategist", reason: "Re-author T45 as a Vitest component test rendering <StockTable records={[]}/> in a MemoryRouter; the empty-state e2e premises a globally-empty shared DB." },
      });
      reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-09-07T00:00:00Z") });
      const brief = handbackFile(tdd, F, "test-strategist", S);
      expect(existsSync(brief), "the on-disk remedy is auto-carried even without --reason").toBe(true);
      const body = readFileSync(brief, "utf8");
      expect(body).toContain("REOPEN RE-AUTHOR BRIEF (test-strategist)");
      expect(body).toContain("SPEC-DEFECT for AC1-a");
      expect(body).toContain("Re-author T45 as a Vitest component test");
    });

    it("writes the DURABLE analyst-revision brief on a test-strategist reopen (so the FAN-OUT analysts get it, not just the supervisor — F2)", () => {
      seedFullyDesigned();
      reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-11-30T00:00:00Z"), reason: "author AC3 as component tests only; drop the empty-state e2e" });
      const brief = analystRevisionBriefFile(tdd, F, S);
      expect(existsSync(brief), "the fan-out reads this durable brief, not the one-shot handback").toBe(true);
      expect(readFileSync(brief, "utf8")).toContain("author AC3 as component tests only");
    });

    it("a FRESH test-strategist reopen REPLACES a stale analyst brief (reset clears it first)", () => {
      seedFullyDesigned();
      write(`features/${F}/stories/${S}/.analyst-revision.md`, "STALE prior brief");
      reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-11-30T00:00:00Z"), reason: "NEW constraint this reopen" });
      const body = readFileSync(analystRevisionBriefFile(tdd, F, S), "utf8");
      expect(body).toContain("NEW constraint this reopen");
      expect(body).not.toContain("STALE prior brief");
    });

    it("does NOT write the analyst brief on a non-test-strategist reopen (only the test-strategist fans out)", () => {
      seedFullyDesigned();
      reopenStoryFromRole(tdd, F, S, "dba", { now: () => new Date("2026-11-30T00:00:00Z"), reason: "schema change" });
      expect(existsSync(analystRevisionBriefFile(tdd, F, S))).toBe(false);
    });

    it("COMBINES the auto-carried remedy with an explicit --reason when both are present", () => {
      seedFullyDesigned();
      write(`cycles/${F}/${S}/AC1-a/regression-assessment.json`, {
        diagnosis: "d",
        specDefect: { fromRole: "test-strategist", reason: "render the component with an empty list" },
      });
      reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-09-07T00:00:00Z"), reason: "also drop the dead import" });
      const body = readFileSync(handbackFile(tdd, F, "test-strategist", S), "utf8");
      expect(body).toContain("render the component with an empty list"); // auto-carried remedy
      expect(body).toContain("also drop the dead import"); // explicit operator reason
    });

    it("flags dbResyncNeeded when the reverted story owns a MIGRATION (the orphan-alembic-stamp class)", () => {
      // The story has a db-design schema_change (a migration): reverting it leaves the paired DB stamped
      // at an orphaned revision, so the reopen MUST signal the DB-resync step (F6/S1 orphan-stamp).
      seedFullyDesigned();
      write(`features/${F}/db-design.json`, {
        feature_id: F,
        tables: [],
        schema_changes: [{ id: "SC1", story_id: S, kind: "add_column", table: "stock_records" }],
      });
      const res = reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-09-07T00:00:00Z") });
      expect(res.dbResyncNeeded).toBe(true);
    });

    it("does NOT flag dbResyncNeeded for a read-only story (no schema_change → no false DB-resync step)", () => {
      seedFullyDesigned(); // db-design has tables:[] and no schema_changes
      const res = reopenStoryFromRole(tdd, F, S, "test-strategist", { now: () => new Date("2026-09-07T00:00:00Z") });
      expect(res.dbResyncNeeded).toBe(false);
    });

    it("--from architect-reviewer: reverts architecture + strips AC notes + downstream, KEEPS the ACs", () => {
      seedFullyDesigned();
      reopenStoryFromRole(tdd, F, S, "architect-reviewer", { now: () => new Date("2026-09-07T00:00:00Z") });
      expect(existsSync(join(tdd, `features/${F}/architecture.json`))).toBe(false);
      expect(existsSync(join(tdd, `features/${F}/db-design.json`))).toBe(false);
      expect(existsSync(sp("test-list-per-story.json"))).toBe(false);
      // The ACs are kept (spec-author's work) but their architectural_notes are stripped so the
      // Architect re-annotates (architectAnnotated flips false).
      expect(storyAcIds(tdd, F, S).length).toBeGreaterThan(0);
      const ac = JSON.parse(readFileSync(sp("acs/AC1-a.json"), "utf8")) as { architectural_notes?: unknown; given?: string };
      expect(ac.architectural_notes).toBeUndefined();
      expect(ac.given).toBe("g"); // AC content preserved
    });

    it("--from spec-author delegates to the full reopen (acs[] emptied)", () => {
      seedFullyDesigned();
      reopenStoryFromRole(tdd, F, S, "spec-author");
      expect(storyAcIds(tdd, F, S).length).toBe(0);
    });
  });

  it("reopening a DONE + merged + ACCEPTED story resets the pipeline entry, deploy gate, and coarse phase", () => {
    // An accepted+merged story + its feature at the deploy gate – the case hand-surgery got wrong.
    write(`features/${F}/stories/${S}/story.json`, { id: S, acs: ["AC1-a"] });
    write(`features/${F}/stories/${S}/acs/AC1-a.json`, { id: "AC1-a", given: "g", when: "w", then: "t" });
    write(`features/${F}/pipeline.json`, {
      version: 1,
      feature_id: F,
      stories: {
        [S]: {
          status: "done",
          gate: { status: "approved", history: [] },
          experiment: { status: "merged", branch: "exp1", instance: 1 },
          acceptance: { decision: "accepted", history: [] },
        },
      },
      build_queue: [S],
      build_active: S,
    });
    write(`features/${F}/deploy-evidence.json`, { deployed: true });
    write(`workflow-state.json`, { phase: "deploy", phase_feature_id: F });

    const res = reopenStoryForRedesign(tdd, F, S, { now: () => new Date("2026-08-27T00:00:00Z") });

    // The entry is reset to a bare `designing` – spec gate, experiment, AND acceptance dropped ,
    // and pulled off the build lane, so deriveFeaturePhase no longer reads the feature as complete.
    const pl = JSON.parse(readFileSync(join(tdd, `features/${F}/pipeline.json`), "utf8")) as {
      stories: Record<string, unknown>;
      build_queue: string[];
      build_active: string | null;
    };
    expect(pl.stories[S]).toEqual({ status: "designing" });
    expect(pl.build_queue).not.toContain(S);
    expect(pl.build_active).toBeNull();
    // The feature deploy-gate artifact is gone (backed up).
    expect(existsSync(join(tdd, `features/${F}/deploy-evidence.json`))).toBe(false);
    expect(existsSync(join(res.backupDir, "feature-deploy-evidence.json"))).toBe(true);
    // The coarse phase + its owner are cleared, so the drive re-derives design/build (not deploy).
    const ws = JSON.parse(readFileSync(join(tdd, "workflow-state.json"), "utf8")) as Record<string, unknown>;
    expect(ws.phase).toBeUndefined();
    expect(ws.phase_feature_id).toBeUndefined();
  });
});

// The CLI's branch guard: reopen CLEARS .consort design artifacts that are tracked on the feature
// (paired) branch. Run from an experiment branch the revert lands on the wrong branch and is lost on
// the next checkout. reopen-story.cli.ts is a self-invoking bin (dist __dirname shim) so it cannot be
// imported from source; a static source assertion is the proportionate wiring check (the live F6 drive
// exercises the real behavior). Same approach as drive-foreign-claim-guard.test.ts.
describe("consort-reopen-story refuses when the working tree is not on the claimed feature branch", () => {
  const SRC = readFileSync(new URL("../../bin/consort/reopen-story.cli.ts", import.meta.url), "utf8");

  it("reads the claimed feature branch (workflow state) and the live git branch", () => {
    expect(SRC).toMatch(/readWorkflowState\(/);
    expect(SRC).toMatch(/rev-parse",\s*"--abbrev-ref",\s*"HEAD"/);
  });

  it("refuses (return 2) with the exact checkout remedy when the live branch differs from the claim", () => {
    // The guard compares the live branch to the claimed feature branch (the positive invariant),
    // not an experiment-branch name pattern.
    expect(SRC).toMatch(/current\s*!==\s*claimedBranch/);
    const idx = SRC.indexOf("current !== claimedBranch");
    const region = SRC.slice(idx, idx + 1200);
    expect(region).toMatch(/refusing/i);
    expect(region).toMatch(/git checkout \$\{claimedBranch\}/);
    expect(region).toMatch(/return 2;/);
  });

  it("only guards when a claim exists AND the branch is readable (best-effort otherwise)", () => {
    // claimedBranch is undefined without a claim; current is null when git can't be read — either
    // skips the refuse so a non-SCM / detached context is not hard-blocked.
    expect(SRC).toMatch(/if\s*\(claimedBranch\s*&&\s*current\s*&&\s*current\s*!==\s*claimedBranch\)/);
  });

  it("AUTO-RESYNCS the paired DB at the source when a migration-bearing story is reverted (not a manual step)", () => {
    // The orphan alembic stamp is BORN here: reverting a migration-bearing story leaves the feature-branch
    // DB stamped at the discarded revision. The reopen runs ON the feature branch, so it fixes it at the
    // source via resyncOffTreeStampIfPresent instead of printing a manual "RESYNC THE PAIRED DB" step.
    expect(SRC).toMatch(/resyncOffTreeStampIfPresent\(args\.projectDir,\s*defaultRunVerify\)/);
    const idx = SRC.indexOf("res.dbResyncNeeded");
    const region = SRC.slice(idx, idx + 1400);
    expect(region).toMatch(/resyncOffTreeStampIfPresent/); // runs the resync, not just a message
    expect(region).toMatch(/RESYNCED THE PAIRED DB/); // reports success
    expect(region).toMatch(/auto-resync did not complete/); // and a manual fallback only if it fails
  });
});
