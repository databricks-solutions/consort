// A requires_e2e story whose ACs are all backend is the ARCHITECT's layer decision. The action-tracker
// F4/S4 spec gate refused it and the sprint raised to the HIL after the whole design lane had run. Now the
// headless approve leaves the gate unapproved, flags a reflect-architecture-defect for the story, and the
// drive's next action is the bounded revise-route back to the architect-reviewer.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveOrRouteStoryGateFromDisk } from "../../consort/pipeline/story-pipeline";
import { readFeatureNextSnapshot } from "../../consort/orchestrator/status/next";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(acLayer: string): { root: string; consortDir: string } {
  const root = mkdtempSync(join(tmpdir(), "requires-e2e-"));
  dirs.push(root);
  const consortDir = join(root, ".consort");
  const f = join(consortDir, "features/F4");
  mkdirSync(join(f, "stories/S4/acs"), { recursive: true });
  writeFileSync(join(f, "feature-spec.json"), JSON.stringify({ stories: ["S4"] }));
  writeFileSync(join(f, "stories/S4/story.json"), JSON.stringify({ id: "S4", requires_e2e: true }));
  writeFileSync(
    join(f, "stories/S4/acs/AC1-edit-recorded.json"),
    JSON.stringify({ id: "AC1-edit-recorded", layer: acLayer, given: "g", when: "w", then: "t", status: "draft", architectural_notes: "n" }),
  );
  writeFileSync(
    join(f, "pipeline.json"),
    JSON.stringify({ version: 1, feature_id: "F4", stories: { S4: { status: "awaiting-gate", gate: { status: "open", history: [] } } }, build_queue: [], build_active: null }),
  );
  return { root, consortDir };
}

describe("headless spec-gate approve on a requires_e2e story with no E2E AC", () => {
  it("does not approve, and the drive's next action is the architect-reviewer revise-route", () => {
    const { root, consortDir } = fixture("API");
    const r = approveOrRouteStoryGateFromDisk(consortDir, "F4", "S4", { approver: "human-proxy" });
    expect(r.ok).toBe(false);
    expect(r.routedToArchitect).toMatch(/requires_e2e:true but no acceptance criterion is tagged layer:"E2E"/);
    const next = readFeatureNextSnapshot(consortDir, "F4", root);
    expect(next.primary_action?.kind).toBe("revise-route");
    expect(next.primary_action?.describe).toMatch(/architect-reviewer/);
  });

  it("approves normally once an AC is tagged E2E", () => {
    const { consortDir } = fixture("E2E");
    const r = approveOrRouteStoryGateFromDisk(consortDir, "F4", "S4", { approver: "human-proxy" });
    expect(r.ok).toBe(true);
    expect(r.routedToArchitect).toBeUndefined();
  });
});
