# Multi-feature design/build structure: kit findings

Surfaced while standing up a live bed (`stockflow-f1-build-f2-f3-f4-design-complete`): F1 built + promoted to staging, then F2/F3/F4 driven to design-complete, as the iteration bed for the parallel feature build lanes (`parallel-feature-build-lanes.md`). These are real frictions hit during that run (some observed once; flagged). Classified FOLD-NOW (needed to facilitate the current work) vs DEFERRED (capture now, address after the parallel-feature work ships).

Standing constraint: no em-dashes; keep in the kit's voice.

---

## Status — ALL RESOLVED (this pass)

| Finding | Status | Where |
|---|---|---|
| F-A `--only design` leaves corpus uncommitted | FIXED | `cycle-record.ts` commitExperimentCode `featureCorpus`; wired in `drive.cli.ts` |
| F-B headless drives drop the trust allowlist | FIXED | `setup.sh` Step 7z trusts the project at stand-up; lane worktrees carry the project's trust (`feature-lane.ts`); runbook note |
| F-C no design fan-out mode | SHIPPED | `consort-drive --parallel --only design` + `preflight.parallel` |
| F-D single-claim mutex fights multi-feature | DISSOLVED | per-worktree lanes + `resetLaneClaim` |
| F-E park over-counts untracked as dirty; `--to` report | FIXED (a) / NON-BUG (b) | scm-utils `scm-release-claim.ts` ignores RUNTIME_ARTIFACT_IGNORE + untracked; (b) was two correctly-scoped reports |
| F-F upgrade guard has no dormant path | FIXED | `upgrade.cli.ts` reads drive liveness from `.consort/drive.pid`, not next.json |
| F-G CI-runner registration should be a kit helper | SHIPPED | `consort-register-runner` bin; `setup.sh`/runbook Step 6b call it |
| F-H runbook corpus force-add redundant once F-A lands | FIXED | `docs/runbooks/create-snapshot/RUNBOOK-rehydrate-as-new-project.md` item 2 reframed |

Canonical `setup.sh` + rehydrate runbook now live in `docs/runbooks/create-snapshot/` (one source of
truth; snapshots re-sync from there). All held uncommitted pending release + propagation. The original
FOLD-NOW/DEFERRED classification below is kept for the record.

---

## FOLD-NOW (needed to facilitate this work)

### F-A. `--only design` leaves the per-feature design corpus uncommitted
**Observed (3x: F2, F3, F4).** A `consort-drive --feature <F> --only design` run exits 0 with "design complete in N actions (bounded)" and logs "committed the design corpus to the feature branch", but only `.consort/design/ia.md` (the shared design-system edit) is actually committed. The whole per-feature corpus (`feature-spec.*`, `architecture.*`, `db-design.*`, `test-list.json`, `stories/**`, `pipeline.json` — ~47-50 files) is left UNTRACKED in the working tree. Verified against the feature branch tree at the drive's clean exit (before any park). The corpus commit appears to live in the `orchestrator END design (complete)` finalize, which `--only design` stops just before.
**Why it matters:** the deliverable of a design-only drive IS the committed corpus on the feature branch. Leaving it untracked means every feature-to-feature hop strands design work (and trips the `consort-park` dirty-tree guard), so the operator must hand-commit the corpus each time. It also makes the "committed the design corpus" log a faithfulness bug (claims an action that only partially happened).
**Fix:** a `--only design` drive must leave the feature branch with its corpus COMMITTED at design-complete (run the corpus-commit that `END design` performs, or move the corpus commit to the design-complete transition). Fold the log fix in with it.
**Downstream:** if fixed, the rehydrate runbook's snapshot-assembly force-add of the design corpus (item 2) becomes redundant (see F-H).

### F-B. Headless/proxy drives silently drop the project permission allowlist
**Observed (every role turn).** Each spawned role turn logged `Ignoring 14 permissions.allow entries from .claude/settings.json: this workspace has not been trusted.` The agents ran, but on DEFAULT permissions, not the project's `.claude/settings.json` allowlist. On a freshly stood-up / rehydrated project the trust dialog was never accepted, so a `--gates proxy` headless drive loses its allowlist (a latent permission footgun, see `project_headless_agent_permission_footgun`).
**Fix:** `setup.sh` / the rehydrate flow should set `projects["<project-dir>"].hasTrustDialogAccepted: true` in `~/.claude.json` when it stands a project up, so headless drives inherit the allowlist. (Applied by hand to the current bed to unblock the remaining drives.)

---

## DEFERRED (capture; address after the parallel-feature work)

### F-C. No "design a set of features to design-complete" mode (design fan-out)
The CLI offers `--feature <id> --only design` (one feature) and `--sprint` (planning only); there is no `--sprint <s> --only design` to drive every backlog feature to design-complete, each on its own branch, no build. Designing F2/F3/F4 required: design one, `consort-park`, checkout staging, repeat. This is the design-side mirror of the build fan-out in `parallel-feature-build-lanes.md`; fold it into (or alongside) that work.

### F-D. The single-claim mutex fights multi-feature work at rest
One `feature_id` claim at a time; design-complete does not free it; so each feature-to-feature hop needs a `consort-park`. This is the same global-claim serialization the parallel-feature-lanes design dissolves with per-worktree isolation. It IS the parallel-feature work, not a prerequisite; noting it as the shared root cause.

### F-E. `consort-park` over-counts untracked runtime as dirty, and `--to` misreported the target
Park refused with `dirty-working-tree` on untracked runtime/logs (`correspondence.jsonl`, sprint-planning, `next.json` churn), forcing `--force`. It should distinguish tracked-modified (genuine strand risk) from untracked runtime (safe). Separately, `consort-park --to F3-inbound-receipt` reported `switchedTo: "staging"` (not F3) in both the F2 and F3 hops — a likely repoint bug in `--to`.

### F-F. `consort-upgrade`'s clean-stop guard has no dormant / build-complete path
The guard accepts only `awaiting_human` or `primary_action.kind === "done"`; a feature at `complete -> promote` (an action, not a gate) is refused with no `--force`/dormant override (`parse()` takes only `--pid`/`--project-dir`/`--consort-dir`). Hit on the build-complete snapshot (resolved by actually promoting F1). The rehydrate runbook's assumption "a dormant snapshot runs at a clean stop" holds for design-complete snapshots (awaiting_human) but NOT build-complete ones (promote-pending). Both the guard and that runbook note need a dormant path (verify no live drive via the drive pid-file, not via `next.json`).

### F-G. CI-runner registration should be a kit helper
`setup.sh --skip-runner` quietly leaves promotion CI dead; the rehydrate runbook's Step 6b is a 30-line hand-run bash blob. A `consort-register-runner <project>` one-shot (reused by setup.sh and rehydrate) would remove the sharp edge hit when promoting F1.

### F-H. Runbook snapshot-assembly corpus force-add is redundant once F-A lands
The rehydrate runbook force-adds the design corpus during snapshot assembly (items 2-3) precisely because the drive leaves it uncommitted (F-A). Once F-A commits the corpus on the feature branch, drop the force-add from the runbook so there is one source of truth for "the corpus is committed."
