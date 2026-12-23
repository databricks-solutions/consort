// A per-story deploy AND the feature deploy verify the working software against THIS feature's own
// tests; the PR's CI runs the full cross-feature suite (the one full-regression gate). Re-running every prior
// feature's suite on each story deploy repeated the feature-level regression once per story and grew
// with every shipped feature (Action Tracker F5: 161 prior-feature backend tests per story deploy).
// Scope is by FILE (diff vs the parent tier), because test ids are numbered per feature.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { featureTestFiles, isScopedTestFile } from "../../consort/deploy/feature-test-scope";
import { deployToTarget } from "../../consort/deploy/deploy";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "story-scope-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.LAKEBASE_CONSORT_STORY_DEPLOY_SCOPE;
});

function put(rel: string, body = "x\n"): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), body);
}
function git(...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
  });
}

describe("isScopedTestFile", () => {
  it("backend pytest files + client vitest/playwright files; never the python e2e dir or app code", () => {
    expect(isScopedTestFile("tests/test_f5_priority.py")).toBe(true);
    expect(isScopedTestFile("tests/step_defs/test_s1_add.py")).toBe(true);
    expect(isScopedTestFile("client/tests/components/A.test.tsx")).toBe(true);
    expect(isScopedTestFile("client/src/api/health.test.ts")).toBe(true);
    expect(isScopedTestFile("client/tests/e2e/a.spec.ts")).toBe(true);
    expect(isScopedTestFile("tests/e2e/test_ui.py")).toBe(false);
    expect(isScopedTestFile("tests/conftest.py")).toBe(false);
    expect(isScopedTestFile("app/routes/actions.py")).toBe(false);
    expect(isScopedTestFile("client/src/App.tsx")).toBe(false);
  });
});

describe("featureTestFiles: the files this feature added/changed vs its parent tier", () => {
  function seedRepo(): void {
    git("init", "-q", "-b", "staging");
    put("tests/test_f1_meetings.py");
    put("tests/test_f2_actions.py");
    put("client/tests/e2e/meetings.spec.ts");
    put("tests/features/S1-due-soon.feature", "Feature: v1\n");
    put("tests/step_defs/test_s1_due_soon.py", "scenarios('../features/S1-due-soon.feature')\n");
    put("tests/step_defs/test_s1_meetings.py", "scenarios('../features/S1-meetings.feature')\n");
    put(".lakebase/workflow-state.json", JSON.stringify({ parent_branch: "staging" }));
    git("add", "-A");
    git("commit", "-q", "-m", "staging");
    git("checkout", "-q", "-b", "feature-f5-priority");
  }

  it("committed + uncommitted + untracked test files; a changed .feature pulls in its step_defs binding", () => {
    seedRepo();
    put("tests/test_f5_priority.py");
    git("add", "tests/test_f5_priority.py");
    git("commit", "-q", "-m", "f5 s1");
    put("tests/test_f2_actions.py", "retargeted\n"); // a prior feature's test this feature edited (uncommitted)
    put("client/tests/components/Priority.test.tsx"); // untracked
    put("app/routes/priority.py"); // app code: never a test file
    put("tests/features/S1-due-soon.feature", "Feature: v2\n");
    expect(featureTestFiles(dir)).toEqual([
      "client/tests/components/Priority.test.tsx",
      "tests/step_defs/test_s1_due_soon.py",
      "tests/test_f2_actions.py",
      "tests/test_f5_priority.py",
    ]);
  });

  it("a deleted test is not in scope", () => {
    seedRepo();
    put("tests/test_f5_priority.py");
    rmSync(join(dir, "tests/test_f1_meetings.py"));
    expect(featureTestFiles(dir)).toEqual(["tests/test_f5_priority.py"]);
  });

  it("fail-safe: no test change, no resolvable parent, or not a repo => undefined (full suite)", () => {
    expect(featureTestFiles(dir)).toBeUndefined(); // not a git repo
    seedRepo();
    put("app/routes/priority.py");
    expect(featureTestFiles(dir)).toBeUndefined(); // no test file changed
    put("tests/test_f5_priority.py");
    expect(featureTestFiles(dir, "no-such-parent")).toBeUndefined();
  });
});

