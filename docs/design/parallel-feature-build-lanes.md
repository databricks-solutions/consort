# Parallel feature build lanes (N features, one agent each, elected at the sprint)

## Context

Consort's TDD build lane is serial by construction. A sprint drives its backlog one feature at a time; each feature builds one story at a time; and a single global claim + single-writer ledger stop a second orchestrator from even starting. The lab storyboard (three agents building Priority / Due dates / Owner at once, each on its own worktree + Lakebase branch) is achieved today only by ad-hoc Claude Code subagents outside the orchestrator. This feature makes "N features, one agent each, each on its own worktree + paired Lakebase branch, each to its own PR" a native, orchestrated capability, with inter-feature conflicts deferred to the delivery/CI lane, and the serial single-lane path left byte-for-byte unchanged.

This is a distinct axis from the two parallelism efforts already in the kit:
- **Per-AC lanes** (`build.parallelAcLanes`, shipped, default off): within one story, independent acceptance criteria fan out. `consort/experiment/ac-lane*.ts`.
- **N-experiment racing** (`docs/design/parallel-per-story-experiments.md`, M0-M8, mostly unwired): one story run as N competing variants, PO promotes/synthesizes one winner.
- **This doc, feature fan-out:** N different features, built concurrently, all kept (each to its own PR).

All three want the SAME executor (worktree + paired branch + subprocess drive + bounded-concurrency pool + per-cwd isolation). The plan generalizes that executor once so the three are consumers, not forks.

## Current serial architecture (verified)

Three nested serialization layers, all confirmed in current `main`:

1. **Sprint loop (the seam).** `consort/intake/orchestrator-sprint.ts:264-312` `runSprint()` is a plain `for (i in features)` loop: `await effects.claimFeature(id)` then `await effects.driveFeature(id)`, blocking until that feature reaches `done` before the next is claimed. The effects are built in `bin/consort/drive.cli.ts:runSprintMode` (659-973); `driveFeature` (887-904) is the blocking `await runDriver(...)` at `bin/consort/drive.cli.ts:900`.
2. **Per-feature build mutex.** `consort/pipeline/story-pipeline.ts:143-151` `StoryPipeline.build_active: string | null` ("the story the single build lane is on. At most one."). `dispatchNext` (328-347) returns `null` if `build_active !== null`. `consort/orchestrator/drive/orchestrator-drive.ts:327-469` `nextTransition` advances `state.buildActive` first (455-463) and only dispatches a new story when the lane is idle; `nextBuildAction` (170-324) runs RED -> GREEN -> REVIEW -> REFACTOR -> deploy-verify -> accept per story.
3. **Global single-drive + single-claim.** `bin/consort/drive.cli.ts:1141-1154` `assertSingleDrive()` refuses a second orchestrator process on a project (protects the single-writer `turns/index.json` ordinal ledger). `.lakebase/workflow-state.json` holds exactly one `feature_id` claim (`docs/design/scm-workflow-state.md`). `resetStaleTerminalPhase` (`drive.cli.ts:897`) and the single-claim trap guards (`:864-872`) exist precisely because this state is shared and serial.

Role agents are spawned as synchronous `claude -p --agent <role>` subprocesses (`consort/orchestrator/drive/claude-runner.ts` `claudeBaseArgs` 415-479, spawn ~113), all operating on ONE working tree and ONE `.consort`/`.lakebase`. Per-cwd isolation of turn metadata/transcript/cost already exists (`claude-runner.ts:213-505`).

The backlog data model has no dependency notion: `consort/config/consort-paths.ts:482-516` `BacklogFeature = { id; size?: TshirtSize }`, `SprintBacklog = { sprint; features: BacklogFeature[] }`. Each feature already has its own `.consort/features/<F>/pipeline.json` and `.consort/features/<F>/stories/<S>/` tree; features share only `.consort/` design-level artifacts, the global `workflow-state.json` claim, and the working tree.

## Why per-lane worktrees dissolve all three invariants

