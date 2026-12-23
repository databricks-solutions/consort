// A parallel sprint's lanes record into their own logs; the coordinator wrote nothing back, so after sprint 2
// merged all three features the main board still showed the plan gate (the last thing the main log saw).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeParallelSprint } from "../../consort/experiment/sprint-close";
import { emitAgentLogEvent, readAgentLog } from "../../consort/logging/agent-log";

let consortDir: string;
beforeEach(() => {
  consortDir = mkdtempSync(join(tmpdir(), "sprint-close-"));
  emitAgentLogEvent({ role: "orchestrator", level: "info", event: "gate.approved", slots: { gate: "plan" } }, { consortDir });
});
afterEach(() => rmSync(consortDir, { recursive: true, force: true }));

const shippedFeatures = () =>
  readAgentLog({ consortDir })
    .filter((e) => e.event === "phase.start" && (e.metadata as { phase?: string }).phase === "shipped")
    .map((e) => (e.metadata as { feature_id?: string }).feature_id);
const terminals = () =>
  readAgentLog({ consortDir }).filter((e) => e.event === "phase.end" && (e.metadata as { phase?: string }).phase === "workflow").length;

describe("closeParallelSprint", () => {
  const BACKLOG = ["F5-priority", "F6-owner-filter", "F7-overdue-view"];

  it("records each delivered feature shipped in the main log, and the run terminal once the backlog is done", () => {
    const r = closeParallelSprint({ consortDir, backlog: BACKLOG, delivered: BACKLOG });
    expect(r).toEqual({ closed: BACKLOG, sprintComplete: true });
    expect(shippedFeatures()).toEqual(BACKLOG);
    expect(terminals()).toBe(1);
  });

  it("a partial sprint closes only what shipped and does not end the run", () => {
    const r = closeParallelSprint({ consortDir, backlog: BACKLOG, delivered: ["F7-overdue-view"] });
    expect(r).toEqual({ closed: ["F7-overdue-view"], sprintComplete: false });
    expect(terminals()).toBe(0);
  });

  it("is idempotent across re-runs: an already-closed feature is never re-recorded", () => {
    closeParallelSprint({ consortDir, backlog: BACKLOG, delivered: ["F7-overdue-view", "F6-owner-filter"] });
    const r = closeParallelSprint({ consortDir, backlog: BACKLOG, delivered: BACKLOG });
    expect(r.closed).toEqual(["F5-priority"]);
    expect(shippedFeatures()).toEqual(["F7-overdue-view", "F6-owner-filter", "F5-priority"]);
    expect(terminals()).toBe(1);
    expect(closeParallelSprint({ consortDir, backlog: BACKLOG, delivered: BACKLOG }).closed).toEqual([]);
    expect(terminals()).toBe(1);
  });
});
