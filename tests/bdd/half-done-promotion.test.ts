// A HALF-DONE promotion: the git merge landed (scm "merged") but the parent tier's schema never confirmed
// (no migrate_completed_at — the downstream migrate failed). The Action Tracker F1 replay: on restart the
// sprint read F1 as shipped, skipped it, and drove F2 over an EMPTY staging database. A half-done
// promotion must read NOT merged (so the feature is not done and is not skipped), derive the `merge`
// action again, and that merge must RESUME the schema migration (scm-merge refuses to re-merge).
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDriveContext } from "../../consort/orchestrator/state/orchestrator-probe";
import { commandsForAction, type DriveEffectsConfig } from "../../consort/orchestrator/drive/orchestrator-effects";
import { nextTransition } from "../../consort/orchestrator/drive/orchestrator-drive";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

// A schema-VALID merged workflow state (every field the merged-state schema requires).
const MERGED = {
  version: 1, tier_topology: 2, state: "merged", project_id: "action-tracker", feature_id: "F1-meetings",
  branch: "feature-f1-meetings", parent_branch: "staging", lakebase_branch_uid: "br-f1",
  claimed_at: "2026-12-16T10:23:00.000Z", pr_url: "https://github.com/kevin-hartman/action-tracker/pull/1",
  pushed_at: "2026-12-16T12:28:50.000Z", ci_run_url: "https://github.com/kevin-hartman/action-tracker/actions/runs/1",
  ci_green_at: "2026-12-16T12:36:00.000Z", merged_at: "2026-12-16T12:39:32.872Z",
};

function project(state: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "half-done-"));
  made.push(dir);
  mkdirSync(join(dir, ".lakebase"), { recursive: true });
  mkdirSync(join(dir, ".consort", "features", "F1-meetings"), { recursive: true });
  writeFileSync(join(dir, ".lakebase", "workflow-state.json"), JSON.stringify(state));
  return dir;
}
const cfg = (projectDir: string): DriveEffectsConfig => ({
  projectDir, consortDir: join(projectDir, ".consort"), featureId: "F1-meetings", runner: { async run() {} },
  modelForRole: () => "sonnet", approver: "human-proxy", deployTarget: "local", instance: "action-tracker", uiTrack: false,
});

describe("a HALF-DONE promotion (git merged, parent schema never confirmed)", () => {
  it("the probe reads it as NOT merged (schemaPending) — so the feature is neither done nor skippable as shipped", () => {
    const dir = project(MERGED); // no migrate_completed_at
    const ctx = readDriveContext(join(dir, ".consort"), "F1-meetings", dir);
    expect(ctx.promote?.merged).toBe(false);
    expect(ctx.promote?.schemaPending).toBe(true);
  });

  it("once migrate_completed_at is recorded the probe reads it merged (the confirmed promotion is done)", () => {
    const dir = project({ ...MERGED, migrate_completed_at: "2026-12-16T12:41:00.000Z" });
    const ctx = readDriveContext(join(dir, ".consort"), "F1-meetings", dir);
    expect(ctx.promote?.merged).toBe(true);
    expect(ctx.promote?.schemaPending).toBe(false);
  });

  it("the promote phase derives `merge` again (not `done`) while the schema is pending", () => {
    const promote = { prReady: true, ciGreen: true, prApproved: true, merged: false, schemaPending: true };
    expect(nextTransition({ phase: "promote", promote } as never)).toEqual({ kind: "merge" });
    expect(nextTransition({ phase: "promote", promote: { ...promote, merged: true, schemaPending: false } } as never)).toEqual({ kind: "done" });
  });

  it("the merge effect RESUMES the schema migration instead of re-running the git merge", () => {
    const dir = project(MERGED);
    expect(commandsForAction({ kind: "merge" }, cfg(dir))).toEqual([
      { kind: "cli", bin: "lakebase-scm-merge", args: ["--project-dir", dir, "--resume-migrate"] },
    ]);
  });

  it("a normal (ci-green) promotion still runs the full merge + migrate wait", () => {
    const dir = project({ ...MERGED, state: "ci-green", merged_at: undefined });
    const [cmd] = commandsForAction({ kind: "merge" }, cfg(dir));
    expect(cmd.kind === "cli" && cmd.args).toEqual(["--project-dir", dir, "--wait-migrate", "--migrate-timeout-nonfatal", "--migrate-timeout-sec", "600"]);
  });
});
