// BEHAVIOR supersession at a story deploy-verify. The Action Tracker F2/S2 replay: S2's AC1 defines the
// missing-owner message as "owner is required"; S1's older step asserted the message spelled the field
// name ("owner id"/"owner_id"), so the full-feature verify failed on S1 after S2's own tests passed.
// Not a regression: S2's AC redefined the behavior. The Navigator adjudicates against S2's AC clauses.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storyBehaviorAcs } from "../../consort/smells/deploy-verify-assess";
import { supersessionByBehaviorAssessPrompt } from "../../consort/orchestrator/drive/orchestrator-effects";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

const S2_AC1 = { id: "AC1-missing-owner-inline-message", then: 'the action is refused: an inline message next to the owner field reads "owner is required" (not a generic error), and no new action appears in the meeting\'s action list' };
const S2_AC2 = { id: "AC2-ownerless-action-never-stored", then: "the request is refused with an error that names the owner field as required, and when the meeting is loaded afresh its action items are unchanged (no ownerless action was stored)" };
const REAL_FAILURE = "E       AssertionError: assert ('owner id' in 'owner is required' or 'owner_id' in 'owner is required')\ntests/step_defs/test_s1_add_action_with_owner.py:181: AssertionError";

describe("BEHAVIOR supersession (story deploy-verify)", () => {
  it("reads the deploying story's acceptance criteria (id + then) as the adjudication ground", () => {
    const consortDir = mkdtempSync(join(tmpdir(), "behavior-acs-"));
    made.push(consortDir);
    const acs = join(consortDir, "features", "F2-action-items", "stories", "S2-owner-required-validation", "acs");
    mkdirSync(acs, { recursive: true });
    writeFileSync(join(acs, `${S2_AC1.id}.json`), JSON.stringify(S2_AC1));
    writeFileSync(join(acs, `${S2_AC2.id}.json`), JSON.stringify(S2_AC2));
    expect(storyBehaviorAcs(consortDir, "F2-action-items", "S2-owner-required-validation")).toEqual([S2_AC1, S2_AC2]);
    expect(storyBehaviorAcs(consortDir, "F2-action-items", "S9-missing")).toEqual([]);
  });

  it("the assess directive grounds supersession in the AC clauses, requires citing one, and omits regressions", () => {
    const p = supersessionByBehaviorAssessPrompt({
      storyId: "S2-owner-required-validation",
      behaviorAcs: [S2_AC1, S2_AC2],
      failing: ["tests/step_defs/test_s1_add_action_with_owner.py::test_missing_owner"],
      failureOutput: REAL_FAILURE,
      scopeFile: ".consort/features/F2-action-items/stories/S2-owner-required-validation/deploy-verify-scope.json",
    });
    expect(p).toContain('"owner is required"'); // the AC that defines the new behavior is in front of the Navigator
    expect(p).toContain("AC1-missing-owner-inline-message");
    expect(p).toMatch(/ONLY ground for supersession/);
    expect(p).toMatch(/Cite that AC/);
    expect(p).toMatch(/GENUINE regression: OMIT it/);
    expect(p).toContain("test_s1_add_action_with_owner.py");
  });
});
