// Rebase-and-revise: a COMPLETED feature is integrated onto its parent tier BEFORE its feature deploy,
// so the deploy verifies the integrated code on the integrated schema. Action Tracker sprint 2: F7 was
// built against a staging that F6 then merged into; the first time the two met was PR #6's CI (a git
// conflict, then split alembic heads, then 10 client tests failing together that passed apart).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const lakebase = { created: [] as string[], deleted: [] as string[] };
vi.mock("@databricks-solutions/lakebase-scm-utils/lakebase", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@databricks-solutions/lakebase-scm-utils/lakebase");
  return {
    ...actual,
    listBranches: async () => [
      { nameLeaf: "feature-x", sourceBranchId: "staging" },
      { nameLeaf: "experiment-s1-exp1", sourceBranchId: "feature-x" },
      { nameLeaf: "experiment-s1-exp1-vrfy-1", sourceBranchId: "experiment-s1-exp1" },
    ],
    deleteBranch: async (a: { branch: string }) => {
      lakebase.deleted.push(a.branch);
    },
    createFeaturePairedBranch: async (a: { branch: string; parentBranch: string }) => {
      lakebase.created.push(`${a.branch}<-${a.parentBranch}`);
      return { branch: { uid: "br-new-uid", nameLeaf: a.branch }, gitBranch: a.branch, gitBranchCreated: false, envSynced: true, warnings: [] };
    },
  };
});

import { integrateParent, integrationState, markRebaseAssessed, markRebaseRevised, readIntegrationMarker } from "../../consort/deploy/integrate-parent";
import { nextTransition } from "../../consort/orchestrator/drive/orchestrator-drive";
import type { DriveState } from "../../consort/orchestrator/workflow/workflow-vocabulary";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "integrate-"));
  lakebase.created = [];
  lakebase.deleted = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function g(cwd: string, ...a: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();
}
function put(dir: string, rel: string, body: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), body);
}

/** origin with staging; a feature clone (the project dir, with .consort + SCM state); a sibling clone. */
function setup(base: Record<string, string>): { feat: string; sib: string; consort: string } {
  const origin = join(root, "origin.git");
  g(root, "init", "-q", "--bare", "-b", "staging", origin);
  const sib = join(root, "sib");
  g(root, "clone", "-q", origin, sib);
  g(sib, "checkout", "-q", "-b", "staging");
  put(sib, ".gitignore", ".lakebase/\n.consort/features/F1/integration.json\n");
  for (const [k, v] of Object.entries(base)) put(sib, k, v);
  g(sib, "add", "-A");
  g(sib, "commit", "-q", "-m", "base");
  g(sib, "push", "-q", "origin", "staging");
  const feat = join(root, "feat");
  g(root, "clone", "-q", "-b", "staging", origin, feat);
  g(feat, "checkout", "-q", "-b", "feature-x");
  const consort = join(feat, ".consort");
  mkdirSync(join(consort, "features", "F1"), { recursive: true });
  put(feat, ".lakebase/workflow-state.json", JSON.stringify({
    version: 1, state: "feature-claimed", tier_topology: 2, project_id: "inst", feature_id: "F1",
    branch: "feature-x", parent_branch: "staging", lakebase_branch_uid: "br-old", claimed_at: "2026-12-17T00:00:00Z",
  }));
  return { feat, sib, consort };
}

describe("integrationState (the derivation the drive routes on)", () => {
  it("no marker => the integrate step is needed; integrated/up-to-date => nothing", () => {
    const { consort } = setup({ "app.py": "a\n" });
    expect(integrationState(consort, "F1")).toEqual({ needed: true, assessEligible: false, revisePending: false, blocked: false });
    writeFileSync(join(consort, "features/F1/integration.json"), JSON.stringify({ version: 1, feature_id: "F1", parent: "staging", parent_sha: "x", status: "integrated", at: "t" }));
    expect(integrationState(consort, "F1").needed).toBe(false);
  });
  it("conflict => assess, then revise, then the step finishes it; no plan => blocked", () => {
    const { consort } = setup({ "app.py": "a\n" });
    const p = join(consort, "features/F1/integration.json");
    const base = { version: 1, feature_id: "F1", parent: "staging", parent_sha: "x", status: "conflict", conflicts: ["app.py"], at: "t" };
    writeFileSync(p, JSON.stringify(base));
    expect(integrationState(consort, "F1")).toMatchObject({ assessEligible: true, needed: false });
    writeFileSync(p, JSON.stringify({ ...base, assessed: true, directives: [{ file: "app.py", directive: "keep both" }] }));
    expect(integrationState(consort, "F1")).toMatchObject({ revisePending: true, needed: false, blocked: false });
    writeFileSync(p, JSON.stringify({ ...base, assessed: true, directives: [{ file: "app.py", directive: "keep both" }], revised: true }));
    expect(integrationState(consort, "F1")).toMatchObject({ needed: true, revisePending: false });
    writeFileSync(p, JSON.stringify({ ...base, assessed: true, directives: [] }));
    expect(integrationState(consort, "F1").blocked).toBe(true);
  });
});

