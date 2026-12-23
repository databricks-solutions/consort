// Action Tracker F6/S1: the Navigator diagnosed T16's raw SQL joining on a non-existent column (a test-authoring
// defect, the app correct) and recorded a driver repair whose fix edits only tests. The Driver's REPAIR turn may
// edit only allowlisted tests, none were, so it refused three times and the cap raised to the HIL. The kit now
// allowlists the fix's test files, so the same repair turn can apply it (no reopen: that stalled F5's lane).

import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { main } from "../../bin/consort/cycle.cli.js";
import { fixTouchesOnlyTests, pathsInFix } from "../../consort/smells/test-only-fix";
import { readRegressionAssessment, readSupersededTests } from "../../consort/smells/supersession";

const F6_FIX =
  "In tests/test_f6_s1_owner_filter_fitness.py (~lines 87-88) change the two join predicates a.id=s.action_id -> " +
  "a.id=s.action_item_id and a.id=e.action_id -> a.id=e.action_item_id. Also remove the fetch spy at " +
  "client/tests/components/OwnerFilter.test.tsx:93.";

describe("fixTouchesOnlyTests", () => {
  it("names the files a fix directive edits", () => {
    expect(pathsInFix(F6_FIX)).toEqual(["tests/test_f6_s1_owner_filter_fitness.py", "client/tests/components/OwnerFilter.test.tsx"]);
  });

  it("is true for a fix that edits only tests (the F6/S1 directive)", () => {
    expect(fixTouchesOnlyTests(F6_FIX)).toBe(true);
  });

  it("is false once the fix names product code, or names no file at all", () => {
    expect(fixTouchesOnlyTests(`${F6_FIX} And in app/services/action_service.py return 422.`)).toBe(false);
    expect(fixTouchesOnlyTests("Default the owner filter to all owners.")).toBe(false);
  });
});

describe("consort-cycle assess-regression with a test-only fix", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("keeps the Driver repair and allowlists exactly the fix's test files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-only-fix-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "features", "F6", "stories", "S1"), { recursive: true });
    const code = await main([
      "assess-regression", "--feature", "F6", "--story", "S1", "--ac", "AC3",
      "--diagnosis", "Test-authoring defect, app is correct: raw SQL joins on action_id.",
      "--fix", F6_FIX, "--tdd-dir", dir,
    ]);
    expect(code).toBe(0);
    const r = readRegressionAssessment(dir, "F6", "S1", "AC3");
    expect(r?.fixDirective).toMatch(/action_item_id/);
    expect(r?.specDefect).toBeUndefined();
    const allow = readSupersededTests(dir, "F6", "S1", "AC3");
    expect(allow?.tests).toEqual(["tests/test_f6_s1_owner_filter_fitness.py", "client/tests/components/OwnerFilter.test.tsx"]);
    expect(allow?.reason).toMatch(/app is correct/);
  });

  it("a fix that changes product code stays a Driver repair", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-only-fix-"));
    dirs.push(dir);
    fs.mkdirSync(path.join(dir, "features", "F6", "stories", "S1"), { recursive: true });
    await main([
      "assess-regression", "--feature", "F6", "--story", "S1", "--ac", "AC3",
      "--diagnosis", "The filter ignores Unassigned.", "--fix", "In app/services/action_service.py treat a null owner as Unassigned.",
      "--tdd-dir", dir,
    ]);
    const r = readRegressionAssessment(dir, "F6", "S1", "AC3");
    expect(r?.fixDirective).toMatch(/action_service/);
    expect(r?.specDefect).toBeUndefined();
    expect(readSupersededTests(dir, "F6", "S1", "AC3")).toBeUndefined();
  });
});
