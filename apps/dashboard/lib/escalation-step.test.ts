// A raised row must light the step it was raised FROM. The Action Tracker sprint-2 replay: F6's post-merge
// `done` wrap-up failed a CLI effect (source `cli:git`) and its trailing events left the active node at
// `plan`, so the escalation mapped to NO step and the "raised to you" row highlighted nothing.
import { describe, it, expect } from "vitest";
import { escalationStepId } from "./reducer";

const topo = (activeNode: string | null) => ({ activeNode, laneCurrent: null }) as never;

describe("escalationStepId: CLI-effect raises", () => {
  it("an SCM / git / gh CLI failure lights the promote entry, whatever the active node", () => {
    expect(escalationStepId({ source: "cli:git" } as never, topo("plan"))).toBe("dp-pr");
    expect(escalationStepId({ source: "cli:gh" } as never, topo(null))).toBe("dp-pr");
    expect(escalationStepId({ source: "cli:lakebase-scm-merge" } as never, topo("plan"))).toBe("dp-pr");
  });

  it("existing sources are unchanged", () => {
    expect(escalationStepId({ source: "deploy-verify" } as never, topo("plan"))).toBe("dp-assess");
    expect(escalationStepId({ source: "driver-green" } as never, topo(null))).toBe("b-review");
  });
});
