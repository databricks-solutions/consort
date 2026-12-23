// The sprint's durable DELIVERY record: which committed features have shipped (merged into the parent
// tier, schema promotion confirmed). `.consort/sprints/<sprint>/delivered.json` in the MAIN checkout.
//
// Why it exists: a sprint lane's worktree is reclaimed once its feature merges, and with it the only
// per-feature proof of the merge (the lane's SCM workflow state). The per-feature ledger merged into the
// parent tier is a snapshot from PR time (a story can still read `awaiting-acceptance` there), so a
// re-run of the sprint coordinator could not tell a shipped feature from an unfinished one: it re-claimed
// the merged F6 (a fresh paired branch off staging) and started rebuilding it. This record is the ONE
// owner of "delivered" for the coordinator: written when a lane reaches `done`, read before fanning out.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface DeliveredEntry {
  id: string;
  delivered_at: string;
  /** How the delivery is known: the lane reached `done`, or a one-time backfill from the merged PR. */
  source?: string;
}

interface DeliveredFile {
  version: 1;
  sprint: string;
  features: DeliveredEntry[];
}

export function deliveredRecordPath(consortDir: string, sprint: string): string {
  return join(consortDir, "sprints", sprint, "delivered.json");
}

function readFile(consortDir: string, sprint: string): DeliveredFile {
  const p = deliveredRecordPath(consortDir, sprint);
  if (!existsSync(p)) return { version: 1, sprint, features: [] };
  try {
    const d = JSON.parse(readFileSync(p, "utf8")) as Partial<DeliveredFile>;
    return { version: 1, sprint, features: Array.isArray(d.features) ? d.features.filter((f) => typeof f?.id === "string") : [] };
  } catch {
    return { version: 1, sprint, features: [] };
  }
}

/** The ids of the sprint's features already delivered (empty when none / no record). */
export function readDeliveredFeatures(consortDir: string, sprint: string): string[] {
  return readFile(consortDir, sprint).features.map((f) => f.id);
}

/** Record a feature as delivered (idempotent: a re-record keeps the first entry). */
export function recordFeatureDelivered(
  consortDir: string,
  sprint: string,
  featureId: string,
  opts: { at?: string; source?: string } = {},
): void {
  const f = readFile(consortDir, sprint);
  if (f.features.some((e) => e.id === featureId)) return;
  f.features.push({ id: featureId, delivered_at: opts.at ?? new Date().toISOString(), source: opts.source ?? "lane-done" });
  const p = deliveredRecordPath(consortDir, sprint);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(f, null, 2) + "\n");
}

/** Split a sprint's committed features into those still to drive and those already delivered. */
export function partitionDelivered(featureIds: string[], delivered: string[]): { toDrive: string[]; skipped: string[] } {
  const done = new Set(delivered);
  return { toDrive: featureIds.filter((id) => !done.has(id)), skipped: featureIds.filter((id) => done.has(id)) };
}