describe("deployToTarget: SFTDD_SCOPE_FILES on story AND feature deploys", () => {
  const TARGETS = [
    "targets:",
    "  localv:",
    "    type: local",
    "    run: echo started",
    "    base_url: http://localhost:8000",
    "    health_path: /",
    "    ready_timeout_seconds: 5",
    "    verify: run-feature-verify",
    "",
  ].join("\n");

  async function deploy(opts: { storyId?: string; scope?: string[] }): Promise<string | undefined> {
    writeFileSync(join(dir, "deploy-targets.yaml"), TARGETS);
    mkdirSync(join(dir, ".tdd", "features", "F5", "stories", "S2"), { recursive: true });
    let seen: string | undefined = "<not run>";
    let t = 0;
    await deployToTarget({
      projectDir: dir,
      targetName: "localv",
      featureId: "F5",
      ...(opts.storyId ? { storyId: opts.storyId } : {}),
      consortDir: join(dir, ".tdd"),
      startProcess: () => 4242,
      reachable: async () => true,
      runVerify: (_cmd, _cwd, env) => {
        seen = env?.SFTDD_SCOPE_FILES;
        return true;
      },
      featureTestScope: () => opts.scope,
      sleep: async () => {},
      now: () => new Date((t += 1000)),
    });
    return seen;
  }

  it("a story deploy hands the feature's files to the verify", async () => {
    expect(await deploy({ storyId: "S2", scope: ["tests/test_f5_priority.py", "client/tests/e2e/p.spec.ts"] })).toBe(
      "tests/test_f5_priority.py client/tests/e2e/p.spec.ts",
    );
  });

  it("the FEATURE deploy is scoped too: the PR's CI is the one full-regression gate", async () => {
    expect(await deploy({ scope: ["tests/test_f5_priority.py"] })).toBe("tests/test_f5_priority.py");
  });

  it("a feature deploy reproducing a failed CI run (ci-failure.json) runs the FULL suite", async () => {
    mkdirSync(join(dir, ".tdd", "features", "F5"), { recursive: true });
    writeFileSync(
      join(dir, ".tdd", "features", "F5", "ci-failure.json"),
      JSON.stringify({ version: 1, feature_id: "F5", failed_at: "t", status: "verified", ci_output: "CI failed" }),
    );
    expect(await deploy({ scope: ["tests/test_f5_priority.py"] })).toBeUndefined();
  });

  it("once the repair is pushed (status repushed) the feature deploy is scoped again", async () => {
    mkdirSync(join(dir, ".tdd", "features", "F5"), { recursive: true });
    writeFileSync(
      join(dir, ".tdd", "features", "F5", "ci-failure.json"),
      JSON.stringify({ version: 1, feature_id: "F5", failed_at: "t", status: "repushed", ci_output: "CI failed" }),
    );
    expect(await deploy({ scope: ["tests/test_f5_priority.py"] })).toBe("tests/test_f5_priority.py");
  });

  it("no resolvable scope => the full suite", async () => {
    expect(await deploy({ storyId: "S2", scope: undefined })).toBeUndefined();
  });

  it("LAKEBASE_CONSORT_STORY_DEPLOY_SCOPE=full opts a story deploy back into the full suite", async () => {
    process.env.LAKEBASE_CONSORT_STORY_DEPLOY_SCOPE = "full";
    expect(await deploy({ storyId: "S2", scope: ["tests/test_f5_priority.py"] })).toBeUndefined();
  });
});

