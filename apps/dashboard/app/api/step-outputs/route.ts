import { NextRequest, NextResponse } from "next/server";
import { resolveSource } from "@/lib/sources";
import { laneTurnSource } from "@/lib/parallel";
import type { SourceMode } from "@/lib/source";

export const dynamic = "force-dynamic";
export const revalidate = 0;

// GET /api/step-outputs?node=<id>&feature=<f>   → the deliverables that lifecycle step produced
// GET /api/step-outputs?path=<rel>              → one deliverable's content
// GET /api/step-outputs?...&mode=replay         → explicit mode (defaults as /api/state does)
//
// The WorkflowGraph drill-down. Two shapes over one route, mirroring /api/turn (list vs ?file=):
// `?node=` lists a step's assets, `?path=` reads one. `path` takes precedence when both are given.
//
// SECURITY: `path` is attacker-controlled and becomes a filesystem path. The source's
// `stepOutputContent` routes it through the same audited containment guard (lib/safepath.ts) the
// replay turn-file and live HEAD readers use, rooted at `recorded-artifacts/`. Do not bypass it.
export async function GET(req: NextRequest) {
  try {
    const params = req.nextUrl.searchParams;

    const modeParam = params.get("mode");
    const requested: SourceMode | undefined =
      modeParam === "live" || modeParam === "replay" ? modeParam : undefined;
    // `?lane=<featureId>` reads a parallel lane's step outputs from its mirrored corpus (path from the
    // trusted manifest, never the query), so a feature track's phase → artifacts drill-down is scoped
    // to that feature.
    const laneId = params.get("lane");
    // A SHARED-corpus lane (a serial sprint: every lane records into the main .consort) reads the main
    // live source; only a real lane mirror is a ReplaySource. Reading a shared lane as a replay looked
    // under recorded-artifacts/, which a live corpus does not have, so its tests showed as "none authored".
    const main = resolveSource(requested).source;
    const source: typeof main = laneTurnSource(laneId, main);

    // Gated on the capability + method presence, not on `mode === "replay"`, so a future live
    // source that can surface step outputs gets this for free and one that can't isn't asked.
    if (!source.capabilities.has("stepOutputs") || !source.stepOutputs || !source.stepOutputContent) {
      return NextResponse.json(
        {
          error: "This source has no step outputs. In replay, point CONSORT_CORPUS_DIR at a recorded corpus.",
          mode: source.mode,
        },
        { status: 409 },
      );
    }

    // Content branch takes precedence: a `?path=` request is asking to read a specific asset.
    const path = params.get("path");
    if (path !== null && path !== "") {
      return NextResponse.json(source.stepOutputContent(path));
    }

    const node = params.get("node");
    if (node === null || node === "") {
      return NextResponse.json({ error: "Missing ?node= (or ?path=)" }, { status: 400 });
    }
    const feature = params.get("feature");
    return NextResponse.json(source.stepOutputs(node, feature));
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
