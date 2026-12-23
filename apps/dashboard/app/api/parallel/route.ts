import { NextRequest, NextResponse } from "next/server";
import { buildParallelView } from "@/lib/parallel";

// Always re-read from disk (the lane mirrors are synced live during a fan-out).
export const dynamic = "force-dynamic";
export const revalidate = 0;

// GET /api/parallel            → every lane folded to the LIVE edge (each at its latest step)
// GET /api/parallel?at=<iso>   → the shared WALL-CLOCK playhead: every lane folded to that instant
//                                (some pending, some mid-build, some done, as of that time)
//
// Returns null when no parallel run is active (no `.consort/parallel/lanes.json`), so the client
// falls back to the single-feature board.
export async function GET(req: NextRequest) {
  const at = req.nextUrl.searchParams.get("at");
  const parsed = at ? Date.parse(at) : NaN;
  const tMs = Number.isFinite(parsed) ? parsed : null;
  return NextResponse.json(buildParallelView(tMs));
}
