// ci-failure: CI is the feature's ONE full-regression gate. The local feature deploy verifies only the
// feature's own test files (the working-software check); the PR's CI runs the whole cross-feature suite.
// So a cross-feature break first shows as a failed CI run. The kit does not raise that straight to a human:
// it records this marker and re-runs the FULL suite locally once, so the deploy verify's self-heal routes
// (contamination, supersession, test-smell, integration, test-design) classify and repair it, then
// re-pushes and waits on CI again.
//
// The marker's status walks one bounded path:
//   reverify    CI failed; the full local re-verify has not run yet
//   verified    the full local re-verify ran (a heal may follow it)
//   redeployed  the full local re-verify ran again after the heal
//   repushed    the repair was pushed; CI is being waited on again
// A second CI failure after `repushed`, a CI failure the full local suite does not reproduce, or a
// failure no route repairs, raises to the HIL.

import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { featureResolved } from "../config/consort-paths.js";

export type CiFailureStatus = "reverify" | "verified" | "redeployed" | "repushed";

export interface CiFailureMarker {
  version: 1;
  feature_id: string;
  failed_at: string;
  status: CiFailureStatus;
  /** The failed wait-ci output (bounded tail): the PR url + failed check names. */
  ci_output: string;
}

export function ciFailureJson(consortDir: string, featureId: string): string {
  return join(featureResolved(consortDir, featureId), "ci-failure.json");
}

export function readCiFailure(consortDir: string, featureId: string): CiFailureMarker | undefined {
  try {
    return JSON.parse(fs.readFileSync(ciFailureJson(consortDir, featureId), "utf8")) as CiFailureMarker;
  } catch {
    return undefined;
  }
}

function writeCiFailure(consortDir: string, m: CiFailureMarker): void {
  const file = ciFailureJson(consortDir, m.feature_id);
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + "\n");
}

/** Record a failed CI run. "routed" = the first failure: the full local re-verify runs next.
 *  "exhausted" = CI failed again after the repair was pushed: the one attempt is spent (raise to HIL). */
export function recordCiFailure(
  consortDir: string,
  featureId: string,
  ciOutput: string,
  now: () => Date = () => new Date(),
): "routed" | "exhausted" {
  const prior = readCiFailure(consortDir, featureId);
  if (prior) return "exhausted";
  writeCiFailure(consortDir, {
    version: 1,
    feature_id: featureId,
    failed_at: now().toISOString(),
    status: "reverify",
    ci_output: ciOutput.slice(-4000),
  });
  return "routed";
}

export function setCiFailureStatus(consortDir: string, featureId: string, status: CiFailureStatus): void {
  const m = readCiFailure(consortDir, featureId);
  if (m) writeCiFailure(consortDir, { ...m, status });
}

/** The local feature deploy runs the FULL suite while a CI failure is being reproduced and repaired. */
export function ciFailureForcesFullSuite(consortDir: string, featureId: string): boolean {
  const s = readCiFailure(consortDir, featureId)?.status;
  return s !== undefined && s !== "repushed";
}

/** wait-ci's "CI failed" exit code (state unchanged; re-push fixes + re-run). */
export const WAIT_CI_FAILED = 3;

/** The CI gate's decision for one wait-ci outcome. A first CI failure is recorded and routed (exit 0, the
 *  drive reproduces it locally); a failure after the repair was pushed exits WAIT_CI_FAILED (the HIL);
 *  every other outcome (green, timeout, no runner, conflict) passes wait-ci's exit code through. */
export function decideCiGate(
  consortDir: string,
  featureId: string,
  waitCode: number,
  waitOutput: string,
  now: () => Date = () => new Date(),
): { exit: number; message?: string } {
  if (waitCode !== WAIT_CI_FAILED) return { exit: waitCode };
  if (recordCiFailure(consortDir, featureId, waitOutput, now) === "routed") {
    return {
      exit: 0,
      message:
        `consort: CI failed for ${featureId}; re-running the FULL suite locally to classify it ` +
        `(features/${featureId}/ci-failure.json), then the self-heal routes repair it and the drive re-pushes.`,
    };
  }
  return {
    exit: WAIT_CI_FAILED,
    message: `consort: CI failed again for ${featureId} after the repair was pushed; raising to the HIL.`,
  };
}
