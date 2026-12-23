// The build lane's bounded spec-defect go-back (consort/experiment/spec-defect-reopen.ts): when the
// Navigator assesses a GREEN failure as a SPEC-DEFECT, the drive commits the experiment's pending code,
// checks out the feature branch, tears the experiment down, and reopens the story from the role the
// Navigator named, carrying its on-disk remedy as the re-author brief. Each reopen is counted so the
// drive raises once the cap is reached (the F1/S3 T65/T66 "component test searches ambient data with
// no write API" class, which stopped the autonomous sprint at a HIL).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  reopenStoryForSpecDefect,
  specDefectReopenCount,
  specDefectDesignRole,
} from "../../consort/experiment/spec-defect-reopen";
import { handbackFile } from "../../consort/config/consort-paths";
import { parseExperimentArgs, validateExperimentArgs } from "../../consort/experiment/experiment-args";
import type { ExperimentBranchOps } from "../../consort/experiment/experiment-lifecycle";

const F = "F1-meetings";
const S = "S3-open-meeting-actions";
let tdd: string;
beforeEach(() => {
  tdd = mkdtempSync(join(tmpdir(), "spec-defect-reopen-"));
  const write = (rel: string, body: unknown) => {
    const p = join(tdd, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify(body));
  };
  write(`features/${F}/stories/${S}/story.json`, { id: S, acs: ["AC1-open-shows-meeting-actions"] });
  write(`features/${F}/stories/${S}/acs/AC1-open-shows-meeting-actions.json`, { id: "AC1-open-shows-meeting-actions", layer: "E2E" });
  write(`features/${F}/stories/${S}/test-list-per-story.json`, { items: [] });
  write(`features/${F}/stories/${S}/reflect-verdict.json`, { version: 1, passed: true, findings: [] });
  write(`features/${F}/pipeline.json`, {
    version: 1,
    feature_id: F,
    stories: { [S]: { status: "building", gate: { status: "approved", history: [] }, experiment: { status: "active", slug: "exp1", branch: "experiment-s3" } } },
    build_queue: [],
    build_active: S,
  });
  write(`cycles/${F}/${S}/AC1-open-shows-meeting-actions/regression-assessment.json`, {
    diagnosis: "T65/T66 search ambient /api/meetings for action_items that no migration seeds",
    specDefect: { fromRole: "test-strategist", reason: "T65/T66 must own their state: supply per-run action rows as props" },
  });
});
afterEach(() => rmSync(tdd, { recursive: true, force: true }));

function fakes() {
  const calls: string[] = [];
  const ops: ExperimentBranchOps = {
    gitMerge: async () => void calls.push("merge"),
    runMigrations: async () => void calls.push("migrate"),
    teardown: async (a) => void calls.push(`teardown:${a.experimentSlug}`),
  };
  return {
    calls,
    deps: {
      ops,
      commitCode: async () => void calls.push("commit"),
      checkout: (_dir: string, branch: string): void | Promise<void> => void calls.push(`checkout:${branch}`),
      now: () => new Date("2026-12-18T00:00:00Z"),
    },
  };
}
const args = () => ({
  consortDir: tdd,
  projectDir: tdd,
  featureId: F,
  storyId: S,
  experimentSlug: "exp1",
  instance: "action-tracker",
  featureBranch: "feature-f1-meetings",
  fromRole: "test-strategist",
});

describe("reopenStoryForSpecDefect", () => {
  it("commits, checks out the feature branch, tears down, then reopens from the named role", async () => {
    const { calls, deps } = fakes();
    const r = await reopenStoryForSpecDefect(args(), deps);
    expect(calls).toEqual(["commit", "checkout:feature-f1-meetings", "teardown:exp1"]);
    expect(r.role).toBe("test-strategist");
    expect(existsSync(join(tdd, `features/${F}/stories/${S}/test-list-per-story.json`))).toBe(false);
    const pl = JSON.parse(readFileSync(join(tdd, `features/${F}/pipeline.json`), "utf8")) as { stories: Record<string, { status: string }> };
    expect(pl.stories[S].status).toBe("designing");
  });

  it("re-pairs .env on the feature branch BEFORE the experiment branch is torn down (awaited)", async () => {
    // Action Tracker F5/S4: a bare git checkout left .env on the experiment branch the teardown then deleted,
    // and the lane's next build died "branch id not found" in its pre-build migrate.
    const { calls, deps } = fakes();
    deps.checkout = async (_dir: string, branch: string) => {
      await new Promise((r) => setTimeout(r, 5));
      calls.push(`checkout+env:${branch}`);
    };
    await reopenStoryForSpecDefect(args(), deps);
    expect(calls).toEqual(["commit", "checkout+env:feature-f1-meetings", "teardown:exp1"]);
  });

  it("delivers the Navigator's on-disk remedy to the re-authoring role", async () => {
    await reopenStoryForSpecDefect(args(), fakes().deps);
    const brief = readFileSync(handbackFile(tdd, F, "test-strategist", S), "utf8");
    expect(brief).toContain("must own their state");
  });

  it("counts each reopen so the drive can bound the loop", async () => {
    expect(specDefectReopenCount(tdd, F, S)).toBe(0);
    const r = await reopenStoryForSpecDefect(args(), fakes().deps);
    expect(r.count).toBe(1);
    expect(specDefectReopenCount(tdd, F, S)).toBe(1);
  });

  it("an unknown or missing fromRole re-authors from the test-strategist (the test-list owner)", () => {
    expect(specDefectDesignRole(undefined)).toBe("test-strategist");
    expect(specDefectDesignRole("driver")).toBe("test-strategist");
    expect(specDefectDesignRole("architect-reviewer")).toBe("architect-reviewer");
  });
});

describe("consort-experiment reopen argument contract", () => {
  it("needs --feature-branch; --from is optional", () => {
    const base = ["reopen", "--feature", F, "--story", S, "--slug", "exp1", "--instance", "i"];
    expect(validateExperimentArgs(parseExperimentArgs(base))).toMatch(/--feature-branch/);
    const ok = parseExperimentArgs([...base, "--feature-branch", "feature-f1-meetings", "--from", "dba"]);
    expect(validateExperimentArgs(ok)).toBeNull();
    expect(ok.fromRole).toBe("dba");
  });
});
