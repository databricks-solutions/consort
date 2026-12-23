// A LATER sprint must plan its OWN features. The Action Tracker sprint-2 replay: feature-proposals.md and
// estimates.json are project-global (they still held sprint 1's F1–F4) and the backlog fallback projected
// every feature with a feature-request.md, so sprint-2 "planning" re-committed sprint 1's SHIPPED features
// and proxy-approved the plan with no propose turn at all.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveSprintPlanningState } from "../../consort/intake/orchestrator-sprint";
import { syncBacklog, featuresOwnedByOtherSprints, freshProposalCandidates } from "../../consort/config/consort-paths";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

function corpus(): string {
  const c = mkdtempSync(join(tmpdir(), "multi-sprint-"));
  made.push(c);
  mkdirSync(join(c, "planning"), { recursive: true });
  mkdirSync(join(c, "sprints", "sprint-1"), { recursive: true });
  mkdirSync(join(c, "features", "F1-meetings"), { recursive: true });
  writeFileSync(join(c, "features", "F1-meetings", "feature-request.md"), "# F1\n");
  // Sprint 1 planned + owns F1; the shared proposals/estimates still describe sprint 1.
  writeFileSync(join(c, "sprints", "sprint-1", "backlog.json"), JSON.stringify({ sprint: "sprint-1", features: [{ id: "F1-meetings", size: "M" }] }));
  writeFileSync(join(c, "planning", "feature-proposals.md"), "# Feature proposals — Sprint 1\n\n## F1-meetings\n");
  writeFileSync(join(c, "planning", "estimates.json"), JSON.stringify({ estimates: [{ feature_id: "F1-meetings", size: "M" }] }));
  return c;
}

describe("multi-sprint planning: a later sprint plans only features no other sprint owns", () => {
  it("sprint-2 is NOT proposed/estimated while the proposals only name sprint-1's features", () => {
    const c = corpus();
    expect([...featuresOwnedByOtherSprints(c, "sprint-2")]).toEqual(["F1-meetings"]);
    expect(freshProposalCandidates(c, "sprint-2")).toEqual([]);
    const s = deriveSprintPlanningState(c, "sprint-2");
    expect(s.planning?.proposed).toBe(false); // routes the Spec Author propose for sprint-2
    expect(s.planning?.estimated).toBe(false);
  });

  it("fresh sprint-2 candidates make it proposed; estimated only once THOSE are sized", () => {
    const c = corpus();
    writeFileSync(join(c, "planning", "feature-proposals.md"), "# Feature proposals — Sprint 2\n\n## F5-priority\n## F6-owner-filter\n");
    expect(freshProposalCandidates(c, "sprint-2")).toEqual(["F5-priority", "F6-owner-filter"]);
    let s = deriveSprintPlanningState(c, "sprint-2");
    expect(s.planning?.proposed).toBe(true);
    expect(s.planning?.estimated).toBe(false); // sprint-1's F1 estimate does not count
    writeFileSync(join(c, "planning", "estimates.json"), JSON.stringify({ estimates: [
      { feature_id: "F1-meetings", size: "M" }, { feature_id: "F5-priority", size: "S" }, { feature_id: "F6-owner-filter", size: "M" },
    ] }));
    s = deriveSprintPlanningState(c, "sprint-2");
    expect(s.planning?.estimated).toBe(true);
  });

  it("the unscoped backlog fallback never re-commits a feature another sprint owns", () => {
    const c = corpus();
    mkdirSync(join(c, "features", "F5-priority"), { recursive: true });
    writeFileSync(join(c, "features", "F5-priority", "feature-request.md"), "# F5\n");
    expect(syncBacklog(c, "sprint-2").features.map((f) => f.id)).toEqual(["F5-priority"]);
  });

  it("a single-sprint project is unchanged (no other sprint: original file-exists semantics)", () => {
    const c = mkdtempSync(join(tmpdir(), "single-sprint-"));
    made.push(c);
    mkdirSync(join(c, "planning"), { recursive: true });
    writeFileSync(join(c, "planning", "feature-proposals.md"), "## F1-meetings\n");
    writeFileSync(join(c, "planning", "estimates.json"), JSON.stringify({ estimates: [{ feature_id: "F1-meetings", size: "M" }] }));
    const s = deriveSprintPlanningState(c, "sprint-1");
    expect(s.planning?.proposed).toBe(true);
    expect(s.planning?.estimated).toBe(true);
  });
});

import { buildTaskBody, type DriveEffectsConfig } from "../../consort/orchestrator/drive/orchestrator-effects";

describe("sprint-N propose names every feature another sprint owns (not only ledger-complete ones)", () => {
  it("lists sprint-1's F2 as off-limits for sprint-2 even though F2's story ledger is not 'complete'", () => {
    const c = corpus();
    mkdirSync(join(c, "features", "F2-action-items"), { recursive: true });
    writeFileSync(join(c, "features", "F2-action-items", "feature-request.md"), "# F2\n");
    writeFileSync(join(c, "sprints", "sprint-1", "backlog.json"), JSON.stringify({ sprint: "sprint-1", features: [{ id: "F1-meetings" }, { id: "F2-action-items" }] }));
    const cfg: DriveEffectsConfig = {
      projectDir: join(c, ".."), consortDir: c, featureId: "planning", runner: { async run() {} },
      modelForRole: () => "opus", approver: "human-proxy", deployTarget: "local", uiTrack: false, sprintName: "sprint-2",
    };
    const body = buildTaskBody({ kind: "invoke-role", role: "spec-author", mode: "propose" } as never, cfg);
    expect(body).toMatch(/ALREADY DELIVERED/);
    expect(body).toContain("F2-action-items"); // owned by sprint-1, so never re-proposed
    expect(body).toContain("F1-meetings");
  });
});

import { supplyRequests } from "../../consort/gates/human-proxy";
import { readRequested } from "../../consort/config/consort-paths";

describe("Human Proxy backlog gate in a LIVE run (no recorded selection)", () => {
  it("commits this sprint's fresh proposal candidates, never another sprint's features", () => {
    const c = corpus();
    writeFileSync(join(c, "planning", "feature-proposals.md"), "# Feature proposals — Sprint 2\n\n## F5-priority\n## F6-owner-filter\n");
    supplyRequests({ consortDir: c, sprint: "sprint-2", pairs: [] });
    expect(readRequested(c, "sprint-2")).toEqual(["F5-priority", "F6-owner-filter"]);
  });

  it("a recorded selection still wins (capture/replay is byte-identical)", () => {
    const c = corpus();
    writeFileSync(join(c, "planning", "feature-proposals.md"), "## F5-priority\n## F6-owner-filter\n");
    supplyRequests({ consortDir: c, sprint: "sprint-2", pairs: [{ featureId: "F6-owner-filter", from: "/nonexistent" }] });
    expect(readRequested(c, "sprint-2")).toEqual(["F6-owner-filter"]);
  });
});
