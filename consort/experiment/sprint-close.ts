// sprint-close: record a parallel sprint's outcome in the MAIN corpus. Each lane records into its own log, and
// the coordinator wrote nothing back after the fan-out, so the main board stayed on the last thing the main
// log saw, the plan gate (Action Tracker sprint 2: all three lanes merged, the board still showed "plan gate").
// A serial sprint's feature drives emit the shipped close in the main log themselves; this is the same close
// for the lanes, written once per delivered feature, plus the run-terminal event once the backlog is done.

import { emitAgentLogEvent, readAgentLog } from "../logging/agent-log.js";

/** Close the delivered features in the main log (idempotent: a feature already closed there is skipped).
 *  Returns the features it closed and whether the sprint's whole backlog is now delivered. */
export function closeParallelSprint(args: {
  consortDir: string;
  backlog: string[];
  delivered: string[];
}): { closed: string[]; sprintComplete: boolean } {
  const { consortDir } = args;
  const shipped = new Set(
    readAgentLog({ consortDir })
      .filter((e) => e.event === "phase.start" && (e.metadata as { phase?: string } | undefined)?.phase === "shipped")
      .map((e) => (e.metadata as { feature_id?: string } | undefined)?.feature_id)
      .filter((f): f is string => !!f),
  );
  const closed: string[] = [];
  for (const feature_id of args.delivered) {
    if (shipped.has(feature_id)) continue;
    // The same close a single feature drive emits on `done` (orchestrator-logging): the Release Engineer's
    // promote phase ends complete, then the Shipped milestone is reached.
    emitAgentLogEvent({ role: "release-engineer", level: "info", feature_id, event: "phase.end", slots: { phase: "promote", outcome: "complete" } }, { consortDir });
    emitAgentLogEvent({ role: "release-engineer", level: "info", feature_id, event: "phase.start", slots: { phase: "shipped" } }, { consortDir });
    closed.push(feature_id);
  }
  const sprintComplete = args.backlog.length > 0 && args.backlog.every((f) => args.delivered.includes(f));
  if (sprintComplete && closed.length > 0) {
    emitAgentLogEvent({ role: "orchestrator", level: "info", event: "phase.end", slots: { phase: "workflow", outcome: "complete" } }, { consortDir });
  }
  return { closed, sprintComplete };
}
