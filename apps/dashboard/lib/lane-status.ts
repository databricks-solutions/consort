// The label a lane STATUS reads as on the dashboard (swimlane pill + run summary counts).
//
// `fail` is "stopped on an error": the lane's drive itself errored (the coordinator records the error
// on the lane), which stops the run. A genuine raise to you (a HITL gate or an escalation needing a
// human) is `waiting`, never `fail`, so `fail` must never claim "raised to you".
export const LANE_STATUS_LABEL: Record<string, string> = {
  pending: "queued",
  running: "running",
  waiting: "waiting",
  ok: "done",
  fail: "stopped on an error",
};

export function laneStatusLabel(status: string): string {
  return LANE_STATUS_LABEL[status] ?? status;
}
