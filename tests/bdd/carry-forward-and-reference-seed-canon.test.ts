// The propose turn folds carried-forward findings into the next feature (or a hardening feature), and the DBA
// plans reference-data seeds (the people nothing in F2 creates) in its migration plan.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { commandsForAction } from "../../consort/orchestrator/drive/orchestrator-effects";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

describe("carry-forward + reference-data canon", () => {
  it("the propose task folds carry-forward findings into the next relevant feature or a hardening feature", () => {
    const t = (commandsForAction({ kind: "invoke-role", role: "spec-author", mode: "propose" } as never, {
      projectDir: "/p",
      consortDir: "/p/.consort",
      featureId: "F1",
      runner: { async run() {} },
      modelForRole: () => "sonnet",
      approver: "human-proxy",
      deployTarget: "local",
    } as never)[0] as { task: string }).task;
    expect(t).toMatch(/planning\/carry-forward\.md/);
    expect(t).toMatch(/hardening/);
    expect(t).toMatch(/never re-open the accepted features/);
  });

  for (const f of ["skills/consort/agents/dba.md", "integrations/copilot/consort-copilot/com.github.copilot/agents/dba.agent.md"]) {
    it(`${f} plans reference-data seeds in the migration plan`, () => {
      expect(read(f)).toMatch(/Reference data the feature reads but never creates is part of YOUR migration plan/);
    });
  }
});
