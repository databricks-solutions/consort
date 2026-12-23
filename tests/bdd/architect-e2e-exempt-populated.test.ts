// The Action Tracker F1/S3 design lane ping-ponged four revise laps (test-strategist <-> architect) and raised:
// the architect tagged "the meeting page lists its actions" API to dodge an e2e that could not own its state
// (no create path for actions), and the component tests were then refused on an API AC. The canon now steers
// that AC to E2E + --e2e-exempt, covered by component + API tests, on BOTH executor surfaces.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

describe("architect canon: --e2e-exempt covers a populated view of data the feature cannot create", () => {
  for (const f of [
    "skills/consort/agents/architect-reviewer.md",
    "integrations/copilot/consort-copilot/com.github.copilot/agents/architect-reviewer.agent.md",
  ]) {
    it(f, () => {
      const s = read(f);
      expect(s).toMatch(/POPULATED view of data this feature cannot create/);
      expect(s).toMatch(/Never re-tag such an AC `API` to\s+dodge the e2e/);
    });
  }
});
