import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFeatureLane, resetLaneClaim } from "../../consort/experiment/feature-lane";

// withFeatureLane provisions ONE lane. Its two phases differ ONLY in how the worktree is
// seeded: build checks out the EXISTING feature branch (no baseRef); design seeds a DETACHED
// worktree at baseRef and lets the claim create the branch. These hermetic tests inject the
// git/claim seams and assert that contract (the CLI relies on baseRef threading through).

describe("withFeatureLane worktree seeding", () => {
  it("BUILD lane (no baseRef): checks out the existing feature branch, no createFromRef", async () => {
    const calls: Array<{ branch: string; createFromRef?: string }> = [];
    const ret = await withFeatureLane(
      {
        projectDir: "/proj",
        featureId: "F2-stock-adjustment",
        featureBranch: "feature-f2-stock-adjustment",
        addWorktree: (a) => calls.push({ branch: a.branch, createFromRef: a.createFromRef }),
        removeWorktree: () => {},
        claimFeature: () => {},
      },
      async (ctx) => ctx.featureBranch,
    );
    expect(ret).toBe("feature-f2-stock-adjustment");
    expect(calls).toHaveLength(1);
    expect(calls[0].branch).toBe("feature-f2-stock-adjustment");
    expect(calls[0].createFromRef).toBeUndefined();
  });

  it("DESIGN lane (baseRef set): threads baseRef as createFromRef to seed a detached worktree", async () => {
    const calls: Array<{ branch: string; createFromRef?: string }> = [];
    await withFeatureLane(
      {
        projectDir: "/proj",
        featureId: "F3-inbound-receipt",
        featureBranch: "feature-f3-inbound-receipt",
        baseRef: "c218be5",
        addWorktree: (a) => calls.push({ branch: a.branch, createFromRef: a.createFromRef }),
        removeWorktree: () => {},
        claimFeature: () => {},
      },
      async (ctx) => ctx.featureBranch,
    );
    expect(calls).toHaveLength(1);
    // the design feature branch name still flows through (the claim creates it from the base)
    expect(calls[0].branch).toBe("feature-f3-inbound-receipt");
    expect(calls[0].createFromRef).toBe("c218be5");
  });

  it("claims the feature inside the lane cwd after provisioning, and always tears the worktree down", async () => {
    const claims: Array<{ cwd: string; featureId: string }> = [];
    let removed = false;
    await withFeatureLane(
      {
        projectDir: "/proj",
        featureId: "F4-outbound-pick",
        featureBranch: "feature-f4-outbound-pick",
        baseRef: "deadbeef",
        addWorktree: () => {},
        removeWorktree: () => {
          removed = true;
        },
        claimFeature: (a) => claims.push(a),
      },
      async () => {},
    );
    expect(claims).toHaveLength(1);
    expect(claims[0].featureId).toBe("F4-outbound-pick");
    expect(typeof claims[0].cwd).toBe("string");
    expect(removed).toBe(true);
  });

  it("resetLaneClaim strips the inherited claim to the scaffold-complete baseline, keeping identity", () => {
    const dir = mkdtempSync(join(tmpdir(), "reset-claim-"));
    const p = join(dir, "workflow-state.json");
    try {
      writeFileSync(
        p,
        JSON.stringify({
          $schema: "./scm-workflow-state.schema.json",
          version: 1,
          state: "feature-claimed",
          tier_topology: 2,
          project_id: "stockflow-pdesign",
          feature_id: "F1-stock-visibility",
          branch: "feature-f1-stock-visibility",
          parent_branch: "staging",
          lakebase_branch_uid: "br-purple-breeze-d8jq2j0l",
          claimed_at: "2026-12-14T16:55:49.405Z",
        }),
      );
      resetLaneClaim(p);
      const row = JSON.parse(readFileSync(p, "utf8"));
      // claim stripped
      expect(row.feature_id).toBeUndefined();
      expect(row.branch).toBeUndefined();
      expect(row.lakebase_branch_uid).toBeUndefined();
      expect(row.claimed_at).toBeUndefined();
      expect(row.state).toBe("scaffold-complete");
      // identity preserved (the claim CLI needs it; without the file it errors no-state-file)
      expect(row.project_id).toBe("stockflow-pdesign");
      expect(row.tier_topology).toBe(2);
      expect(row.parent_branch).toBe("staging");
      expect(row.version).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resetLaneClaim is a no-op when the state file is absent (claim surfaces the real error)", () => {
    expect(() => resetLaneClaim(join(tmpdir(), "does-not-exist-xyz", "workflow-state.json"))).not.toThrow();
  });

  it("F-B lanes: propagates the project's trust to the lane worktree, then removes it on teardown", async () => {
    const calls: Array<{ dir: string; trusted: boolean }> = [];
    await withFeatureLane(
      {
        projectDir: "/proj",
        featureId: "F2-x",
        featureBranch: "feature-f2-x",
        addWorktree: () => {},
        removeWorktree: () => {},
        claimFeature: () => {},
        isProjectTrusted: () => true,
        setLaneTrust: (dir, trusted) => calls.push({ dir, trusted }),
      },
      async (ctx) => ctx.cwd,
    );
    // set-true at provision, set-false at teardown, SAME lane dir (no dead ~/.claude.json entry left)
    expect(calls).toHaveLength(2);
    expect(calls[0].trusted).toBe(true);
    expect(calls[1].trusted).toBe(false);
    expect(calls[0].dir).toBe(calls[1].dir);
  });

  it("F-B lanes: NEVER touches trust when the project is untrusted (carries existing trust only, never grants new)", async () => {
    const calls: unknown[] = [];
    await withFeatureLane(
      {
        projectDir: "/proj",
        featureId: "F3-y",
        featureBranch: "feature-f3-y",
        addWorktree: () => {},
        removeWorktree: () => {},
        claimFeature: () => {},
        isProjectTrusted: () => false,
        setLaneTrust: (...a) => calls.push(a),
      },
      async () => {},
    );
    expect(calls).toHaveLength(0);
  });

  it("KEEPS the worktree when the lane body throws (a failed run is never pruned — only a clean success is)", async () => {
    let removed = false;
    await expect(
      withFeatureLane(
        {
          projectDir: "/proj",
          featureId: "F5-boom",
          featureBranch: "feature-f5-boom",
          baseRef: "base",
          addWorktree: () => {},
          removeWorktree: () => {
            removed = true;
          },
          claimFeature: () => {},
        },
        async () => {
          throw new Error("lane body failed");
        },
      ),
    ).rejects.toThrow(/lane body failed/);
    // DIRECTIVE: a worktree is pruned ONLY on a clean success. A thrown (failed) lane body KEEPS the
    // worktree + its forensics for diagnosis; it must NOT be removed.
    expect(removed).toBe(false);
  });
});

// The PERSISTENT lane (interactive cap-1 sprint): a stable worktree reused across `/sprint`
// re-invocations, KEPT alive across a HITL gate halt (so the gitignored .consort gate state survives),
// torn down only on done/failure.
describe("withFeatureLane persistent mode", () => {
  it("keepAlive(result)=true (gate halt): does NOT tear the worktree down", async () => {
    const fresh = join(mkdtempSync(join(tmpdir(), "persist-parent-")), "wt"); // a path that does NOT yet exist
    let removed = false;
    const ret = await withFeatureLane(
      {
        projectDir: "/proj",
        featureId: "F2-stock-adjustment",
        featureBranch: "feature-f2-stock-adjustment",
        persistentPath: fresh,
        keepAlive: (r) => (r as { haltedAtGate?: boolean }).haltedAtGate === true,
        isProjectTrusted: () => false, // skip ~/.claude.json writes in the test
        addWorktree: () => {},
        removeWorktree: () => {
          removed = true;
        },
        claimFeature: () => {},
      },
      async () => ({ haltedAtGate: true }),
    );
    expect((ret as { haltedAtGate?: boolean }).haltedAtGate).toBe(true);
    expect(removed).toBe(false); // kept alive for the resume
  });

  it("REUSE (persistentPath already exists): skips addWorktree + claimFeature; tears down on done", async () => {
    const existing = mkdtempSync(join(tmpdir(), "persist-reuse-")); // EXISTS → reuse
    let added = false;
    let claimed = false;
    let removed = false;
    await withFeatureLane(
      {
        projectDir: "/proj",
        featureId: "F2-stock-adjustment",
        featureBranch: "feature-f2-stock-adjustment",
        persistentPath: existing,
        keepAlive: (r) => (r as { haltedAtGate?: boolean }).haltedAtGate === true,
        isProjectTrusted: () => false,
        addWorktree: () => {
          added = true;
        },
        removeWorktree: () => {
          removed = true;
        },
        claimFeature: () => {
          claimed = true;
        },
      },
      async () => ({ done: true }), // reached done → NOT kept
    );
    expect(added).toBe(false); // reused, not re-provisioned
    expect(claimed).toBe(false); // already claimed in the kept .lakebase
    expect(removed).toBe(true); // done → torn down
  });
});
