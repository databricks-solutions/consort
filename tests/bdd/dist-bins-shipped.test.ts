// Release-artifact guard: every bin in package.json must be SHIPPED in the npm
// release artifact (the published tarball), because that tarball is how the kit is
// distributed. The Claude plugin bootstrap resolves the kit from this same package
// (scripts/resolve-consort-root.sh), and a scaffolded project's ./scripts/lk resolves
// a version-tag pin from the registry tarball. dist/ is NOT committed to git , it is
// built at publish and shipped in the tarball , so this guard checks the TARBALL, not
// git-tracked files.
//
// The defect class this guards: a new bin family lands under a dist/ path the package
// `files` allowlist (or an .npmignore) does not ship, so a consumer install resolves a
// kit missing those bins (the sftdd/tdd regression: 48 of 75 bins absent). A plain
// disk-existence check would NOT catch it (a dev clone builds everything); only asking
// what the tarball would actually contain does.

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..", "..");

const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
  bin: Record<string, string>;
  files?: string[];
};
/** package.json bin targets, normalized to the repo-relative form ("dist/bin/...."). */
const binTargets = Object.entries(pkg.bin).map(
  ([name, p]) => [name, p.replace(/^\.\//, "")] as const,
);

describe("shipped release artifact: npm packaging ships every package.json bin", () => {
  it("declares at least one bin", () => {
    expect(binTargets.length).toBeGreaterThan(0);
  });

  // STATIC guarantee (build-free, reliable in any checkout): the `files` allowlist
  // ships all of dist/, and every bin lives under dist/, so none can be silently
  // dropped by a gitignore-style omission. This is the npm-era equivalent of the old
  // git-tracked check , it does not depend on a built dist being present.
  it("ships the whole dist/ tree via the package `files` allowlist", () => {
    expect(pkg.files, "package.json must declare a `files` allowlist").toBeDefined();
    expect(pkg.files).toContain("dist");
  });

  it("every bin target lives under dist/ (so the `dist` files entry covers it)", () => {
    const outside = binTargets.filter(([, p]) => !p.startsWith("dist/"));
    expect(
      outside,
      `these bins are NOT under dist/, so the \`files: ["dist"]\` entry does not ship them:\n` +
        outside.map(([n, p]) => `  ${n} -> ${p}`).join("\n"),
    ).toEqual([]);
  });

  it("no .npmignore carves bins back out of the shipped tree", () => {
    // An .npmignore would re-exclude paths the `files` allowlist includes. The package
    // intentionally has none; if one is added it must not shadow a bin path.
    const npmignore = join(REPO_ROOT, ".npmignore");
    if (!existsSync(npmignore)) return; // the expected state
    const patterns = readFileSync(npmignore, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    const shadowed = binTargets.filter(([, p]) =>
      patterns.some((pat) => p === pat || p.startsWith(pat.replace(/\/$/, "") + "/")),
    );
    expect(
      shadowed,
      `.npmignore excludes these bin paths from the tarball:\n` +
        shadowed.map(([n, p]) => `  ${n} -> ${p}`).join("\n"),
    ).toEqual([]);
  });

  // STRONG check (runs only when a built dist is on disk , dev clone or post-build CI):
  // ask npm what the tarball would actually contain and assert every bin is in it.
  // Skipped in a bare checkout so the suite never forces a build.
  it("the npm tarball contains every bin (when dist is built)", () => {
    if (!existsSync(join(REPO_ROOT, "dist", "bin"))) {
      return; // no built dist here; the static checks above still hold
    }
    // --ignore-scripts keeps prepack/prepare from polluting stdout, so --json is clean.
    const raw = execFileSync(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts"],
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const json = raw.slice(raw.indexOf("[")); // tolerate any leading noise
    const entries = JSON.parse(json) as Array<{ files: Array<{ path: string }> }>;
    const shipped = new Set(entries.flatMap((e) => e.files.map((f) => f.path)));
    const missing = binTargets.filter(([, p]) => !shipped.has(p));
    expect(
      missing,
      `these bins are declared in package.json but the npm tarball would NOT ship them ` +
        `(rebuild dist, or fix the \`files\`/.npmignore config):\n` +
        missing.map(([n, p]) => `  ${n} -> ${p}`).join("\n"),
    ).toEqual([]);
  });
});