The build lane is serial because of shared mutable state, not merely a loop. The fix is isolation, and the shipped `withAcLane` primitive already provides exactly it:

- `consort/experiment/ac-lane.ts` `withAcLane` (89-181): creates a git worktree (`git worktree add -B`, :102) + a COW Lakebase branch via scm-utils `createBranch` (:119), **copies the gitignored `.lakebase/` + `.env` into the lane worktree** (138-143) so the lane has its OWN `workflow-state.json` + DSN, runs the body, then tears down the branch + worktree on exit even on throw (164-180). `acLaneBranchNames` (77-80) names the branch/worktree.

Because each lane is a separate worktree with its own `consortDir`:
- the single-writer `turns/index.json` ledger becomes one-writer-per-lane (no ordinal straddle),
- the single `feature_id` claim in `workflow-state.json` becomes per-lane,
- `assertSingleDrive()` reads the pid from the lane's own `consortDir`, so lanes never see each other or the parent.

The per-feature `build_active` mutex is untouched: we parallelize ACROSS features, each feature still builds one story at a time inside its lane.

## Design

**One line:** add a sprint-level feature fan-out that runs each independent feature's existing full drive concurrently, each in its own worktree + paired Lakebase branch with its own isolated `.consort`/`turns`/`workflow-state`, bounded-concurrency capped, conflicts deferred to the delivery lane, N=1 and lever-off unchanged.

Two structural moves:

### Move 1: generalize the proven lane executor (one executor, three consumers)
Lift the AC-specific lane machinery to a feature-agnostic core:
- `withAcLane(args, run)` -> `withLane(args, run)` with a `prefix`/`laneId` arg; `acLaneBranchNames(id)` -> `laneBranchNames(prefix, id)`. AC callers pass `prefix="ac-lane"`; behavior identical.
- `consort/experiment/ac-lane-live.ts` `driveScoped` (59-133, hardwired to `consort-drive --only build` for one AC, setting `CONSORT_SCOPE_AC`/`CONSORT_SCOPE_KINDS`/`CONSORT_AC_LANE`) generalizes to `runDriveInLane({ featureId, cwd, lakebaseBranch })` that spawns a full `consort-drive --feature <id>` subprocess to completion (build + deploy-verify + open PR), with no AC scoping env.
- `consort/experiment/parallel-runner.ts` `runExperimentsInParallel` (54-107) is already feature-agnostic; reused verbatim.
- Drop the AC-only logic that does not apply across features: migration-first `serialFirst` ordering, supersession sweep, cycle-record folding (ac-lane.ts 147-162).

This is also the executor the N-experiment roadmap wants at its M4 (`docs/design/parallel-per-story-experiments.md:37`, reusing `optimize-snapshot.ts` + `claude-runner.ts:213-505` + `cutExperiment`). The two converge here.

