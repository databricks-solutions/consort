// A `scaffold-defect` halts the run for the HIL (only the kit can fix its own scaffold). The
// action-tracker F1/S3 Driver filed it against client/tests/seed.ts, a helper the Navigator authored in
// the same build, so a test-authoring defect stopped the autonomous sprint. buildAuthoredScaffoldClaim
// rejects a claim whose every named file was authored during the build (absent from the scaffold's root
// commit); a kit file or a missing file keeps the claim.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { buildAuthoredScaffoldClaim, pathsInDetail } from "../../consort/smells/scaffold-ownership";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "ignore" });

function scaffolded(): string {
  const d = mkdtempSync(join(tmpdir(), "scaffold-own-"));
  dirs.push(d);
  git(d, "init", "-q");
  git(d, "config", "user.email", "t@example.com");
  git(d, "config", "user.name", "t");
  git(d, "config", "core.hooksPath", "/dev/null");
  mkdirSync(join(d, "client/tests/e2e"), { recursive: true });
  writeFileSync(join(d, "client/playwright.config.ts"), "export default {};\n");
  git(d, "add", ".");
  git(d, "commit", "-q", "-m", "Initial project scaffold");
  // The build then authors a test helper (untracked or committed later, either way not in the root commit).
  writeFileSync(join(d, "client/tests/seed.ts"), "path.resolve(__dirname)\n");
  return d;
}

describe("buildAuthoredScaffoldClaim", () => {
  it("rejects a claim against a helper authored during the build", () => {
    const d = scaffolded();
    expect(buildAuthoredScaffoldClaim(d, "client/tests/seed.ts uses __dirname (undefined under Playwright ESM)")).toEqual([
      "client/tests/seed.ts",
    ]);
  });

  it("keeps a claim against a file the scaffold shipped", () => {
    expect(buildAuthoredScaffoldClaim(scaffolded(), "client/playwright.config.ts lacks the webServer block")).toBeNull();
  });

  it("keeps a claim against a MISSING kit file (the smell's real case)", () => {
    expect(buildAuthoredScaffoldClaim(scaffolded(), "tests/e2e/conftest.py is missing the live_server fixture")).toBeNull();
  });

  it("keeps a claim that names a kit file alongside a build-authored one", () => {
    expect(buildAuthoredScaffoldClaim(scaffolded(), "client/tests/seed.ts and client/playwright.config.ts disagree")).toBeNull();
  });

  it("extracts project paths from a detail", () => {
    expect(pathsInDetail("`client/tests/seed.ts` uses __dirname; see client/tests/e2e/a.spec.ts.")).toEqual([
      "client/tests/seed.ts",
      "client/tests/e2e/a.spec.ts",
    ]);
  });
});
