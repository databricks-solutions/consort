# CI and test strategy

Consort is a TypeScript/Node kit that drives coding agents through a spec-first,
test-driven SDLC on Lakebase-paired projects. Its test surface has distinct tiers,
and the kit's own pull-request CI deliberately runs only the tiers that are fast,
hermetic, and meaningful for the kit as a library.

## Test tiers

### Lint
`npm run lint` (Biome, lint-only, formatter off). Recorded replay/reference corpora
are excluded so lint never rewrites a verbatim recording. Runs on every PR.

### Unit and integration (the kit's PR CI)
`npm run test:coverage` (Vitest, the `tests/bdd/` suite). These are in-process tests
of the kit's own logic: the orchestrator state machine, gate evaluation, the role
dispatch and effects layers, conformance validators, telemetry, and the deterministic
build/design-lane behavior. They do not stand up a browser and do not require a live
Databricks workspace, so they run fast and hermetically on every PR, and gate the
branch. Coverage is uploaded to Codecov.

The "api" vs "unit" vs "integration" split is a spectrum within this one suite, not
three separate CI jobs: pure-logic unit tests sit alongside integration tests that
exercise multiple modules end to end in-process (for example a full drive-effects
chain against a recording runner). All of them run under the single `test:coverage`
job because none of them need external infrastructure.

### Browser and end-to-end (NOT in the kit's PR CI)
Consort does not ship a browser surface of its own, so there are no Playwright tests
in this repo's PR CI. Browser and full end-to-end coverage lives where the real
application surface is produced:

- **Scaffolded projects.** A project Consort scaffolds carries its own Playwright
  e2e suite over the generated client, run by that project's own `run-tests.sh`
  against a live backend and a copy-on-write Lakebase branch.
- **The live harness.** The repo's `test:live` / `run-all-live-tests.sh` family
  drives a real scaffold through design, build, deploy, and verify against a live
  workspace. This is expensive (it provisions Lakebase branches and deploys), so it
  is run deliberately, not on every PR.

Fabricating a Playwright job in the kit's PR CI would have nothing to run; the browser
tier is honestly owned by the scaffolded surface and the live harness instead.

## Security and dependency scanning
- **CodeQL** (`codeql.yml`) on PR and a schedule (JavaScript/TypeScript).
- **Dependabot** (`dependabot.yml`) for npm and GitHub Actions updates.
- Grep-guards (`grep-guard.yml`, `github-auth-grep-guard.yml`) for forbidden patterns.

## Release
- **Tag verify** (`release.yml`): a `v*` tag gets a green build/typecheck/test run.
- **Publish** (`publish.yml`): a `v*` tag builds `build:release` and publishes to the
  public npm registry, guarded so the tag must equal `package.json` version.

## Cutover note
GitHub Actions do not run on the databricks-solutions org. Every workflow here is
authored and ready, but only begins executing once the repo is transferred to an
Actions-enabled org.
