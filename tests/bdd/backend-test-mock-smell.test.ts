// backend-test-mock: a happy-path unittest.mock stand-in for the repository/session/service in a backend pytest
// test. Action Tracker F5: S3's test_high_with_owner_inserts_once mocked the repositories (MagicMock rows) and was
// accepted; S4 then read `due_date` off the mocked row ('<=' not supported between date and MagicMock) and the
// story deploy-verify raised to the HIL as a "genuine regression". Backend tests run against the REAL paired
// branch; the ONE allowed mock is a reject-before-DB spy (asserted never called). Scoped: this feature's tests at
// authoring, the failing test's file at deploy-verify, never accepted tests elsewhere.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTestSmells, pyHappyPathMockLines } from "../../consort/architecture/test-smell-clean";
import { classifyDeployVerifyTestSmell } from "../../consort/smells/deploy-verify-assess";

// The real F5/S3 shape: a shared `_svc()` mock factory used by a SPY test (T35) and a HAPPY-PATH test.
const S3 = `from unittest.mock import MagicMock, patch
import pytest
from app.services.meeting_service import MeetingService


def _svc():
    meetings, actions = MagicMock(), MagicMock()
    return MeetingService(meetings, actions, MagicMock()), actions


@pytest.mark.testid("T35")
def test_high_ownerless_never_reaches_insert():
    svc, actions = _svc()
    with pytest.raises(ValueError):
        svc.add_action(1, "d", "", None, priority="high")
    actions.add.assert_not_called()


@pytest.mark.testid("T38")
def test_high_with_owner_inserts_once():
    svc, actions = _svc()
    svc.add_action(1, "d", "Ann", None, priority="high")
    assert actions.add.call_count == 1
`;

// The real F4 shape: a reject-before-DB spy (stubs nothing, asserts never called) – SANCTIONED.
const F4_SPY = `from unittest.mock import MagicMock, patch
import pytest


def test_service_blank_description_rejected_before_repository():
    session = MagicMock()
    service = ActionService(ActionItemRepository(session))
    with patch.object(ActionItemRepository, "update_fields", create=True) as upd:
        with pytest.raises(ValueError):
            service.edit_action(1, "   ", "2034-02-03")
    upd.assert_not_called()
`;

describe("pyHappyPathMockLines", () => {
  it("flags the shared helper when a happy-path test uses it (the F5/S3 file)", () => {
    expect(pyHappyPathMockLines(S3.split("\n"))).toEqual([7]);
  });

  it("allows a reject-before-DB spy (the F4 file)", () => {
    expect(pyHappyPathMockLines(F4_SPY.split("\n"))).toEqual([]);
  });

  it("a helper used ONLY by spy tests stays allowed; a stubbed return value is never a spy", () => {
    const spyOnly = S3.split("\n@pytest.mark.testid(\"T38\")")[0];
    expect(pyHappyPathMockLines(spyOnly.split("\n"))).toEqual([]);
    const stubbed = F4_SPY.replace('"update_fields", create=True', '"update_fields", return_value=None');
    expect(pyHappyPathMockLines(stubbed.split("\n"))).toHaveLength(1);
  });
});

describe("scoping: never re-fails accepted tests outside the scope", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "backend-mock-"));
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "tests", "test_f5_s3_high_requires_owner.py"), S3);
    writeFileSync(join(dir, "tests", "test_f3_old.py"), S3.replace(/T3\d/g, "T9"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const mockHits = (scope?: string[]) =>
    checkTestSmells({ projectDir: dir, ...(scope ? { mockScopeFiles: scope } : {}) }).violations.filter((v) => v.smell === "backend-test-mock");

  it("not checked without a scope; checked only in the scoped files", () => {
    expect(mockHits()).toEqual([]);
    expect(mockHits(["tests/test_f5_s3_high_requires_owner.py"]).map((v) => v.file)).toEqual(["tests/test_f5_s3_high_requires_owner.py"]);
  });

  it("a deploy-verify failure in the mocked test routes the driver-fixable test-smell repair (no HIL)", () => {
    const fixes = classifyDeployVerifyTestSmell(["tests/test_f5_s3_high_requires_owner.py::test_high_with_owner_inserts_once"], dir, []);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ smell: "backend-test-mock" });
    expect(fixes[0].fix).toMatch(/real DB/);
  });
});