describe("deployToTarget: DEPENDENCE self-heal (a scoped story verify fails, the same verify unscoped passes)", () => {
  // Action Tracker F5/S4: the first feature-scoped story deploy failed T77 ("no meeting with actions found");
  // the e2e test picked up a meeting another feature's test had created instead of seeding its own. It had
  // passed every full-suite run, so the scoped run exposed it. Playwright output carries no pytest node-id,
  // so no other self-heal saw it and it raised straight to the human.
  const TARGETS = [
    "targets:",
    "  localv:",
    "    type: local",
    "    run: echo started",
    "    base_url: http://localhost:8000",
    "    health_path: /",
    "    ready_timeout_seconds: 5",
    "    verify: run-feature-verify",
    "",
  ].join("\n");
  const PW_FAIL =
    "  ✘   6 [chromium] › tests/e2e/imported-actions-intact-medium.spec.ts:29:1 › imported action rows keep a medium priority pill @T77\n" +
    "    Error: no meeting with actions found\n  1 failed\n";

  async function deploy(fullPasses: boolean) {
    writeFileSync(join(dir, "deploy-targets.yaml"), TARGETS);
    mkdirSync(join(dir, ".tdd", "features", "F5", "stories", "S4"), { recursive: true });
    const runs: (string | undefined)[] = [];
    let t = 0;
    await deployToTarget({
      projectDir: dir,
      targetName: "localv",
      featureId: "F5",
      storyId: "S4",
      consortDir: join(dir, ".tdd"),
      startProcess: () => 4242,
      reachable: async () => true,
      featureTestScope: () => ["client/tests/e2e/imported-actions-intact-medium.spec.ts"],
      runVerify: (_cmd, _cwd, env) => {
        runs.push(env?.SFTDD_SCOPE_FILES);
        return env?.SFTDD_SCOPE_FILES ? { passed: false, output: PW_FAIL } : { passed: fullPasses, output: fullPasses ? "ok" : PW_FAIL };
      },
      sleep: async () => {},
      now: () => new Date((t += 1000)),
    });
    return runs;
  }

  it("re-runs ONCE unscoped; a pass there routes the dependence assess (no escalation)", async () => {
    const runs = await deploy(true);
    expect(runs).toEqual(["client/tests/e2e/imported-actions-intact-medium.spec.ts", undefined]);
    const { readDeployVerifyAssessMarker } = await import("../../consort/smells/deploy-verify-assess");
    const m = readDeployVerifyAssessMarker(join(dir, ".tdd"), "F5", "S4");
    expect(m?.kind).toBe("dependence");
    expect(m?.assessed).toBe(false);
    expect(m?.failing_node_ids.join(" ")).toMatch(/imported-actions-intact-medium/);
    const { readEscalations } = await import("../../consort/gates/escalation");
    expect(readEscalations(join(dir, ".tdd")).filter((e) => e.source === "deploy-verify")).toHaveLength(0);
  });

  it("still failing unscoped = a genuine regression: the terminal HIL, no dependence marker", async () => {
    await deploy(false);
    const { readDeployVerifyAssessMarker } = await import("../../consort/smells/deploy-verify-assess");
    expect(readDeployVerifyAssessMarker(join(dir, ".tdd"), "F5", "S4")).toBeFalsy();
    const { readEscalations } = await import("../../consort/gates/escalation");
    expect(readEscalations(join(dir, ".tdd")).some((e) => e.source === "deploy-verify")).toBe(true);
  });
});

