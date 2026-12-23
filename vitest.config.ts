import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Tests in templates/** are scaffolded artifacts that ship with USER
// projects (e.g. templates/project/nodejs/tests/app.test.js requires
// supertest and a sibling src/index.js – neither exists in this repo).
// They're meant to run AFTER scaffold, not as part of our test suite.
export default defineConfig({
  test: {
    // Lane worktrees default to ~/.consort/lanes (consort/experiment/lane-root.ts: never the OS temp dir,
    // which macOS reaps). Tests that create real lanes must not litter the home dir, so point the lane root
    // at a throwaway temp dir for the whole run (an explicit override in the environment still wins).
    env: { LAKEBASE_CONSORT_LANE_ROOT: process.env.LAKEBASE_CONSORT_LANE_ROOT ?? mkdtempSync(join(tmpdir(), "consort-test-lanes-")) },
    include: ["tests/**/*.test.ts", "tests/**/*.test.js"],
    // The driver-green setup bundle's code-assets (green + *-seed) are SCAFFOLD FIXTURES: a recorded app
    // tree with its own client tests, meant to run AFTER scaffold (against a real project), NOT as part of
    // our suite , same rationale as templates/**. Exclude every seed code-asset tree so their *.test.* are
    // never collected here (was implicitly tolerated for the green code-assets; explicit now the *-seed
    // trees add react-importing client tests).
    exclude: ["templates/**", "node_modules/**", "dist/**", "tests/integration/live/driver-green-setup/**/code-assets/**"],
    // The git-fixture tests (git-*, github-*) are hermetic but spawn CHAINS
    // of real git subprocesses against tempdir bare repos (init/clone/push/
    // fetch). When the pre-push hook runs the FULL suite with parallel
    // workers, those chains contend for CPU/IO and a single test can cross a
    // tight timeout, flaking the gate and forcing push retries. 5s then 10s
    // both still flaked; 30s gives 3x headroom so a contended run is reliable
    // without meaningfully slowing genuine-hang detection. Per-test overrides
    // for the truly long ones (migrate-live, deploy-end-to-end, etc.) stay in
    // place via their `it("...", fn, 180_000)` annotations.
    testTimeout: 30_000,
    // Coverage scope (feeds the Labs >80% + Codecov requirement). Measures the
    // kit's own TypeScript source (consort/, bin/, integrations/); excludes the
    // committed dist bundle, vendored node_modules, tests, examples, templates,
    // the dashboard app, and prose dirs so the percentage reflects real source
    // coverage. `all: true` counts untested source files as 0 for an honest
    // denominator. Does not affect which tests run (test.include above).
    coverage: {
      provider: "v8",
      all: true,
      reporter: ["text-summary", "lcov"],
      include: ["consort/**/*.ts", "bin/**/*.ts", "integrations/**/*.ts"],
      exclude: [
        "**/*.d.ts",
        "**/*.test.ts",
        "**/dist/**",
        "**/node_modules/**",
        "tests/**",
        "examples/**",
        "templates/**",
        "apps/**",
        "skills/**",
        "commands/**",
        "**/*.config.*",
        // CLI entrypoints are process-boundary glue (argument parsing +
        // dispatch into the consort/ library code, which IS covered). Standard
        // to exclude from coverage. NOTE: drive.cli.ts is an outlier (1076
        // lines carrying real orchestration logic in the entrypoint); extract
        // that into a tested consort/ module as a follow-up rather than leaving
        // it hidden here.
        "bin/**/*.cli.ts",
      ],
    },
  },
});