### Move 2: the feature fan-out coordinator at the sprint seam
Replace the serial feature loop (`orchestrator-sprint.ts:282-310`) with:
1. **Sequential claim phase.** The global claim mutex means paired-branch claims must be minted one at a time. Batch-claim each feature's paired branch up front (serialized on `workflow-state.json`), recording each lane's branch namespace.
2. **Dependency-wave partition.** Partition the backlog into waves: independent features in one wave; a feature with a declared `dependsOn` waits for its predecessor. Default (no deps) = one wave of all features (the lab case).
3. **Bounded fan-out.** Within a wave, run each feature through `withLane` + a `runLanes` coordinator via `runExperimentsInParallel`, capped at `build.parallelFeatureLaneCap` (default 2). Each lane: own worktree, own paired Lakebase branch (forked from masked-parent / the feature-branch parent), own `.consort`/`turns`/`workflow-state`, runs the full feature drive subprocess, pauses that lane on its own gates.
4. **Outcome aggregation.** The coordinator collects per-feature gate/escalation/done outcomes instead of returning on the first (today's `orchestrator-sprint.ts:291-301` early returns). A lane pausing on a gate pauses that lane, not the sprint.
5. **Re-sync at promote.** Lanes merge/promote to the shared feature-branch parent serially at the end (the claim frees only at merge, as today).

Inter-feature migration conflicts are NOT reconciled at build time. Each feature builds green in isolation; a real clash surfaces at the delivery/CI lane per PR (the owner-vs-priority `CheckViolation` the lab demonstrates). No build-time merge resolver.

## Milestones (each independently shippable; serial path preserved throughout)

**M0 - Serial regression lock (tests only).** BDD tests pinning: sprint `for` loop drives features serially; one `feature_id` claim; one `build_active`; sprint halts on first gate/escalation; `assertSingleDrive` refuses a second drive. Tripwire for M1-M7. Files: `tests/bdd/parallel-feature-lanes-serial-regression.test.ts` (new).

**M1 - Generalize the lane primitive (pure refactor).** `consort/experiment/ac-lane.ts`: `withAcLane` -> `withLane` + `prefix` param; `acLaneBranchNames` -> `laneBranchNames(prefix, id)`. Update AC callers (`ac-lane-coordinator.ts`, `ac-lane-live.ts`) to pass `prefix="ac-lane"`. Suite green; AC branch names unchanged.

**M2 - Feature-lane runtime isolation (the correctness crux; live-validated).** Prove one feature builds green inside a `withLane` worktree with its OWN `consortDir` (worktree `.consort`), OWN `turns/index.json`, OWN `.lakebase/workflow-state.json` and DSN, and that a concurrent second lane does NOT trip `assertSingleDrive` (`drive.cli.ts:1141`) or corrupt the parent's `turns` ledger. New `consort/experiment/feature-lane.ts` (`runDriveInLane`). Validate live on one feature. If this holds, M4 is mechanical.

**M3 - Dependency-wave partition (pure, gated).** Add optional `dependsOn?: string[]` to `BacklogFeature` (`consort/config/consort-paths.ts:482`), default absent = independent. A pure `planFeatureWaves(backlog)` returns waves. No deps -> one wave. Serial/N=1 unchanged. Files: `consort/experiment/feature-wave-plan.ts` (new) + `consort-paths.ts` type.

**M4 - The fan-out coordinator (core; own PR + live proof).** New `consort/experiment/feature-lane-coordinator.ts` (`runFeatureLanes`): claim phase, wave planner, `runExperimentsInParallel` over lanes, outcome aggregation. Wire into the sprint seam in `bin/consort/drive.cli.ts:runSprintMode` effects + `consort/intake/orchestrator-sprint.ts:runSprint` behind `build.parallelFeatureLanes` (default off). Cap default 2. N=1 / lever-off take exactly today's serial path. Live-proven on a 2-feature independent sprint.

**M5 - Gate + escalation aggregation.** `orchestrator-sprint.ts:291-301`: a lane pausing on a gate pauses that lane, not the sprint; `runSprintMode`'s gate/escalation reporting (`drive.cli.ts:937-966`) reports per-lane ("feature A at acceptance gate, feature B building") and resumes per-lane. This generalizes the HIL model from sprint-global to per-lane.

**M6 - Dashboard N-lane schema.** Stamp `laneInstance` on `phase.start` events (`turn-recorder`); `apps/dashboard/lib/topology.ts:18,89-100` `laneSteps: Record<LaneId,string[]>` -> keyed by lane instance; `reducer.ts:219-335` `laneCurrent` singular -> array; `types.ts:85-152` `StoryProgress`/`DashboardState` multi-lane; N side-by-side lane cards. This is also the trimmed progressive-reveal dashboard the Capgemini demo needs.

**M7 - Delivery-lane conflict proof.** Confirm two fanned-out features with clashing migrations each go green in isolation and the conflict surfaces at CI per-PR merge, not at build. No new resolver; a confirmation/live test only.

## Config levers (mirror the AC-lane levers)
`consort/config/consort-config-file.ts` (today: `build.parallelAcLanes:71` default false `:143`, `build.parallelAcLaneCap:75` default 8 `:144`, `build.splitAcsByKind:78` default false `:145`; threaded via `resolveProjectSettings` `:136` -> `DriveEffectsConfig` `orchestrator-effects.ts:154-157`):
- `build.parallelFeatureLanes` (boolean, default false).
- `build.parallelFeatureLaneCap` (number, default 2; configurable to 4).

## Reuse map
| Reuse as-is | Generalize | Build new |
|---|---|---|
| `parallel-runner.ts` `runExperimentsInParallel` (54-107) | `ac-lane.ts` `withAcLane`->`withLane` (prefix) | `feature-lane.ts` `runDriveInLane` |
| `claude-runner.ts` per-cwd isolation (213-505) | `acLaneBranchNames`->`laneBranchNames` | `feature-wave-plan.ts` (M3) |
| scm-utils `createBranch`/`deleteBranch` + `cutExperiment` paired fork | `ac-lane-live.ts` `driveScoped`->`runDriveInLane` | `feature-lane-coordinator.ts` (M4) |
| the `beforeAction` hook pattern (`orchestrator-run.ts:48,383`) | - | gate aggregation (M5); dashboard `laneInstance` (M6) |

## Open decisions (recommended defaults)
1. **Grain: feature** (one worktree + paired branch + PR per feature). Confirmed with the owner. Not per-story.
2. **Concurrency cap default 2** (to 4 max). N lanes = N live Lakebase endpoints + N Claude drives at once; matters on quota accounts.
3. **Execution shape: subprocess-per-worktree** (`consort-drive --feature <id>`), reusing the optimize-sweep pattern + `claude-runner` isolation.
4. **Conflicts: deferred to delivery/CI**, never build-time.
5. **Dependencies: opt-in `dependsOn`, default all-independent**; CI is the backstop.
6. **Lever default off**; N=1 and lever-off untouched.

## Verification

### Hermetic (every milestone)
`npm test`; the M0 serial-regression tests must stay green throughout; new per-milestone tests set `build.parallelFeatureLanes` + a 2-feature fixture to exercise fan-out derivation/isolation without cloud.

### Live (M2 + M4 + the whole feature, before shipping) - the required proof
Per "nothing done until live-tested e2e": the feature is proven on a real bed, not hermetic-only.
- **Bed:** a starter project `stockflow-f1-f2-f3-design-complete` (F1 built, F2 + F3 fully designed, not built), on Lakebase via the `fevm-stockflow` Databricks profile, git under the `kevin-hartman` GitHub account. Built by cloning `kevin-hartman/stockflow-f1-design-complete`, following its runbook to create the project (upgrading the kit first if the runbook says so), driving `design` for F2 and F3 to design-complete, then saving per the runbook as `kevin-hartman/stockflow-f1-f2-f3-design-complete`.
- **M2 live:** drive F2's build alone inside a `withLane` worktree; assert own consortDir + own turns ledger + own workflow-state; a concurrent dummy second lane does not trip `assertSingleDrive`.
- **M4 live:** fan out F2 + F3 builds concurrently with `build.parallelFeatureLanes=true`, cap 2; assert two isolated worktrees, two distinct paired Lakebase branches, `peakInFlight=2`, two independent PRs opened, two independent `turns` ledgers (no ordinal straddle), clean teardown, and a serial N=1 control run (F2 alone) byte-identical to today.
- **M7 live:** a migration clash between F2 and F3 (if designed to clash) surfaces at CI per-PR, not at build.
- Gated like the AC-lane live tests (`RUN_LIVE_AC_LANE`-style env + a Lakebase instance), not in default CI. New: `tests/bdd/consort-feature-lane-live.test.ts`.

## Explicitly NOT in scope
No change to the serial N=1 / single-feature drive; no new scheduler (reuse `runExperimentsInParallel`); no build-time conflict resolver (the delivery/CI lane owns conflicts); no change to the per-feature `build_active` one-story-at-a-time mutex.
