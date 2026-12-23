// A serial sprint registers each feature as a SHARED-corpus lane (recordDir = the main .consort). The tests
// lightbox asks /api/story-tests with `lane=<feature>`; reading that lane as a replay mirror looked under
// recorded-artifacts/ and returned no items, so a story with 32 authored tests showed "No tests authored"
// (StockFlow on the released 0.4.61 kit).
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { GET } from "./route";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.CONSORT_PROJECT_DIR;
});

function project(): string {
  const proj = mkdtempSync(join(tmpdir(), "story-tests-shared-"));
  made.push(proj);
  const story = join(proj, ".consort", "features", "F1-stock-visibility", "stories", "S1-file-stock-record");
  mkdirSync(story, { recursive: true });
  writeFileSync(
    join(story, "test-list-per-story.json"),
    JSON.stringify({ items: [{ id: "T1", ac_id: "AC1", kind: "fitness", status: "green", description: "d" }] }),
  );
  mkdirSync(join(proj, ".consort", "parallel"), { recursive: true });
  writeFileSync(
    join(proj, ".consort", "parallel", "lanes.json"),
    JSON.stringify({
      phase: "sprint",
      cap: 1,
      lanes: [{ featureId: "F1-stock-visibility", status: "running", recordDir: join(proj, ".consort"), sharedCorpus: true }],
    }),
  );
  writeFileSync(join(proj, ".consort", "agent-log.jsonl"), "");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: proj });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "seed");
  process.env.CONSORT_PROJECT_DIR = proj;
  return proj;
}

const get = (q: string) => GET(new NextRequest(`http://localhost/api/story-tests?${q}`)).then((r) => r.json());

describe("/api/story-tests for a shared-corpus lane", () => {
  it("returns the story's tests with lane=<feature> exactly as without it", async () => {
    project();
    const base = "feature=F1-stock-visibility&story=S1-file-stock-record&mode=live";
    const withoutLane = await get(base);
    const withLane = await get(`${base}&lane=F1-stock-visibility`);
    expect(withoutLane.items.map((i: { id: string }) => i.id)).toEqual(["T1"]);
    expect(withLane.items).toEqual(withoutLane.items);
  });
});
