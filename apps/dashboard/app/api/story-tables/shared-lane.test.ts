// A serial sprint's lanes are SHARED-corpus (recordDir = the main .consort). The tables panel asks
// /api/story-tables with `lane=<feature>`; splitting a shared lane's roots looked for the db-design and the
// captures under recorded-artifacts/ and returned "no db-design.json", so "tables as of" showed no records
// (StockFlow on the released 0.4.61 kit). Fixture lines are the real StockFlow shapes.
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { GET } from "./route";

const F = "F1-stock-visibility";
const S = "S1-file-stock-record";
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.CONSORT_PROJECT_DIR;
});

function project(): void {
  const proj = mkdtempSync(join(tmpdir(), "story-tables-shared-"));
  made.push(proj);
  const c = join(proj, ".consort");
  mkdirSync(join(c, "features", F), { recursive: true });
  mkdirSync(join(c, "parallel"), { recursive: true });
  writeFileSync(
    join(c, "features", F, "db-design.json"),
    JSON.stringify({ feature_id: F, tables: [{ name: "stock_records", columns: [{ name: "id" }, { name: "sku" }] }] }),
  );
  const ts = "2026-12-23T05:48:55.815968+00:00";
  writeFileSync(
    join(c, "table-snapshots.jsonl"),
    JSON.stringify({ ts, test_id: "T12", table: "stock_records", rows: [{ id: 1, sku: "S-1" }], row_count: 1, feature_id: F, story_id: S }) + "\n",
  );
  writeFileSync(
    join(c, "agent-log.jsonl"),
    JSON.stringify({ timestamp: ts, level: "info", role: "driver", event: "test.result", message: "TEST T12 green", metadata: { feature_id: F, test_id: "T12", status: "green", story_id: S } }) + "\n",
  );
  writeFileSync(
    join(c, "parallel", "lanes.json"),
    JSON.stringify({ phase: "sprint", cap: 1, lanes: [{ featureId: F, status: "running", recordDir: c, sharedCorpus: true }] }),
  );
  process.env.CONSORT_PROJECT_DIR = proj;
}

const get = (q: string) => GET(new NextRequest(`http://localhost/api/story-tables?${q}`)).then((r) => r.json());

describe("/api/story-tables for a shared-corpus lane", () => {
  it("returns the test's table records with lane=<feature> exactly as without it", async () => {
    project();
    const base = `feature=${F}&story=${S}&testId=T12`;
    const withoutLane = await get(base);
    const withLane = await get(`${base}&lane=${F}`);
    expect(withoutLane.available).toBe(true);
    expect(withoutLane.tables.length).toBe(1);
    expect(withLane).toEqual(withoutLane);
  });
});
