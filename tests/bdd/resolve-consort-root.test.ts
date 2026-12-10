// Guard for scripts/resolve-consort-root.sh plugin-dir selection.
//
// The bootstrap resolves the kit via this script. $CLAUDE_PLUGIN_ROOT is often unset
// in a tool shell, so the script falls back to the cache. The defect this guards: an
// OLDER pre-resolver install (it still has .claude-plugin/plugin.json) sorting HIGHER
// than the new one would be picked by a naive `sort -V | tail -1`, so the bootstrap
// resolved the wrong version (or a dir with no resolver at all). The fix: pick the
// newest cached install that actually CARRIES the resolver, honor an explicit
// CONSORT_PLUGIN_DIR hint, and let LAKEBASE_KIT_DIR (a built dev checkout) win outright.

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const RESOLVER = resolve(__dirname, "../../scripts/resolve-consort-root.sh");

interface FakeDir { version: string; resolver: boolean; dist: boolean }

function fakeHome(dirs: FakeDir[]): string {
  const home = mkdtempSync(join(tmpdir(), "consort-resolve-"));
  const base = join(home, ".claude/plugins/cache/databricks-solutions/consort");
  for (const d of dirs) {
    const p = join(base, d.version);
    mkdirSync(join(p, ".claude-plugin"), { recursive: true });
    writeFileSync(join(p, ".claude-plugin/plugin.json"), JSON.stringify({ version: d.version }));
    if (d.resolver) {
      mkdirSync(join(p, "scripts"), { recursive: true });
      writeFileSync(join(p, "scripts/resolve-consort-root.sh"), "#!/usr/bin/env bash\n");
    }
    if (d.dist) mkdirSync(join(p, "dist/bin"), { recursive: true });
  }
  return home;
}

function builtDir(): string {
  const d = mkdtempSync(join(tmpdir(), "consort-built-"));
  mkdirSync(join(d, ".claude-plugin"), { recursive: true });
  writeFileSync(join(d, ".claude-plugin/plugin.json"), JSON.stringify({ version: "9.9.9" }));
  mkdirSync(join(d, "dist/bin"), { recursive: true });
  return d;
}

function run(home: string, extra: Record<string, string> = {}): { stdout: string; status: number } {
  try {
    const stdout = execFileSync("bash", [RESOLVER], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: home, ...extra },
    });
    return { stdout: stdout.trim(), status: 0 };
  } catch (err) {
    const e = err as { stdout?: string; status?: number };
    return { stdout: (e.stdout ?? "").trim(), status: e.status ?? 1 };
  }
}

describe("resolve-consort-root.sh plugin-dir selection", () => {
  it("skips a higher-sorting pre-resolver install and resolves via the resolver-bearing one", () => {
    const home = fakeHome([
      { version: "0.4.60", resolver: false, dist: false }, // old, higher, no resolver
      { version: "0.4.59", resolver: true, dist: true },   // new, has resolver + a built dist
    ]);
    const { stdout, status } = run(home);
    expect(status).toBe(0);
    expect(stdout).toContain("/consort/0.4.59"); // path 2 returns the resolver-bearing dir
    expect(stdout).not.toContain("0.4.60");
  });

  it("honors an explicit CONSORT_PLUGIN_DIR over the cache", () => {
    const home = fakeHome([{ version: "0.4.60", resolver: false, dist: false }]);
    const explicit = builtDir();
    const { stdout, status } = run(home, { CONSORT_PLUGIN_DIR: explicit });
    expect(status).toBe(0);
    expect(stdout).toBe(explicit);
  });

  it("lets LAKEBASE_KIT_DIR (a built dev checkout) win outright", () => {
    const home = fakeHome([{ version: "0.4.60", resolver: false, dist: false }]);
    const { stdout, status } = run(home, { LAKEBASE_KIT_DIR: builtDir() });
    expect(status).toBe(0);
    expect(stdout).toMatch(/consort-built-/);
  });
});
