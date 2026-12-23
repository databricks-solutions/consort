// scaffold-ownership: validate a role's `scaffold-defect` claim before it halts the run. The smell means
// "a piece the KIT owns is missing or broken" (e.g. tests/e2e/conftest.py), which only the kit can fix,
// so it raises straight to the HIL. A role sometimes files it against a test helper an agent wrote IN
// THIS BUILD (the action-tracker F1/S3 client/tests/seed.ts the Navigator authored); that is a test
// authoring defect, which the build's own assess route handles. The test: a file the kit scaffolded is
// in the project's initial (root) commit; a file that exists now but is NOT in the root commit was
// authored during the build. A missing file (the smell's real case) is never rejected.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Project-relative file paths a smell detail names (e.g. `client/tests/seed.ts`). */
export function pathsInDetail(detail: string): string[] {
  const out = new Set<string>();
  for (const m of detail.matchAll(/(?:^|[\s`'"(])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]+)(?=$|[\s`'"),:;.])/g)) out.add(m[1]);
  return [...out];
}

/** The build-authored files a `scaffold-defect` detail names, when EVERY named file is build-authored
 *  (exists now, absent from the scaffold's root commit); null when the claim names a kit file, a missing
 *  file, no file, or ownership cannot be read (the claim then stands). */
export function buildAuthoredScaffoldClaim(projectDir: string, detail: string): string[] | null {
  const paths = pathsInDetail(detail);
  if (paths.length === 0) return null;
  let root: string;
  try {
    root = execFileSync("git", ["-C", projectDir, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .split("\n")[0];
  } catch {
    return null;
  }
  if (!root) return null;
  for (const p of paths) {
    if (!existsSync(join(projectDir, p))) return null;
    try {
      execFileSync("git", ["-C", projectDir, "cat-file", "-e", `${root}:${p}`], { stdio: "ignore" });
      return null; // in the scaffold commit: a kit file, the claim stands
    } catch {
      /* not in the scaffold commit: authored during the build */
    }
  }
  return paths;
}
