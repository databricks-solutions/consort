import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { collectTightenedColumns, tightenedColumnsInFailure } from "../../consort/smells/deploy-verify-assess";
import { supersessionByTighteningAssessPrompt } from "../../consort/orchestrator/drive/orchestrator-effects";

// The Action Tracker F2/S1 replay: F2 made action_items.owner_id NOT NULL (+ an FK to people); F1/S3's
// merged tests still INSERT action items without an owner, so the F2 deploy-verify failed on F1's tests.
// That is supersession by TIGHTENING (the mirror of a contract drop), not broken software. The fixtures
// are the REAL F2 migrations; the failure text is the REAL deploy-verify output.
const FIXTURE_ROOT = join(__dirname, "..", "fixtures");
const DIRS = ["action-tracker-f2-tightening"];

const REAL_FAILURE = [
  "FAILED tests/step_defs/test_s3_open_meeting_actions.py::test_t58 - sqlalchemy.exc.IntegrityError",
  'E           sqlalchemy.exc.IntegrityError: (psycopg.errors.NotNullViolation) null value in column "owner_id" of relation "action_items" violates not-null constraint',
  "E           DETAIL:  Failing row contains (7, 21, d 21a69883-00e6-46da-a35d-f7d94bf8e818, null, null).",
  "E           [SQL: INSERT INTO action_items (meeting_id, description) VALUES (%(m)s, %(d)s)]",
].join("\n");

describe("supersession by TIGHTENING (deploy-verify self-heal)", () => {
  it("collects the columns the real F2 migrations tightened (NOT NULL via alter_column, FK via create_foreign_key)", () => {
    const cols = collectTightenedColumns(FIXTURE_ROOT, DIRS);
    expect(cols.has("owner_id")).toBe(true);
    // due_date is added NULLABLE (no tightening); description/meeting_id come from a create_table, not a tightening.
    expect(cols.has("due_date")).toBe(false);
  });

  it("ties the signal to the OBSERVED failure: the real NotNullViolation names owner_id", () => {
    const cols = collectTightenedColumns(FIXTURE_ROOT, DIRS);
    expect(tightenedColumnsInFailure(REAL_FAILURE, cols)).toEqual(["owner_id"]);
  });

  it("an unrelated failure (assertion mismatch) does NOT route supersession, even with tightened columns on record", () => {
    const cols = collectTightenedColumns(FIXTURE_ROOT, DIRS);
    expect(tightenedColumnsInFailure("E       assert 2 == 1\nFAILED tests/x.py::test_y", cols)).toEqual([]);
  });

  it("an FK violation names its column via Key (<col>)=", () => {
    const out = 'violates foreign key constraint "fk_action_items_owner_id_people"\nDETAIL:  Key (owner_id)=(999) is not present in table "people".';
    expect(tightenedColumnsInFailure(out, new Set(["owner_id"]))).toEqual(["owner_id"]);
  });

  it("the Navigator assess directive says to SUPPLY the now-required value, never relax the constraint", () => {
    const p = supersessionByTighteningAssessPrompt({
      scope: "story S1-add-action-with-owner",
      tightened: ["owner_id"],
      failing: ["tests/step_defs/test_s3_open_meeting_actions.py::test_t58"],
      failureOutput: REAL_FAILURE,
      scopeFile: ".consort/features/F2-action-items/stories/S1-add-action-with-owner/deploy-verify-scope.json",
      storyId: "S1-add-action-with-owner",
    });
    expect(p).toMatch(/owner_id/);
    expect(p).toMatch(/SUPERSEDED/);
    expect(p).toMatch(/WITHOUT weakening any assertion or relaxing the constraint/);
    expect(p).toMatch(/"story_id":"S1-add-action-with-owner"/);
    expect(p).toContain("test_t58");
    // A test asserting a DIFFERENT constraint (FK) that now gets NotNull first is ALSO supersession (the T63 case).
    expect(p).toMatch(/expects a ForeignKeyViolation but gets a NotNullViolation/);
  });
});
