// The pre-PR ledger commit (consort-pipeline commit-ledger -> commitTrackedDriveState): the LAST
// story's acceptance lands in the TRACKED features/<F>/pipeline.json after that story's accept commit,
// so without this the merged ledger showed it unaccepted (the action-tracker F1/S3 PR #1 case). It
// commits tracked changes only; untracked run-state (deploy evidence) stays out of the PR.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { commitTrackedDriveState } from "../../consort/pipeline/cycle-record";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), "ledger-commit-"));
  dirs.push(d);
  git(d, "init", "-q", "-b", "feature-f1-meetings");
  git(d, "config", "user.email", "t@example.com");
  git(d, "config", "user.name", "t");
  git(d, "config", "core.hooksPath", "/dev/null");
  mkdirSync(join(d, ".consort/features/F1"), { recursive: true });
  writeFileSync(join(d, ".consort/features/F1/pipeline.json"), '{"S3":"awaiting-acceptance"}\n');
  git(d, "add", ".");
  git(d, "commit", "-q", "-m", "init");
  return d;
}

describe("commitTrackedDriveState", () => {
  it("commits the tracked ledger change and leaves untracked run-state out", async () => {
    const d = repo();
    writeFileSync(join(d, ".consort/features/F1/pipeline.json"), '{"S3":"done"}\n');
    writeFileSync(join(d, ".consort/features/F1/deploy-evidence.json"), "{}\n");
    expect(await commitTrackedDriveState(d, "ledger: commit F1 drive state before the PR")).toBe(true);
    expect(git(d, "show", "HEAD:.consort/features/F1/pipeline.json")).toBe('{"S3":"done"}');
    expect(git(d, "show", "--name-only", "--format=", "HEAD")).toBe(".consort/features/F1/pipeline.json");
    expect(git(d, "status", "--porcelain", "--untracked-files=all")).toBe("?? .consort/features/F1/deploy-evidence.json");
  });

  it("is a no-op when nothing tracked changed", async () => {
    const d = repo();
    const head = git(d, "rev-parse", "HEAD");
    expect(await commitTrackedDriveState(d, "ledger")).toBe(false);
    expect(git(d, "rev-parse", "HEAD")).toBe(head);
  });
});
