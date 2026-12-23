// A GREEN assess repair whose fix edits ONLY test files: the app is correct and the test carries the
// defect (a localized test-authoring smell the GREEN advisory tells the Navigator to fix in place, or a
// test referencing a column the migrations name differently). A Driver REPAIR turn may edit only the
// tests on its allowlist (the superseded-tests.json the repair directive carries), so the kit puts the
// fix's test files on that allowlist. Without it the Driver refused the fix every round until the cap
// raised to the HIL (Action Tracker F6/S1, three refused rounds), and turning it into a spec-defect
// reopen contradicted the advisory and stalled a parallel lane (F5/S1).

import { readSupersededTests, writeSupersededTests } from "./supersession.js";

/** Repo paths named in a fix directive (anything that looks like a source file path). */
export function pathsInFix(fix: string): string[] {
  const re = /(?:^|[\s"'`(])((?:[\w.-]+\/)*[\w.-]+\.(?:tsx|ts|jsx|js|mjs|py|feature))\b(?::\d+)?/g;
  const out = new Set<string>();
  for (const m of fix.matchAll(re)) out.add(m[1]);
  return [...out];
}

/** A test file: pytest (tests/**, test_*.py / *_test.py, conftest.py), a pytest-bdd .feature under
 *  tests/, or a client Vitest / Playwright file. */
export function isTestPath(path: string): boolean {
  if (/^tests\/(.+\/)?(test_[^/]+|[^/]+_test)\.py$/.test(path)) return true;
  if (/^tests\/.+\.feature$/.test(path)) return true;
  if (/(^|\/)conftest\.py$/.test(path)) return true;
  if (/^client\/.+\.(test|spec)\.(ts|tsx|js|jsx|mjs)$/.test(path)) return true;
  return false;
}

/** True when the fix names at least one file and every file it names is a test. */
export function fixTouchesOnlyTests(fix: string): boolean {
  const paths = pathsInFix(fix);
  return paths.length > 0 && paths.every(isTestPath);
}

/** Put the fix's test files on this AC's repair allowlist (merged with any already flagged), so the
 *  Driver's repair turn may apply the test fix. */
export function allowTestRepair(consortDir: string, feature: string, story: string, ac: string, tests: string[], fix: string): void {
  const prior = readSupersededTests(consortDir, feature, story, ac);
  writeSupersededTests(consortDir, feature, story, ac, {
    tests: [...new Set([...(prior?.tests ?? []), ...tests])],
    reason: prior?.reason
      ? `${prior.reason} | test-authoring fix (the app is correct): ${fix}`
      : `Test-authoring fix (the app is correct; edit ONLY these test files, per the repair directive): ${fix}`,
  });
}