describe("nextTransition: the deploy phase integrates BEFORE the feature deploy", () => {
  const st = (deploy: Partial<NonNullable<DriveState["deploy"]>>): DriveState =>
    ({ phase: "deploy", breakdownDone: true, storyOrder: ["S1"], stories: {}, buildActive: null, deploy: { deployed: false, gateApproved: false, ...deploy } }) as DriveState;
  it("integrate -> (assess -> revise -> integrate) -> deploy", () => {
    expect(nextTransition(st({ integrationNeeded: true }))).toEqual({ kind: "integrate-parent" });
    expect(nextTransition(st({ integrationAssessEligible: true }))).toEqual({ kind: "integration-heal", role: "navigator", mode: "assess-rebase" });
    expect(nextTransition(st({ integrationRevisePending: true }))).toEqual({ kind: "integration-heal", role: "driver", mode: "revise-rebase" });
    expect(nextTransition(st({ integrationBlocked: true })).kind).toBe("raise-to-hil");
    expect(nextTransition(st({}))).toEqual({ kind: "deploy" });
  });
});

describe("integrateParent (real git; Lakebase stubbed)", () => {
  it("parent unchanged => up-to-date, no rebase, no re-fork", async () => {
    const { feat, consort } = setup({ "app.py": "a\n" });
    const r = await integrateParent({ projectDir: feat, consortDir: consort, featureId: "F1" });
    expect(r.status).toBe("up-to-date");
    expect(lakebase.created).toEqual([]);
  });

  it("parent moved => one rebased commit, migration re-pointed, Lakebase re-forked from the parent, deploy evidence cleared", async () => {
    const mig = (rev: string, down: string) => `"""m\n\nRevision ID: ${rev}\nRevises: ${down}\n"""\nrevision: str = '${rev}'\ndown_revision: Union[str, None] = '${down}'\n`;
    const { feat, sib, consort } = setup({ "alembic.ini": "[alembic]\nscript_location = alembic\n", "alembic/versions/001_base.py": mig("001", "000") });
    put(feat, "alembic/versions/003_f7.py", mig("003", "001"));
    put(feat, "feature.py", "f\n");
    g(feat, "add", "alembic", "feature.py");
    g(feat, "commit", "-qm", "f7 green");
    put(sib, "alembic/versions/002_f6.py", mig("002", "001"));
    g(sib, "add", "-A");
    g(sib, "commit", "-qm", "f6");
    g(sib, "push", "-q", "origin", "staging");
    writeFileSync(join(consort, "features/F1/deploy-evidence.json"), "{}");
    const r = await integrateParent({ projectDir: feat, consortDir: consort, featureId: "F1" });
    expect(r.status).toBe("integrated");
    expect(g(feat, "rev-list", "--count", "origin/staging..HEAD")).toBe("1");
    expect(readFileSync(join(feat, "alembic/versions/003_f7.py"), "utf8")).toMatch(/down_revision: Union\[str, None\] = '002'/);
    // children deleted depth-first, then the feature branch, then re-forked from staging
    expect(lakebase.deleted).toEqual(["experiment-s1-exp1-vrfy-1", "experiment-s1-exp1", "feature-x"]);
    expect(lakebase.created).toEqual(["feature-x<-staging"]);
    expect(JSON.parse(readFileSync(join(feat, ".lakebase/workflow-state.json"), "utf8")).lakebase_branch_uid).toBe("br-new-uid");
    expect(existsSync(join(consort, "features/F1/deploy-evidence.json"))).toBe(false);
    expect(readIntegrationMarker(consort, "F1")).toMatchObject({ status: "integrated", migrations_rectified: ["alembic/versions/003_f7.py"] });
  });

  it("a real conflict routes the Navigator, then the Driver, then the step finishes the rebase", async () => {
    const { feat, sib, consort } = setup({ "app.py": "a\n" });
    put(feat, "app.py", "feature\n");
    g(feat, "commit", "-qam", "feature");
    put(sib, "app.py", "sibling\n");
    g(sib, "commit", "-qam", "sibling");
    g(sib, "push", "-q", "origin", "staging");
    expect((await integrateParent({ projectDir: feat, consortDir: consort, featureId: "F1" })).status).toBe("conflict");
    expect(integrationState(consort, "F1").assessEligible).toBe(true);
    writeFileSync(join(consort, "features/F1/integration-directives.json"), JSON.stringify({ version: 1, directives: [{ file: "app.py", directive: "keep both lines" }] }));
    markRebaseAssessed(consort, "F1");
    expect(integrationState(consort, "F1").revisePending).toBe(true);
    put(feat, "app.py", "sibling\nfeature\n"); // the Driver applies the directive
    g(feat, "add", "app.py");
    markRebaseRevised(consort, "F1");
    expect(integrationState(consort, "F1").needed).toBe(true);
    const done = await integrateParent({ projectDir: feat, consortDir: consort, featureId: "F1" });
    expect(done.status).toBe("integrated");
    expect(readFileSync(join(feat, "app.py"), "utf8")).toBe("sibling\nfeature\n");
    expect(lakebase.created).toEqual(["feature-x<-staging"]);
  });
});

