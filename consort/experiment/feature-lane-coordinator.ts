// Parallel feature build lanes — the COORDINATOR.
//
// Fans multiple features out at the feature level. Each feature runs in its own
// isolated lane: a git worktree checked out to the feature branch, a COW Lakebase
// branch forked off the parent (staging/main/etc.), and its own `.consort`/`turns`/
// `workflow-state`.
//
// The runner is injected so tests stay hermetic (no real Lakebase/git/subprocess).

import { runExperimentsInParallel } from "./parallel-runner.js";

export interface FeatureLaneSpec {
  /** Feature id (unique worktree/branch token). */
  featureId: string;
  /** Feature git branch name (e.g. `feature-<id>`). */
  featureBranch: string;
}

export interface FeatureLaneOutcome {
  featureId: string;
  ok: boolean;
  error?: string;
}

export interface RunFeatureLanesArgs {
  /** Feature lane specifications (id + branch name). */
  features: FeatureLaneSpec[];
  /** Max in-flight lanes (default 2). */
  cap?: number;
  /** Async runner for one feature. Errors are caught and reported. The injected
   *  function handles lane provisioning (withFeatureLane) + the drive subprocess. */
  driveInLane: (spec: FeatureLaneSpec) => Promise<void>;
  /** Halt the schedule on the first feature failure instead of running the rest.
   *  Set by a SERIAL (cap 1) sprint so an errored feature STOPS the sprint and
   *  raises to HITL, never advancing to the next feature. Default false (a
   *  parallel fan-out stays failure-isolated). */
  stopOnFailure?: boolean;
}

export interface RunFeatureLanesResult {
  results: FeatureLaneOutcome[];
  peakInFlight: number;
  durationMs: number;
}

/**
 * Execute the feature-lane schedule: run each feature concurrently in its own
 * isolated lane (via driveInLane), bounded by concurrency cap, failure-isolated.
 * A feature failure is recorded (ok:false) and does NOT abort the other features.
 */
export async function runFeatureLanes(args: RunFeatureLanesArgs): Promise<RunFeatureLanesResult> {
  const cap = args.cap ?? 2;
  if (cap < 1) {
    throw new Error(`runFeatureLanes: cap must be >= 1 (got ${cap})`);
  }

  const start = Date.now();
  const specByFeatureId = new Map(args.features.map((f) => [f.featureId, f]));
  const experiments = args.features.map((f) => ({ slug: f.featureId }));

  const race = await runExperimentsInParallel<void>({
    experiments,
    concurrency: cap,
    stopOnFailure: args.stopOnFailure,
    runner: async (input) => {
      const spec = specByFeatureId.get(input.slug);
      if (!spec) throw new Error(`feature spec not found for ${input.slug}`);
      await args.driveInLane(spec);
    },
  });

  const results = race.results.map((r) => ({
    featureId: r.slug,
    ok: r.status === "succeeded",
    error: r.status === "failed" ? r.error.message : undefined,
  }));

  return {
    results,
    peakInFlight: race.peak_in_flight,
    durationMs: Date.now() - start,
  };
}
