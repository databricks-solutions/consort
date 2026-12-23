// CI is the feature's ONE full-regression gate: the local feature deploy verifies only the feature's own
// tests. A failed CI run therefore routes into the deploy verify's self-heal instead of halting: record it,
// re-run the FULL suite locally so the routes classify + repair it, re-verify the repair once, push it, and
// wait on CI again. A failure the full local suite does not reproduce, one no route repairs, or a second CI
// failure after the push, raises to the HIL.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ciFailureForcesFullSuite,
  decideCiGate,
  readCiFailure,
  setCiFailureStatus,
  WAIT_CI_FAILED,
} from "../../consort/deploy/ci-failure";
import { nextCiFailureAction, nextTransition, type DeployState } from "../../consort/orchestrator/drive/orchestrator-drive";
import { commandsForAction, type DriveEffectsConfig } from "../../consort/orchestrator/drive/orchestrator-effects";

let tdd: string;
beforeEach(() => {
  tdd = mkdtempSync(join(tmpdir(), "ci-failure-"));
});
afterEach(() => rmSync(tdd, { recursive: true, force: true }));

const F = "F5-priority";
const deploy = (o: Partial<DeployState> = {}): DeployState => ({ deployed: true, gateApproved: true, verifyPassed: true, ...o });

describe("decideCiGate", () => {
  it("passes every non-failure wait-ci outcome through unchanged (green, timeout, no runner)", () => {
    for (const code of [0, 2, 4, 5]) expect(decideCiGate(tdd, F, code, "")).toEqual({ exit: code });
    expect(readCiFailure(tdd, F)).toBeUndefined();
  });

  it("a FIRST CI failure is recorded and routed (exit 0); the full local re-verify is next", () => {
    const d = decideCiGate(tdd, F, WAIT_CI_FAILED, "CI failed for PR u. Failed checks: ci-pr-branch (FAILURE).");
    expect(d.exit).toBe(0);
    expect(readCiFailure(tdd, F)).toMatchObject({ status: "reverify", ci_output: expect.stringMatching(/ci-pr-branch/) });
    expect(ciFailureForcesFullSuite(tdd, F)).toBe(true);
  });

  it("a CI failure after the repair was pushed exits 3 (the HIL)", () => {
    decideCiGate(tdd, F, WAIT_CI_FAILED, "first");
    setCiFailureStatus(tdd, F, "repushed");
    expect(ciFailureForcesFullSuite(tdd, F)).toBe(false);
    expect(decideCiGate(tdd, F, WAIT_CI_FAILED, "second").exit).toBe(WAIT_CI_FAILED);
  });
});

describe("nextCiFailureAction: the bounded reproduce -> heal -> re-verify -> push path", () => {
  it("reproduces first, with the full suite", () => {
    expect(nextCiFailureAction("reverify", deploy()).kind).toBe("ci-failure-reverify");
  });

  it("a reproduced failure a route classified runs the heal turns", () => {
    expect(nextCiFailureAction("verified", deploy({ verifyPassed: false, verifyAssessEligible: true }))).toMatchObject({
      kind: "deploy-verify-heal",
      role: "navigator",
    });
    expect(nextCiFailureAction("verified", deploy({ verifyPassed: false, verifyRefactorPending: true }))).toMatchObject({
      kind: "deploy-verify-heal",
      role: "driver",
    });
  });

  it("after the heal, re-verifies the repair with the full suite once", () => {
    expect(nextCiFailureAction("verified", deploy({ verifyPassed: false, verifyHealRefactored: true })).kind).toBe(
      "ci-failure-reverify",
    );
  });

  it("the repair passes the full suite: push it", () => {
    expect(nextCiFailureAction("redeployed", deploy({ verifyPassed: true })).kind).toBe("ci-repush");
  });

  it("CI failed but the full suite passes locally: a CI-only failure needs a human", () => {
    const a = nextCiFailureAction("verified", deploy({ verifyPassed: true }));
    expect(a).toMatchObject({ kind: "raise-to-hil", source: "ci-failed" });
    expect((a as { reason: string }).reason).toMatch(/passes locally/);
  });

  it("no route repairs it (or the repair still fails): a human", () => {
    expect(nextCiFailureAction("verified", deploy({ verifyPassed: false })).kind).toBe("raise-to-hil");
    expect(nextCiFailureAction("redeployed", deploy({ verifyPassed: false })).kind).toBe("raise-to-hil");
  });
});

describe("promote derivation", () => {
  const promoteState = (ciFailure?: "reverify" | "verified" | "redeployed" | "repushed") =>
    ({
      phase: "promote",
      deploy: deploy(),
      promote: { prReady: true, ciGreen: false, prApproved: false, merged: false, ...(ciFailure ? { ciFailure } : {}) },
    }) as unknown as Parameters<typeof nextTransition>[0];

  it("waits on CI with no failure recorded, and again once the repair is pushed", () => {
    expect(nextTransition(promoteState()).kind).toBe("wait-ci");
    expect(nextTransition(promoteState("repushed")).kind).toBe("wait-ci");
  });

  it("routes a recorded CI failure instead of waiting", () => {
    expect(nextTransition(promoteState("reverify")).kind).toBe("ci-failure-reverify");
  });
});

describe("effects", () => {
  const cfg = (): DriveEffectsConfig =>
    ({ featureId: F, consortDir: tdd, projectDir: tdd, modelForRole: () => "sonnet" }) as unknown as DriveEffectsConfig;

  it("wait-ci runs the CI gate, not the bare substrate wait", () => {
    const cmds = commandsForAction({ kind: "wait-ci" }, cfg());
    expect(cmds).toEqual([expect.objectContaining({ kind: "cli", bin: "consort-ci-gate", args: expect.arrayContaining(["wait"]) })]);
  });

  it("ci-failure-reverify advances the marker and re-runs the feature deploy", () => {
    decideCiGate(tdd, F, WAIT_CI_FAILED, "x");
    const cmds = commandsForAction({ kind: "ci-failure-reverify" }, cfg());
    expect(readCiFailure(tdd, F)?.status).toBe("verified");
    expect(cmds.some((c) => c.kind === "cli" && c.bin === "consort-deploy" && c.args.includes("--gate"))).toBe(true);
    commandsForAction({ kind: "ci-failure-reverify" }, cfg());
    expect(readCiFailure(tdd, F)?.status).toBe("redeployed");
  });

  it("ci-repush commits the tracked repair, then pushes it", () => {
    const cmds = commandsForAction({ kind: "ci-repush" }, cfg());
    expect(cmds.map((c) => (c.kind === "cli" ? `${c.bin} ${c.args[0]}` : c.kind))).toEqual([
      "consort-pipeline commit-ledger",
      "consort-ci-gate repush",
    ]);
  });
});
