// Lane worktrees must never live under the OS temp dir. Action Tracker sprint 2: the kept F5/F7 lanes sat
// in /var/folders/<..>/T for a day and macOS reaped every .py file under their `.venv` (uv installs
// packages with their original, old file times), so F7's feature deploy died on `No module named
// 'alembic.config'`. One owner (laneRootDir) now places every lane under the home dir by default.

import { describe, it, expect, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { laneRootDir, persistentLanePath } from "../../consort/experiment/lane-root";

const created: string[] = [];
afterEach(() => {
  while (created.length) rmSync(created.pop() as string, { recursive: true, force: true });
});

describe("laneRootDir", () => {
  it("defaults under ~/.consort/lanes (never the OS temp dir), one stable dir per project", () => {
    const env = {} as NodeJS.ProcessEnv;
    const a = laneRootDir("/work/action-tracker", env);
    const b = laneRootDir("/other/action-tracker", env);
    created.push(a, b);
    expect(a.startsWith(join(homedir(), ".consort", "lanes"))).toBe(true);
    expect(a.startsWith(tmpdir())).toBe(false);
    expect(a).toMatch(/action-tracker-[0-9a-f]{8}$/);
    expect(laneRootDir("/work/action-tracker", env)).toBe(a);
    expect(b).not.toBe(a); // same name, different project
  });

  it("LAKEBASE_CONSORT_LANE_ROOT overrides the base", () => {
    const base = join(tmpdir(), "lane-root-override");
    created.push(base);
    const env = { LAKEBASE_CONSORT_LANE_ROOT: base } as NodeJS.ProcessEnv;
    expect(laneRootDir("/work/action-tracker", env).startsWith(base)).toBe(true);
    expect(persistentLanePath("/work/action-tracker", "F7-Overdue_View", env)).toMatch(/consort-lane-f7-overdue-view$/);
  });
});