describe("commandsForAction: the rebase-and-revise commands", () => {
  it("integrate-parent runs consort-integrate; the heal turns finalize with --mark-assessed / --mark-revised", async () => {
    const { commandsForAction } = await import("../../consort/orchestrator/drive/orchestrator-effects");
    const cfg = { featureId: "F1", consortDir: "/p/.consort", projectDir: "/p", modelForRole: () => "opus", parentBranch: "staging" } as never;
    const integ = commandsForAction({ kind: "integrate-parent" }, cfg);
    expect(integ[0]).toMatchObject({ kind: "cli", bin: "consort-integrate", args: ["--feature", "F1", "--project-dir", "/p", "--tdd-dir", "/p/.consort"] });
    const nav = commandsForAction({ kind: "integration-heal", role: "navigator", mode: "assess-rebase" }, cfg);
    expect(nav[0]).toMatchObject({ kind: "claude", role: "navigator" });
    expect((nav[0] as { task: string }).task).toMatch(/REBASE ASSESS/);
    expect(nav[1]).toMatchObject({ bin: "consort-integrate", args: expect.arrayContaining(["--mark-assessed"]) });
    const drv = commandsForAction({ kind: "integration-heal", role: "driver", mode: "revise-rebase" }, cfg);
    expect((drv[0] as { task: string }).task).toMatch(/REBASE REVISE/);
    expect(drv[1]).toMatchObject({ bin: "consort-integrate", args: expect.arrayContaining(["--mark-revised"]) });
  });
});

describe("orchestrator logging: the rebase-and-revise turns light the dashboard boxes", () => {
  it("assess-rebase / revise-rebase emit a phase.start carrying the mode as buildMode", async () => {
    const { orchestratorLogEvents } = await import("../../consort/logging/orchestrator-logging");
    const nav = orchestratorLogEvents({ kind: "integration-heal", role: "navigator", mode: "assess-rebase" }, { featureId: "F7" });
    expect(nav.find((e) => e.event === "phase.start")).toMatchObject({ role: "navigator", slots: { phase: "assess-rebase", buildMode: "assess-rebase" } });
    const drv = orchestratorLogEvents({ kind: "integration-heal", role: "driver", mode: "revise-rebase" }, { featureId: "F7" });
    expect(drv.find((e) => e.event === "phase.start")).toMatchObject({ role: "driver", slots: { phase: "revise-rebase", buildMode: "revise-rebase" } });
  });
});
