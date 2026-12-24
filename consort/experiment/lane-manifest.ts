// Parallel-lane manifest — the dashboard's signal that N features are being driven CONCURRENTLY.
//
// A parallel run (`consort-drive --parallel`) fans features out into isolated worktrees, each with
// its OWN `.consort`; the main project's dashboard (which reads the main `.consort`) can't see them.
// This manifest, written at the MAIN project, tells the dashboard: these N features are in flight
// together, here is each one's phase/status, and here is where its live turns are MIRRORED (a subdir
// under the main `.consort` that outlives the ephemeral worktree). The dashboard renders one swimlane
// per lane from it. Best-effort + atomic-write — a dashboard aid, never load-bearing for the run.

import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_ROOT } from "../config/consort-paths.js";

// `waiting` = a resumable pause awaiting a human (a HITL gate or a raise-to-HIL): the lane's worktree
// is kept alive but the drive is NOT actively working it, so it must read distinctly from `running`.
export type LaneStatus = "pending" | "running" | "waiting" | "ok" | "fail";

export interface LaneEntry {
  featureId: string;
  status: LaneStatus;
  /** Subdir under the main `.consort` where the lane's drive mirrors its turns (survives teardown). */
  recordDir: string;
  /** True when `recordDir` is a corpus SHARED by several features (a headless serial sprint drives
   *  every feature in the main worktree, so they all record into the main `.consort`). The reader then
   *  folds it PINNED to this lane's feature, so each feature row shows its own board, not the mix. */
  sharedCorpus?: boolean;
  startedAt?: string;
  endedAt?: string;
  error?: string;
}

export interface LaneManifest {
  /** When the fan-out began. */
  startedAt: string;
  /** The phase each lane runs: design | build | deploy | sprint. */
  phase: string;
  /** Concurrency cap. */
  cap: number;
  lanes: LaneEntry[];
}

/** Canonical slug for a feature id (matches the lane worktree naming). */
function slug(featureId: string): string {
  return featureId.replace(/[^a-zA-Z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase();
}

/** The manifest path (the dashboard polls this to know a parallel run is live + each lane's status). */
export function laneManifestPath(projectDir: string): string {
  return join(projectDir, ARTIFACT_ROOT, "parallel", "lanes.json");
}

/** Per-lane mirror dir under the MAIN `.consort` (the lane's drive records here via RECORD_DIR, so the
 *  lane's turns survive the worktree teardown and the dashboard can drill into them per swimlane). */
export function laneRecordDir(projectDir: string, featureId: string): string {
  return join(projectDir, ARTIFACT_ROOT, "lanes", slug(featureId));
}

/** Atomically write the manifest (temp + rename) so a concurrent dashboard read never sees a partial
 *  file. Best-effort: a write failure never aborts the run (the manifest is purely a view aid). */
export function writeLaneManifest(projectDir: string, m: LaneManifest): void {
  try {
    const p = laneManifestPath(projectDir);
    mkdirSync(join(projectDir, ARTIFACT_ROOT, "parallel"), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(m, null, 2)}\n`);
    renameSync(tmp, p);
  } catch {
    /* best-effort */
  }
}

/** Remove the manifest (e.g., a fresh run supersedes a stale one). Best-effort. */
export function clearLaneManifest(projectDir: string): void {
  try {
    rmSync(laneManifestPath(projectDir), { force: true });
  } catch {
    /* best-effort */
  }
}

/** Build the initial manifest (all lanes `pending`, each with its deterministic mirror dir). */
export function initLaneManifest(projectDir: string, phase: string, cap: number, featureIds: string[]): LaneManifest {
  return {
    startedAt: new Date().toISOString(),
    phase,
    cap,
    lanes: featureIds.map((featureId) => ({
      featureId,
      status: "pending" as LaneStatus,
      recordDir: laneRecordDir(projectDir, featureId),
    })),
  };
}

/** The feature's manifest entry when it is past `pending` (it ran, so it carries a status, times or an
 *  error), else undefined. */
export function startedLaneEntry(projectDir: string, featureId: string): LaneEntry | undefined {
  try {
    const m = JSON.parse(readFileSync(laneManifestPath(projectDir), "utf8")) as Partial<LaneManifest>;
    const e = (Array.isArray(m.lanes) ? m.lanes : []).find((l) => l.featureId === featureId);
    return e && (e.status !== "pending" || e.startedAt || e.endedAt || e.error) ? e : undefined;
  } catch {
    return undefined;
  }
}

/** Return the feature's manifest entry to `pending` (drop its status, times and error; keep its record
 *  dir), so a reset feature reads "not started" on the dashboard instead of its last run's outcome. */
export function resetLaneEntry(projectDir: string, featureId: string): void {
  const m = JSON.parse(readFileSync(laneManifestPath(projectDir), "utf8")) as LaneManifest;
  m.lanes = m.lanes.map((l) =>
    l.featureId === featureId
      ? { featureId: l.featureId, status: "pending" as LaneStatus, recordDir: l.recordDir, ...(l.sharedCorpus ? { sharedCorpus: true } : {}) }
      : l,
  );
  writeLaneManifest(projectDir, m);
}

/** A sprint entering its run clears a PREVIOUS sprint's manifest: when none of the manifest's lanes is
 *  one of this sprint's committed features, the manifest belongs to an earlier sprint (Action Tracker
 *  sprint 2: planning ran under sprint 1's F1-F4 lanes, so the board showed four finished features and
 *  none of the planning activity). A resumed sprint keeps its own manifest (its lanes are in its backlog).
 *  Returns true when it cleared. Best-effort. */
export function clearPriorSprintLaneManifest(projectDir: string, sprintFeatureIds: string[]): boolean {
  try {
    const m = JSON.parse(readFileSync(laneManifestPath(projectDir), "utf8")) as Partial<LaneManifest>;
    const lanes = Array.isArray(m.lanes) ? m.lanes : [];
    if (lanes.length === 0 || lanes.some((l) => sprintFeatureIds.includes(l.featureId))) return false;
    clearLaneManifest(projectDir);
    return true;
  } catch {
    return false;
  }
}
