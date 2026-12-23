// The parallel multi-lane fold: per-lane corpus folding at a shared WALL-CLOCK playhead, the data
// behind the N-swimlane view. Uses the vendored agent-log fixture as a lane corpus.

import { afterEach, describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, copyFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildParallelView, foldLaneAt, laneTurnSource } from "./parallel";
import { ReplaySource } from "./sources/replay";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE_LOG = join(here, "__fixtures__", "stockflow-rerecord-agent-log.jsonl");
const FIXTURE_TURNS = join(here, "__fixtures__", "stockflow-rerecord-turns-index.json");
// The fixture's event span (see head/tail of the log).
const FIRST_MS = Date.parse("2026-08-01T02:50:33.000Z");
const LAST_MS = Date.parse("2026-08-01T08:53:14.838Z");

const saved = process.env.CONSORT_PROJECT_DIR;
const made: string[] = [];
afterEach(() => {
  if (saved === undefined) delete process.env.CONSORT_PROJECT_DIR;
  else process.env.CONSORT_PROJECT_DIR = saved;
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A temp project with a `.consort/parallel/lanes.json` + each lane's corpus populated from the fixture. */
function projectWithLanes(featureIds: string[]): string {
  const proj = mkdtempSync(join(tmpdir(), "parallel-view-"));
  made.push(proj);
  mkdirSync(join(proj, ".consort", "parallel"), { recursive: true });
  const lanes = featureIds.map((featureId) => {
    const recordDir = join(proj, ".consort", "lanes", featureId.toLowerCase());
    mkdirSync(join(recordDir, "turns"), { recursive: true });
    copyFileSync(FIXTURE_LOG, join(recordDir, "agent-log.jsonl"));
    copyFileSync(FIXTURE_TURNS, join(recordDir, "turns", "index.json"));
    return { featureId, status: "running", recordDir };
  });
  writeFileSync(
    join(proj, ".consort", "parallel", "lanes.json"),
    JSON.stringify({ startedAt: "2026-08-01T02:50:00.000Z", phase: "build", cap: 3, lanes }),
  );
  process.env.CONSORT_PROJECT_DIR = proj;
  return proj;
}

describe("buildParallelView — a SHARED corpus (headless serial sprint: every feature in the main worktree)", () => {
  // A proxy serial sprint records EVERY feature into the main .consort, so a FINISHED feature has no
  // lane mirror. Its lane points at the shared corpus (sharedCorpus) and is folded PINNED to its own
  // feature, so it keeps its full timeline instead of "turn timeline not retained". The fixture is a
  // real two-feature corpus (F1-stock-visibility then F6-split-tracking-code).
  it("folds each lane pinned to its own feature, with that feature's own time range", () => {
    const proj = mkdtempSync(join(tmpdir(), "parallel-shared-"));
    made.push(proj);
    const corpus = join(proj, ".consort");
    mkdirSync(join(corpus, "turns"), { recursive: true });
    mkdirSync(join(corpus, "parallel"), { recursive: true });
    copyFileSync(FIXTURE_LOG, join(corpus, "agent-log.jsonl"));
    copyFileSync(FIXTURE_TURNS, join(corpus, "turns", "index.json"));
    writeFileSync(
      join(corpus, "parallel", "lanes.json"),
      JSON.stringify({
        startedAt: "2026-08-01T02:50:00.000Z",
        phase: "sprint",
        cap: 1,
        lanes: [
          { featureId: "F1-stock-visibility", status: "ok", recordDir: corpus, sharedCorpus: true },
          { featureId: "F6-split-tracking-code", status: "running", recordDir: corpus, sharedCorpus: true },
        ],
      }),
    );
    process.env.CONSORT_PROJECT_DIR = proj;
    const v = buildParallelView(null);
    const [f1, f6] = v.lanes;
    // Both lanes are foldable (NOT the "timeline not retained" unavailable state)...
    expect(f1.available).toBe(true);
    expect(f6.available).toBe(true);
    // ...each pinned to its OWN feature, not the corpus's latest one.
    expect(f1.state?.feature).toBe("F1-stock-visibility");
    expect(f6.state?.feature).toBe("F6-split-tracking-code");
    // ...and each lane's range is its own feature's events (F1 starts before F6 in this corpus).
    expect(f1.firstTs && f6.firstTs && Date.parse(f1.firstTs) < Date.parse(f6.firstTs)).toBe(true);
  });
});

describe("buildParallelView — the N-swimlane data", () => {
  it("returns an EMPTY planning view (never null) when no manifest yet — ONE board, no serial/parallel fork", () => {
    const proj = mkdtempSync(join(tmpdir(), "parallel-none-"));
    made.push(proj);
    process.env.CONSORT_PROJECT_DIR = proj;
    // No fan-out manifest (planning, or before a lane is cut) is still ONE board: an empty view with no
    // feature rows, so SprintTracks renders the planning pills — not a separate serial board (null).
    const v = buildParallelView(null);
    expect(v).not.toBeNull();
    expect(v.phase).toBe("planning");
    expect(v.lanes).toEqual([]);
  });

  it("folds EVERY committed lane and carries phase/cap + the union timeline", () => {
    projectWithLanes(["F2-stock-adjustment", "F3-inbound-receipt"]);
    const view = buildParallelView(null)!;
    expect(view.phase).toBe("build");
    expect(view.cap).toBe(3);
    expect(view.lanes.map((l) => l.featureId)).toEqual(["F2-stock-adjustment", "F3-inbound-receipt"]);
    expect(view.lanes.every((l) => l.available && l.state !== null)).toBe(true);
    // the shared transport range spans the lanes' events
    expect(Date.parse(view.union.startTs!)).toBe(FIRST_MS);
    expect(Date.parse(view.union.endTs!)).toBe(LAST_MS);
  });

  it("the SHARED wall-clock playhead folds each lane to that instant — earlier t shows fewer steps", () => {
    projectWithLanes(["F2-stock-adjustment"]);
    const live = buildParallelView(null)!.lanes[0].state!;
    const early = buildParallelView(FIRST_MS + 60_000)!.lanes[0].state!; // 1 min into the run
    // same corpus, earlier playhead ⇒ strictly fewer events folded (the scrub actually moves)
    expect(early.atEventIndex).toBeLessThan(live.atEventIndex);
    expect(early.atEventIndex).toBeGreaterThan(0);
  });
});

describe("foldLaneAt — a lane with no corpus yet", () => {
  it("reports available:false before the lane's first turn lands (no agent-log/turns)", () => {
    const proj = mkdtempSync(join(tmpdir(), "parallel-empty-"));
    made.push(proj);
    const recordDir = join(proj, ".consort", "lanes", "f2");
    mkdirSync(recordDir, { recursive: true });
    const lane = foldLaneAt(recordDir, "F2-stock-adjustment", "pending", null);
    expect(lane.available).toBe(false);
    expect(lane.state).toBeNull();
  });
});

describe("laneTurnSource: a shared-corpus lane reads turns from the main source", () => {
  // The action-tracker serial sprint registers F1 as a sharedCorpus lane whose recordDir is the main
  // `.consort`. Opening its turns as a mirror made every produced file read "(not captured)".
  it("shared lane -> main source; real lane -> its mirror; no lane -> main", () => {
    const proj = mkdtempSync(join(tmpdir(), "lane-turn-src-"));
    made.push(proj);
    mkdirSync(join(proj, ".consort", "parallel"), { recursive: true });
    writeFileSync(
      join(proj, ".consort", "parallel", "lanes.json"),
      JSON.stringify({
        phase: "sprint",
        lanes: [
          { featureId: "F1", status: "running", recordDir: join(proj, ".consort"), sharedCorpus: true },
          { featureId: "F2", status: "running", recordDir: join(proj, ".consort", "lanes", "f2") },
        ],
      }),
    );
    process.env.CONSORT_PROJECT_DIR = proj;
    const main = { mode: "live" };
    expect(laneTurnSource("F1", main)).toBe(main);
    expect(laneTurnSource(null, main)).toBe(main);
    expect(laneTurnSource("F9", main)).toBe(main);
    expect(laneTurnSource("F2", main)).toBeInstanceOf(ReplaySource);
  });
});
