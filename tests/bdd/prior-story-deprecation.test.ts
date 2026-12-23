// Evolutionary design for a downstream finding (Action Tracker F2/S2): the Navigator's spec-defect named S1's
// T23 (client/tests/e2e/add-action.spec.ts relied on people nothing creates). Reopening S2 could never fix S1's
// test, and accepted work is never unwound. The kit deprecates the prior test in favour of the current story
// (flagged superseded, so the green-superseded route retires it), notes it on the ledger, and carries the
// finding forward for the next propose.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { priorAcceptedStoryTests, deprecatePriorStoryTests, carryForwardMd } from "../../consort/smells/prior-story-deprecation";
import { supersededTestsJson } from "../../consort/smells/supersession";

const F = "F2-action-items";
let tdd: string;
function w(rel: string, body: unknown) {
  const p = join(tdd, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(body));
}
beforeEach(() => {
  tdd = mkdtempSync(join(tmpdir(), "prior-dep-"));
  w(`features/${F}/stories/S1-add-action/acs/AC2-appears.json`, { id: "AC2-appears", layer: "E2E" });
  w(`features/${F}/stories/S2-refuse/acs/AC2-inline-error.json`, { id: "AC2-inline-error", layer: "E2E" });
  w(`features/${F}/test-list.json`, {
    feature_id: F,
    items: [
      { id: "T23", kind: "client", ac_id: "AC2-appears", scenario_file: "client/tests/e2e/add-action.spec.ts", description: "d", status: "green" },
      { id: "T49", kind: "client", ac_id: "AC2-inline-error", scenario_file: "client/tests/e2e/refuse-missing-owner.spec.ts", description: "d", status: "pending" },
    ],
  });
  w(`features/${F}/pipeline.json`, { version: 1, feature_id: F, stories: { "S1-add-action": { status: "done" }, "S2-refuse": { status: "building" } } });
});
afterEach(() => rmSync(tdd, { recursive: true, force: true }));

const finding = "T23 (client/tests/e2e/add-action.spec.ts, story S1) relies on people no endpoint creates";

describe("priorAcceptedStoryTests", () => {
  it("attributes a named test to its ACCEPTED story", () => {
    expect(priorAcceptedStoryTests(tdd, F, "S2-refuse", finding)).toEqual({
      tests: ["client/tests/e2e/add-action.spec.ts"],
      itemIds: ["T23"],
      stories: ["S1-add-action"],
    });
  });

  it("returns null for the CURRENT story's own test (the reopen route owns it)", () => {
    expect(priorAcceptedStoryTests(tdd, F, "S2-refuse", "refuse-missing-owner.spec.ts is unsatisfiable")).toBeNull();
  });

  it("returns null when the owning story is not yet accepted", () => {
    w(`features/${F}/pipeline.json`, { version: 1, feature_id: F, stories: { "S1-add-action": { status: "building" }, "S2-refuse": { status: "building" } } });
    expect(priorAcceptedStoryTests(tdd, F, "S2-refuse", finding)).toBeNull();
  });
});

describe("deprecatePriorStoryTests", () => {
  it("flags the prior test superseded for the current AC, notes it on the ledger, and carries the finding forward", () => {
    const prior = priorAcceptedStoryTests(tdd, F, "S2-refuse", finding)!;
    deprecatePriorStoryTests(tdd, F, "S2-refuse", "AC2-inline-error", prior, finding, () => new Date("2026-12-21T00:00:00Z"));
    const sup = JSON.parse(readFileSync(supersededTestsJson(tdd, F, "S2-refuse", "AC2-inline-error"), "utf8")) as { tests: string[]; reason: string };
    expect(sup.tests).toEqual(["client/tests/e2e/add-action.spec.ts"]);
    expect(sup.reason).toMatch(/DEPRECATED by S2-refuse/);
    expect(sup.reason).toMatch(/do NOT change product code/);
    const tl = JSON.parse(readFileSync(join(tdd, `features/${F}/test-list.json`), "utf8")) as { items: Array<{ id: string; status: string; notes?: string }> };
    const t23 = tl.items.find((i) => i.id === "T23")!;
    expect(t23.status).toBe("green"); // accepted work's status is not rewritten
    expect(t23.notes).toMatch(/DEPRECATED 2026-12-21T00:00:00.000Z by S2-refuse/);
    expect(existsSync(carryForwardMd(tdd))).toBe(true);
    expect(readFileSync(carryForwardMd(tdd), "utf8")).toMatch(/T23 \(from S1-add-action\), found in S2-refuse/);
  });
});