describe("deployToTarget: INTEGRATION self-heal (the feature deploy right after a rebase-and-revise)", () => {
  const TARGETS = [
    "targets:",
    "  localv:",
    "    type: local",
    "    run: echo started",
    "    base_url: http://localhost:8000",
    "    health_path: /",
    "    ready_timeout_seconds: 5",
    "    verify: run-feature-verify",
    "",
  ].join("\n");
  const FAIL = " FAIL  tests/components/ActionList.ownerFilter.test.tsx > shows only the selected person's rows @T9\n  1 failed\n";

  async function featureDeploy(integrated: boolean) {
    writeFileSync(join(dir, "deploy-targets.yaml"), TARGETS);
    const fdir = join(dir, ".tdd", "features", "F7");
    mkdirSync(fdir, { recursive: true });
    if (integrated) {
      writeFileSync(join(fdir, "integration.json"), JSON.stringify({ version: 1, feature_id: "F7", parent: "staging", parent_sha: "abc", status: "integrated", at: "t" }));
    }
    let t = 0;
    await deployToTarget({
      projectDir: dir,
      targetName: "localv",
      featureId: "F7",
      consortDir: join(dir, ".tdd"),
      startProcess: () => 4242,
      reachable: async () => true,
      runVerify: () => ({ passed: false, output: FAIL }),
      sleep: async () => {},
      now: () => new Date((t += 1000)),
    });
  }

  it("a failed feature deploy right after integration routes the integration assess (no escalation)", async () => {
    await featureDeploy(true);
    const { readDeployVerifyAssessMarker } = await import("../../consort/smells/deploy-verify-assess");
    const m = readDeployVerifyAssessMarker(join(dir, ".tdd"), "F7", undefined);
    expect(m?.kind).toBe("integration");
    expect(m?.failing_node_ids.join(" ")).toMatch(/ownerFilter/);
    const { readEscalations } = await import("../../consort/gates/escalation");
    expect(readEscalations(join(dir, ".tdd")).filter((e) => e.source === "deploy-verify")).toHaveLength(0);
  });

  it("without an integration the same failure stays the terminal HIL", async () => {
    await featureDeploy(false);
    const { readEscalations } = await import("../../consort/gates/escalation");
    expect(readEscalations(join(dir, ".tdd")).some((e) => e.source === "deploy-verify")).toBe(true);
  });
});

describe("deployToTarget: TEST-DESIGN self-heal (a genuine feature-deploy failure in a test this feature authored)", () => {
  // The action-tracker F1 feature deploy: open-meeting-departed-owner.spec.ts located an "imported" meeting the
  // verify DB never holds and failed on a correct app; no route matched, so the sprint halted at the HIL.
  const TARGETS = [
    "targets:",
    "  localv:",
    "    type: local",
    "    run: echo started",
    "    base_url: http://localhost:8000",
    "    health_path: /",
    "    ready_timeout_seconds: 5",
    "    verify: run-feature-verify",
    "",
  ].join("\n");
  const FAIL = "  \u2718  10 [chromium] \u203a tests/e2e/open-meeting-departed-owner.spec.ts:4:1 \u203a a seeded action shows its stored owner name @T63\n  1 failed\n";

  async function featureDeploy(ownFiles: string[]) {
    writeFileSync(join(dir, "deploy-targets.yaml"), TARGETS);
    mkdirSync(join(dir, ".tdd", "features", "F1"), { recursive: true });
    let t = 0;
    await deployToTarget({
      projectDir: dir,
      targetName: "localv",
      featureId: "F1",
      consortDir: join(dir, ".tdd"),
      startProcess: () => 4242,
      reachable: async () => true,
      runVerify: () => ({ passed: false, output: FAIL }),
      featureTestScope: () => ownFiles,
      sleep: async () => {},
      now: () => new Date((t += 1000)),
    });
  }

  it("routes the Navigator test-design assess (no escalation) when the failing test is this feature's", async () => {
    await featureDeploy(["client/tests/e2e/open-meeting-departed-owner.spec.ts"]);
    const { readDeployVerifyAssessMarker } = await import("../../consort/smells/deploy-verify-assess");
    const m = readDeployVerifyAssessMarker(join(dir, ".tdd"), "F1", undefined);
    expect(m?.kind).toBe("test-design");
    expect(m?.failing_node_ids.join(" ")).toMatch(/open-meeting-departed-owner/);
    const { readEscalations } = await import("../../consort/gates/escalation");
    expect(readEscalations(join(dir, ".tdd")).filter((e) => e.source === "deploy-verify")).toHaveLength(0);
  });

  it("a failure in a test this feature did NOT author stays the terminal HIL", async () => {
    await featureDeploy(["client/tests/e2e/create-meeting.spec.ts"]);
    const { readEscalations } = await import("../../consort/gates/escalation");
    expect(readEscalations(join(dir, ".tdd")).some((e) => e.source === "deploy-verify")).toBe(true);
  });
});
