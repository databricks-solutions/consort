// Where lane worktrees live: ONE owner for the location of every feature / AC / persistent lane.
//
// NOT the OS temp dir. A sprint lane is KEPT across re-runs and days (resumed in place, pruned only on a
// successful merge), but macOS reaps files under its per-user temp dir (/var/folders/<..>/T) that look
// days old, and `uv` installs a lane's virtualenv with the packages' original (old) file times, so the
// reaper deleted every .py file under the lane's `.venv` (Action Tracker sprint 2: `No module named
// 'alembic.config'` at F7's feature deploy, after the lanes had run fine for a day). The default root is
// under the user's home, which nothing reaps: `~/.consort/lanes/<project>-<hash>/`. Override with
// LAKEBASE_CONSORT_LANE_ROOT.

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { consortEnv } from "../config/consort-env.js";
import { ARTIFACT_ROOT } from "../config/consort-paths.js";

/** The directory lane worktrees for `projectDir` are created in (created if absent). */
export function laneRootDir(projectDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = consortEnv("LANE_ROOT", env)?.trim();
  const abs = resolve(projectDir);
  const tag = `${basename(abs).replace(/[^A-Za-z0-9._-]/g, "-")}-${createHash("sha1").update(abs).digest("hex").slice(0, 8)}`;
  const root = override ? join(override, tag) : join(homedir(), ARTIFACT_ROOT, "lanes", tag);
  mkdirSync(root, { recursive: true });
  return root;
}

/** The stable per-feature PERSISTENT lane worktree path (the interactive sprint reuses it across re-runs). */
export function persistentLanePath(projectDir: string, featureId: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(laneRootDir(projectDir, env), `consort-lane-${featureId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`);
}
