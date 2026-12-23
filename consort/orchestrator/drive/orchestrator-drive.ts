// Orchestrator-as-deterministic-driver, phase 1: the per-story DESIGN lane as a
// pure state machine.
//
// The orchestrator's routing is deterministic: given the recorded state, the
// next action is a pure function of priors. nextDesignAction computes the single
// next DESIGN-lane action from a snapshot of the breakdown + each story's design
// progress + its gate. No I/O, no model: the effectful driver (a later phase)
// reads the state off disk, calls this to decide, performs the action, and
// records it (the phase/handoff log emitted as code, not prose-instructed model
// behavior, so observability can never be silently dropped).
//
// The streaming invariant the LLM kept violating (batching every story's ACs at
// once) is structural here: the function always advances the FIRST not-yet-gated
// story in breakdown order, so exactly one story is ever in design at a time and
// the spec-author is invoked per story. See
// docs/design/refactor/orchestrator-deterministic-driver.md.


// The workflow vocabulary (types + pure predicates) lives in the sibling workflow/ layer; this engine
// imports what it needs DOWN from there and RE-EXPORTS the whole vocabulary so the many existing
// importers of orchestrator-drive keep resolving every symbol unchanged.
import { SPEC_DEFECT_REOPEN_CAP } from "../../experiment/spec-defect-reopen.js";
import {
  type DesignDriveState, type DriveAction, type StoryBuild, type DriveState, type WorkflowAction, type DeployState,
  escalationPreempt,
} from "../workflow/workflow-vocabulary.js";
export * from "../workflow/workflow-vocabulary.js";

/**
 * UI track: the project design guide (the UX Designer's output) is a hard
 * prerequisite for building any UI. True when the UI track is on, the feature is
 * broken down (the UX Designer needs the spec), and the guide is not on disk
 * yet. Used BOTH in the design lane and (hoisted) in nextTransition before the
 * build lane dispatches, so a pre-gated story still waits for the guide.
 */
export function uxDesignerPending(s: {
  uiTrack?: boolean;
  breakdownDone: boolean;
  designGuideReady?: boolean;
}): boolean {
  return !!s.uiTrack && s.breakdownDone && !s.designGuideReady;
}

/**
 * Compute the next design-lane action from the recorded state. Pure.
 *
 * Order of precedence:
 *   1. Break the feature down if not done.
 *   2. Advance the FIRST story (in breakdown order) whose gate is not yet approved,
 *      through: ACs -> IA refine (UX; the first story that needs it bounces up to
 *      establish the project design guide + ia.md skeleton, then refines per story)
 *      -> architecture -> DBA -> tests -> reflect -> surface -> approve.
 *   3. When every story's gate is approved, the design lane is complete.
 */
export function nextDesignAction(state: DesignDriveState, opts: { featureReconcile?: boolean } = {}): DriveAction {
  if (!state.breakdownDone) {
    return { kind: "invoke-role", role: "spec-author", mode: "breakdown" };
  }

  for (const story of state.storyOrder) {
    const v = state.stories[story];
    // A story absent from the snapshot is treated as fresh (nothing designed).
    if (v?.gateApproved) continue; // done designing; move on
    const design = v?.design ?? {
      hasAcs: false,
      specRevisePending: false,
      iaRefined: false,
      iaProjectable: false,
      architectAnnotated: false,
      architectProjectable: false,
      dbaDesigned: false,
      testListReady: false,
      testListConforms: true,
      iaConforms: true,
      reflectionPassed: false,
      reflectionVerdictWritten: false,
    };

    // Re-invoke the spec-author when it has no ACs yet (first draft) OR a scoped spec revise cleared only
    // its flagged AC(s) and they are not yet re-authored (the other ACs stay intact on disk). Both run
    // BEFORE the architect, so the re-authored AC is re-annotated by its owner, not reconstructed.
    if (!design.hasAcs || design.specRevisePending === true) return { kind: "invoke-role", role: "spec-author", story };
    // UX IA refinement (UI track only): refine ia.md for THIS story's surfaces
    // before the architect tags E2E layers (so layers land against IA-named
    // screens/forms). Project deterministically (no turn) when the story adds no
    // new surface; else a live ux turn. Mirrors the architect's project/live split
    // below. A non-UI project has no IA to refine, so this is skipped entirely.
    if (state.uiTrack && !design.iaRefined) {
      // No project style system / ia.md skeleton yet (the planning establish was
      // skipped): author it HERE first — bounce up to the UX plan-role (establish the
      // design-guide + ia.md skeleton), then drop back to this story's per-story IA
      // refinement on the next derivation. The establish is reached THROUGH this refine
      // step, after the story's ACs, never as a standalone step that preempts the design
      // lane's breakdown -> ACs -> refine order.
      if (uxDesignerPending(state)) return { kind: "invoke-role", role: "ux-designer", mode: "establish" };
      if (design.iaProjectable) return { kind: "project-ia-notes", story };
      return { kind: "invoke-role", role: "ux-designer", mode: "ia", story };
    }
    // Architect step: PROJECT the per-AC notes from the canon when the story maps
    // cleanly (no turn); otherwise dispatch the architect live – to author the
    // feature architecture.json on the first story, or clean a novel story + amend
    // the canon (the architect-canon-gap self-heal handles a mis-projection later).
    if (!design.architectAnnotated) {
      if (design.architectProjectable) return { kind: "project-architect-notes", story };
      return { kind: "invoke-role", role: "architect-reviewer", story };
    }
    // Deterministic pre-reflect AC↔IA gate (#3): the architect has now declared each
    // E2E AC's ui_seams, so check they are all named in ia.md BEFORE the dba/test-strategist
    // /reflect run. A gap flags reflect-ia-defect → a bounded ia-revise to the ux-designer
    // (re-refine ia.md), caught here instead of a full LLM-reflect lap (the dominant live
    // lap driver: 2 of 3 stories lapped on exactly this class). Fail-open (vacuously true
    // with no ia.md / no declared seams), so it never pre-empts a correct design.
    if (!design.iaConforms) return { kind: "flag-ia-nonconformance", story };
    // DBA step: once the architect has annotated the story, the DBA realizes the
    // physical schema (db-design.json) before the test list is built. The probe
    // satisfies this without a turn for a not-service_backed feature (nothing to
    // realize), so a trivial feature skips straight to the test strategist.
    //
    // `dbaDesigned` is FEATURE-level (checkDbDesign over the shared feature
    // architecture.json + db-design.json; it takes no story), so a LATER story's
    // architect extending the schema flips it false for the WHOLE feature. The
    // `!gateSurfaced` guard keeps that re-realization from firing under an already
    // surfaced (earliest-unapproved) story and mis-attributing a sibling's schema
    // work to it — the story still IN design (not surfaced) picks it up and owns the
    // label. A surfaced story's design is frozen pending its gate; a reconcile/reflect
    // reopen resets it to "designing" (clears gateSurfaced), so a genuine reopen
    // re-enters here. (The last story's dba always runs before that story surfaces, so
    // no feature ends surfaced-everywhere with the schema still stale.)
    if (!design.dbaDesigned && !v?.gateSurfaced) return { kind: "invoke-role", role: "dba", story };
    if (!design.testListReady) return { kind: "invoke-role", role: "test-strategist", story };
    // Deterministic pre-reflect gate: the cheap structural conformance checks
    // (client-kind↔layer, e2e coverage, jsdom-vacuous assertion) gate the revise
    // loop BEFORE the LLM reflect, so a structural defect the test-strategist
    // (re)authored is flagged deterministically — no LLM lap. Flagging routes the
    // bounded revise via the existing smell/escalation machinery.
    if (!design.testListConforms) return { kind: "flag-testlist-nonconformance", story };
    // Pre-build reflection: the Navigator critiques the (now complete) spec +
    // test-list BEFORE the human spec gate + the build. On findings it flags a
    // spec-level smell that the escalation machinery routes back to the owning
    // author (bounded one revise, then HITL) BEFORE this returns again; here we
    // only advance once the critic has PASSED the story.
    if (!design.reflectionPassed) return { kind: "invoke-role", role: "navigator", story, buildMode: "reflect" };
    if (!v?.gateSurfaced) return { kind: "surface-gate", story };
    // STREAMING (the full drive, per-story-experiment lifecycle): approve each story's gate as it
    // finishes, so build/deploy/promote can stream per story. featureReconcile DEFERS this approval: the
    // /design bound designs the WHOLE feature first, so it holds every approval until the one
    // feature-complete reconcile has run — then approves. (Per-story mode gets its cross-story feedback
    // organically at build time, so it needs no feature-complete pass; see nextDesignOnlyTransition.)
    if (!opts.featureReconcile) return { kind: "approve-gate", story };
    // featureReconcile: leave this story surfaced-not-approved and advance the others.
  }

  // /design bound only (featureReconcile): every story is now surfaced OR approved. If any still awaits
  // approval, run the feature-complete SYMMETRIC cross-story reconciliation FIRST — the whole set checked
  // against itself (closing the asymmetry where the first-designed story was never checked against its
  // later siblings). A blocking defect writes the owning story's reflect smell (reconcile-gate), reopening
  // it via the revise-route BEFORE it was ever approved. Multi-story only; a fully-approved feature (no
  // pending approval) never re-runs it. THEN approve each surfaced story's gate.
  if (opts.featureReconcile) {
    const pendingApproval = state.storyOrder.filter((id) => !state.stories[id]?.gateApproved);
    if (pendingApproval.length > 0 && state.storyOrder.length >= 2 && state.reconcilePassed !== true) {
      return { kind: "invoke-role", role: "navigator", buildMode: "reconcile" };
    }
    if (pendingApproval.length > 0) return { kind: "approve-gate", story: pendingApproval[0] };
  }

  return { kind: "design-complete" };
}

/** The next build-lane action for the story the lane is on. */
function nextBuildAction(story: string, b: StoryBuild): WorkflowAction {
  // SURGICAL post-acceptance repair (the PI8 class): the story is already accepted +
  // merged, and the repair CLI appended ONE covering test-list item (+ re-froze the
  // test_list gate). Close the gap by RE-USING the ordinary Navigator-RED -> Driver-GREEN
  // steps on the (merged) feature branch — no re-cut, no re-accept. testsWritten/codeWritten
  // flip exactly as in a normal build (the appended item is pending, so testsWritten is
  // false until the Navigator writes its RED, then codeWritten false until the Driver greens
  // it); once green, complete-repair restores the story to done. This pre-empts the whole
  // experiment/accept machinery below, which a repair must not re-run.
  if (b.repairPending) {
    if (!b.testsWritten) return { kind: "invoke-role", role: "navigator", story };
    if (!b.codeWritten) return { kind: "invoke-role", role: "driver", story };
    return { kind: "complete-repair", story };
  }
  if (!b.experimentCut || b.experimentStale) {
    // A re-cut after a discarded experiment re-forks the polluted paired branch. A STALE
    // experiment (still active, but its design was re-authored under it – the withdraw-gate
    // + set-status hazard) is treated the same: re-fork clean off the feature branch so the
    // superseded design's code/tests cannot ride into the merge. Both re-cuts reset the
    // stale paired branch; a fresh first cut does not.
    return b.experimentDiscarded || b.experimentStale
      ? { kind: "cut-experiment", story, resetStaleBranch: true }
      : { kind: "cut-experiment", story };
  }
  // Per-AC RED -> GREEN -> REVIEW -> REFACTOR: each AC completes its full cycle
  // before the next AC's first test is written. The per-story BUILD list is
  // grouped by AC (scopeToStory), so once an AC's tests are all green its REVIEW
  // (Navigator, against architecture + design guide) and any REFACTOR (Driver)
  // fire HERE, ABOVE the test-writing/greening steps below. That ordering is the
  // whole point: were these checks below `testsWritten`, the Navigator would jump
  // to the next AC's RED test before the just-greened AC was reviewed/refactored,
  // batching all refactors to the end of the story. reviewAc/refactorAc are
  // per-AC (firstReviewPendingAc / firstRefactorPendingAc): each only fires for
  // an AC whose tests are ALL green, so a half-built AC is never reviewed.
  // Story granularity (default): the Navigator REVIEWs the WHOLE story in one
  // turn and the Driver REFACTORs it in one turn (no `ac`), instead of cycling
  // per AC. Placed, like the per-AC checks, ABOVE the RED/GREEN steps so a
  // green story is reviewed/refactored before the lane advances to acceptance.
  // Refactor-verify supersession self-heal (pre-empts the refactor-pending re-route
  // below: a failed refactor verify leaves refactored_at unstamped, so
  // refactorStoryPending stays true; these checks must run FIRST so the failure
  // routes to a bounded Navigator assess instead of blindly re-refactoring). A
  // refactor-verify break may be a PRIOR test this story legitimately supersedes;
  // the Navigator assesses (flag superseded -> Driver permissively refactors ONLY
  // those, OR veto -> genuine regression escalates), then ONE honest re-verify.
  // A per-AC LANE skips REVIEW + REFACTOR entirely (the whole block below). Per the fan-out
  // design these run ONCE at story-close on the MERGED result, not per lane — a lane's unscoped
  // refactor verify runs the full story suite and fails on sibling ACs built in OTHER lanes
  // (the serial-first AC can then never close, so the fan-out never happens). The lane does
  // RED/GREEN (below) and then `complete`s; the top-level drive reviews/refactors the merged story.
  if (!b.isAcLane) {
    if (b.refactorVerifyAssessEligible) return { kind: "invoke-role", role: "navigator", story, buildMode: "assess-refactor" };
    if (b.refactorVerifyRefactorPending) return { kind: "invoke-role", role: "driver", story, buildMode: "refactor-superseded" };
    if ((b.loop ?? "story") === "story") {
      if (b.reviewStoryPending) return { kind: "invoke-role", role: "navigator", story, buildMode: "review" };
      if (b.refactorStoryPending) return { kind: "invoke-role", role: "driver", story, buildMode: "refactor" };
    } else {
      if (b.reviewAc) return { kind: "invoke-role", role: "navigator", story, buildMode: "review", ac: b.reviewAc };
      if (b.refactorAc) return { kind: "invoke-role", role: "driver", story, buildMode: "refactor", ac: b.refactorAc };
    }
  }
  // Reactive supersession trigger: an open AC whose GREEN verify failed + has not
  // been assessed routes the Navigator to ASSESS the failure (flag prior tests
  // the AC supersedes -> the Driver then permissively greens them, OR confirm a
  // genuine regression -> escalate). Pre-empts the Driver's plain green re-attempt
  // below so the same failing verify is not blindly re-run.
  // Test-RESILIENCE RE-AUTHOR (the flaky-test authoring self-heal): the GREEN smell gate flagged a
  // non-resilient test the Navigator authored. Route the Navigator to RE-AUTHOR it (edit it resilient)
  // BEFORE the generic assess — it is the author's own defect, bounded one-shot, then re-verify.
  if (b.reauthorResilienceAc) return { kind: "invoke-role", role: "navigator", story, buildMode: "reauthor", ac: b.reauthorResilienceAc };
  if (b.assessGreenAc) return { kind: "invoke-role", role: "navigator", story, buildMode: "assess", ac: b.assessGreenAc };
  // The Navigator assessed a driver-fixable regression + recorded a fix directive:
  // route a bounded Driver REPAIR turn (diagnosis + directive injected). One shot,
  // then the honest-GREEN backstop escalates with the diagnosis. Pre-empts the
  // Driver's plain green re-attempt below.
  if (b.repairRegressionAc) return { kind: "invoke-role", role: "driver", story, buildMode: "repair", ac: b.repairRegressionAc };
  // Pure-supersession re-GREEN: the Navigator ASSESSED the green-failure and flagged
  // prior tests this AC supersedes (superseded-tests.json), with NO genuine regression
  // to repair. The Driver permissively re-greens – the SAME honest GREEN as the plain
  // path below – but this turn is LABELED green-superseded so the recorder writes a
  // distinct dir the replay filter + corpus guard drop (per-turn verify is trusted at
  // replay, so this assess->re-green detour never re-dispatches). Runs AFTER repair so
  // a mixed verdict (supersession + regression) takes the repair path, which does both.
  if (b.greenSupersededAc) return { kind: "invoke-role", role: "driver", story, buildMode: "green-superseded" };
  // The Navigator assessed the failure as a SPEC-DEFECT: the failing TEST (or its NFR) is itself
  // wrong — unrealistic/unsatisfiable/FLAKY — not a code regression. The Driver cannot fix a test
  // that is wrong (it would just overwrite good code), and the test-list is frozen in-build, so this
  // must go BACK to the design lane. Surface a raise-to-hil recommending the proportionate go-back
  // (`consort-reopen-story --from <specDefectFromRole>`), NOT a Driver repair. Idempotent: the marker
  // persists, so this re-derives until the human reopens (which clears the green-failure).
  if (b.specDefectAc) {
    const scope = b.specDefectFromRole ?? "test-strategist";
    // Bounded autonomous go-back: tear the experiment down and reopen from the named role (the
    // Navigator's remedy is the re-author brief). Past the cap the same diagnosis raises below.
    if ((b.specDefectReopens ?? 0) < SPEC_DEFECT_REOPEN_CAP) {
      return {
        kind: "reopen-spec-defect",
        story,
        fromRole: scope,
        reason: `spec-defect on ${b.specDefectAc}: re-author from the ${scope}`,
      };
    }
    return {
      kind: "raise-to-hil",
      source: "spec-defect",
      reason:
        `The failing test/NFR for ${b.specDefectAc} is a SPEC-DEFECT (the test is wrong, not the code) — ` +
        `revise it in the design lane, do NOT repair the code. Recommended: reopen this story from the ` +
        `${scope} (consort-reopen-story --from ${scope}), re-author, and rebuild. The drive already reopened it ` +
        `${SPEC_DEFECT_REOPEN_CAP} time(s) automatically and the re-authored test still failed as a spec-defect.`,
      story,
    };
  }
  // CONFIRMED unfixable regression (issue #200): the Navigator assessed the failure
  // as a genuine regression with NO fix directive (the assess contract: omit --fix
  // when it needs a human / a design change / a spec change). Without this route
  // the state falls through every branch and the drive re-dispatches doomed Driver
  // green attempts for the full fixAttempts budget (3 x ~150s opus turns) before
  // the cap escalates. Escalate DIRECTLY with the diagnosis instead. Idempotent:
  // the marker persists, so this re-derives until the human resolves (reopen /
  // manual fix clears the green-failure).
  if (b.greenUnfixableAc) {
    return {
      kind: "raise-to-hil",
      source: "green-unfixable",
      reason:
        `The GREEN-verify failure for ${b.greenUnfixableAc} was assessed as a genuine regression that is ` +
        `NOT driver-fixable (no fix directive – it needs a human or a design change). Escalating directly ` +
        `with the diagnosis instead of burning bounded Driver re-attempts that cannot fix it (issue #200). ` +
        `Diagnosis: ${b.greenUnfixableDiagnosis ?? "see the green-failure record"}`,
      story,
    };
  }
  // Test-list-driven RED/GREEN handoff for the current (un-reviewed) AC's tests:
  // !testsWritten -> Navigator writes the next pending RED; !codeWritten ->
  // Driver greens the open RED. With the AC-grouped list, "next pending" is
  // always in the current AC until it is green (then the checks above pre-empt).
  if (!b.testsWritten) return { kind: "invoke-role", role: "navigator", story };
  if (!b.codeWritten) return { kind: "invoke-role", role: "driver", story };
  // A per-AC LANE is DONE once its scoped AC(s) are RED/GREEN complete (reached here): it
  // exits so the coordinator folds its branch into the merge and fans out / resumes. It does
  // NOT run story-close deploy-verify / accept — those run ONCE on the MERGED result in the
  // top-level drive. (Without this a lane would run the full-suite deploy-verify and fail on
  // sibling ACs built in other lanes — the fan-out deadlock.)
  if (b.isAcLane) return { kind: "complete", story, laneExit: true };
  if (!b.awaitingAcceptance) return { kind: "await-acceptance", story };
  // Deploy-verify self-heal: the deploy ran but verify FAILED as shared-state
  // CONTAMINATION (fails the full feature suite, passes in isolation – a prior
  // test that does not own its DB state, e.g. an absolute whole-table aggregate).
  // The deploy step suppressed the terminal escalation into a one-shot marker
  // instead. Route it BEFORE re-deploying so the same fragile test is not re-run
  // blindly: one story-level Navigator ASSESS-DEPLOY turn (confirm the fragile
  // set + write scope directives) -> one Driver SCOPE-DEPLOY turn (refactor those
  // tests to own their state) -> the re-deploy below re-verifies. The one-shot
  // bound lives in the marker + the deploy step: after the single assess+scope,
  // a still-failing re-deploy is NOT re-suppressed, so it writes the terminal
  // escalation and the escalation pre-empt halts to the HIL (no spin).
  if (b.deployVerifyAssessEligible) return { kind: "invoke-role", role: "navigator", story, buildMode: "assess-deploy" };
  if (b.deployVerifyRefactorPending) return { kind: "invoke-role", role: "driver", story, buildMode: "refactor-deploy" };
  // Teeth: a story cannot be accepted (merged) until its deploy verified
  // (reachable + verify.passed). Re-deploy until it does; a story that never
  // verifies surfaces as a stall, not a silent merge of broken software.
  if (!b.deployVerified) return { kind: "await-acceptance", story };
  if (!b.accepted) return { kind: "accept", story };
  return { kind: "complete", story }; // built + accepted -> free the lane
}


export function nextTransition(state: DriveState): WorkflowAction {
  // Escalation pre-empts everything: it never false-greens past the problem or
  // silently stalls (the await-acceptance spin). Shared with the design-only bound.
  const preempt = escalationPreempt(state);
  if (preempt) return preempt;

  if (state.phase === "planning") {
    const p = state.planning ?? { proposed: false, estimated: false, requestsAuthored: false };
    // Intake FIRST: the Spec Author proposes FROM product-overview.md + nfrs.md, so intake must
    // exist before anything else. Headless the Human Proxy has already deposited the recorded seeds
    // (intakeReady true), so this is a no-op; a fresh interactive project has none (intakeReady
    // false) and the drive surfaces the PO intake step to help the human author them. Fires ONLY on
    // an EXPLICIT `false`: absent/undefined (legacy + hermetic states) is treated as satisfied, so
    // every existing run is byte-identical (same convention as `committedEstimated === false`).
    if (p.intakeReady === false) return { kind: "invoke-role", role: "product-owner", mode: "intake" };
    // UX establish UNDER the intake gate: once intake is drafted (brief + product-overview exist),
    // the UX Designer authors the project style system + IA skeleton FROM them, BEFORE the intake
    // gate is approved — so the human approves the design-guide + ia.md together with the brief they
    // derive from (the gate's artifact set widens; NO new gate). UI track only, once (skipped when
    // the guide already exists). A project that reaches design without it self-heals via the
    // design-lane lazy fallback. Fires only on an EXPLICIT intakeReady true (the brief exists), so
    // legacy/hermetic states (intakeReady undefined) are byte-identical.
    if (p.intakeReady === true && state.uiTrack && !state.designGuideReady) {
      return { kind: "invoke-role", role: "ux-designer", mode: "establish" };
    }
    // Intake drafted but NOT yet approved: PARK at the intake gate so the human reviews / edits /
    // requests changes on product-overview/nfrs/design-brief BEFORE the Spec Author proposes from
    // them. Headless the Human Proxy approves it (intakeApproved true), so replay/CI never park.
    // Fires ONLY when intake is ready AND explicitly unapproved (absent/undefined = satisfied).
    if (p.intakeReady === true && p.intakeApproved === false) return { kind: "approve-intake-gate" };
    if (!p.proposed) return { kind: "invoke-role", role: "spec-author", mode: "propose" };
    // The Architect t-shirt-sizes the candidates before the PO commits, so the
    // PO can pick a backlog that fits sprint capacity (the team's estimation).
    // `--no-sizing` (p.skipSizing) drops this step: proposed -> author-requests
    // with no estimate action, for a backlog small enough not to need sizing.
    if (!p.skipSizing && !p.estimated) return { kind: "invoke-role", role: "architect-reviewer", mode: "estimate" };
    // BACKLOG gate: the human picks WHICH sized proposals enter the sprint + commits
    // them (requested.json). PARK here until committed — headless the Human Proxy
    // commits the recorded selection (backlogCommitted true, so replay/CI never park);
    // interactively the drive stops and surfaces the backlog gate. Distinct from the
    // authoring turn below: this is the SELECTION, that is the drafting. Fires ONLY on an
    // EXPLICIT false: absent/undefined (legacy + hermetic literal states) is treated as
    // satisfied, so every existing run is byte-identical (same convention as intakeApproved).
    if (p.backlogCommitted === false) return { kind: "approve-backlog-gate" };
    // The metered Product Owner turn authors a feature-request.md per COMMITTED feature.
    // A recorded seed already copied at the gate makes requestsAuthored true (the turn
    // never fires — byte-identical replay); only ABSENT (live) requests are authored here.
    if (!p.requestsAuthored) return { kind: "invoke-role", role: "product-owner", mode: "author-requests" };
    // After the PO commits, size the COMMITTED feature(s) by their real ids so
    // sync-backlog can stamp a per-sprint size (the candidate FP estimate above is
    // keyed to proposal ids that never reconcile to the intake-drawn committed
    // ids). Fires on EVERY sprint whose committed features are not yet sized ,
    // including a re-plan that reused the standing proposals+candidate-estimates.
    // `--no-sizing` (skipSizing) drops this too. `committedEstimated===false` only
    // (absent = legacy/single-sprint states that never set it, treated as done).
    if (!p.skipSizing && p.committedEstimated === false)
      return { kind: "invoke-role", role: "architect-reviewer", mode: "estimate-committed" };
    // The sprint plan gate is the HITL checkpoint between planning + execution.
    // It locks the backlog (human live / Human Proxy headless) before any
    // feature is driven; "pass on a re-plan" = re-approve the standing backlog.
    if (!p.gateApproved) return { kind: "approve-plan-gate" };
    return { kind: "planning-complete" };
  }

  if (state.phase === "deploy") {
    const d = state.deploy ?? { deployed: false, gateApproved: false };
    // REBASE-AND-REVISE before the feature deploy: integrate the completed feature onto its parent tier
    // (which may have moved on while it was built) so the deploy verifies the INTEGRATED code + schema.
    // Absent flags (legacy/hermetic states) skip it, so those derivations are unchanged.
    if (d.integrationBlocked) {
      return {
        kind: "raise-to-hil",
        source: "integration",
        reason:
          "Rebasing the feature onto its parent tier left conflicts the Navigator could not plan a resolution for " +
          "(features/<F>/integration.json lists them; the working tree holds the conflict markers). Resolve them, " +
          "`git add` the files, then re-run consort-integrate --feature <F> after marking the marker revised.",
      };
    }
    if (d.integrationAssessEligible) return { kind: "integration-heal", role: "navigator", mode: "assess-rebase" };
    if (d.integrationRevisePending) return { kind: "integration-heal", role: "driver", mode: "revise-rebase" };
    if (d.integrationNeeded && !d.deployed) return { kind: "integrate-parent" };
    if (!d.deployed) return { kind: "deploy" };
    // Feature-ship deploy-verify self-heal (the F1-ship halt): a feature-level
    // verify that failed on shared-state contamination routes the SAME
    // assess -> scope -> re-deploy loop as a per-story deploy, but at FEATURE
    // scope (no story), BEFORE the deploy gate. The re-deploy clears the marker
    // on pass; a repeat failure (one-shot spent) falls through to the terminal HIL.
    if (d.verifyAssessEligible) return { kind: "deploy-verify-heal", role: "navigator", mode: "assess-deploy" };
    if (d.verifyRefactorPending) return { kind: "deploy-verify-heal", role: "driver", mode: "refactor-deploy" };
    if (!d.gateApproved) {
      // Re-verify-after-fix (issue #198): the deploy RAN but the evidence records
      // verify.passed=false – an approve can NEVER clear stale failed evidence (the
      // gate refuses it), so deriving approve again is the exact "repeated without
      // advancing" stall. Route ONE bounded re-verify (re-run deploy+verify, which
      // rewrites the evidence); a still-failing verdict after that retry is a
      // terminal HIL with the recovery, never another approve.
      if (d.verifyPassed === false) {
        if (d.reverifyAttempted) {
          return {
            kind: "raise-to-hil",
            source: "deploy-verify-failed",
            reason:
              `The feature deploy-verify still fails after a re-deploy + re-verify ` +
              `(deploy-evidence.json records verify.passed=false). This needs a human, not another approve: ` +
              `inspect the evidence's verify output, fix the cause, then re-run ` +
              `\`./scripts/lk consort-deploy --target local --feature <F>\` (kill any stale ` +
              `deploy server first: \`lsof -tiTCP:8000 | xargs kill\`) and approve the deploy gate.`,
          };
        }
        return { kind: "deploy-verify-reverify" };
      }
      return { kind: "approve-deploy-gate" };
    }
    // Deploy (local working-software check) done -> enter the promote phase.
    return { kind: "deploy-complete" };
  }

  if (state.phase === "promote") {
    // Take the accepted feature through PR review, then merge it up to the parent
    // tier. PR review (prepare-pr -> wait-ci) comes BEFORE the human's `promote`
    // gate, which comes BEFORE the merge (the actual promotion). The SCM CLIs
    // advance the SCM ladder (pr-ready -> ci-green -> merged); the merge releases
    // the feature into staging in git + Lakebase, so the next sprint forks from a
    // populated parent.
    const pr = state.promote ?? { prReady: false, ciGreen: false, prApproved: false, merged: false };
    if (!pr.prReady) return { kind: "prepare-pr" };
    if (!pr.ciGreen && pr.ciFailure && pr.ciFailure !== "repushed") return nextCiFailureAction(pr.ciFailure, state.deploy);
    if (!pr.ciGreen) return { kind: "wait-ci" };
    if (!pr.prApproved) return { kind: "approve-promote-gate" };
    if (!pr.merged) return { kind: "merge" };
    return { kind: "done" };
  }

  if (state.phase === "done") return { kind: "done" };

  // phase === "feature": stream design + build.
  // UI-track prerequisite: the project design guide must exist before ANY UI is
  // built. Run the UX Designer (once, after breakdown) BEFORE the build lane can
  // dispatch a story, so a story whose spec gate is already approved still waits
  // for the guide rather than building UI against a guide that does not exist.
  // Idempotent: skipped once design-guide.json is on disk.
  if (uxDesignerPending(state)) {
    return { kind: "invoke-role", role: "ux-designer", mode: "establish" };
  }
  // 1. Finish/advance the story the build lane is already on.
  if (state.buildActive) {
    return nextBuildAction(state.buildActive, state.stories[state.buildActive].build);
  }
  // 2. Lane idle: dispatch the EARLIEST not-yet-accepted story, if its gate is approved. The build
  //    lane never overtakes an earlier unaccepted story: when that story is back in design (a reopen
  //    withdrew its gate) it is designed first (step 3), because a later story builds ON it. Skipping
  //    past it built S2 while S1 was in design, so S2's GREEN implemented S1's surface.
  for (const story of state.storyOrder) {
    const v = state.stories[story];
    if (v?.build.accepted) continue;
    if (v?.gateApproved) return { kind: "dispatch", story };
    break;
  }
  // 3. Otherwise advance the design lane (reusing the design sub-machine).
  const design = nextDesignAction(toDesignView(state));
  // 4. Design lane exhausted + nothing left to build => every story is accepted.
  if (design.kind === "design-complete") return { kind: "feature-complete" };
  return design;
}

/** Project a full DriveState down to the design sub-machine's view. */
function toDesignView(state: DriveState): DesignDriveState {
  return {
    breakdownDone: state.breakdownDone,
    storyOrder: state.storyOrder,
    uiTrack: state.uiTrack,
    designGuideReady: state.designGuideReady,
    reconcilePassed: state.reconcilePassed,
    stories: Object.fromEntries(
      Object.entries(state.stories).map(([id, v]) => [
        id,
        { gateApproved: v.gateApproved, gateSurfaced: v.gateSurfaced, design: v.design },
      ]),
    ),
  };
}

/**
 * The next DESIGN-LANE-ONLY action: design every story through its spec gate,
 * never dispatch a build. Backs the `/design` Tier-2 bound (`--only design`),
 * which must design ALL stories without building any, unlike nextTransition
 * which streams build the moment a story's gate is approved. Reaches
 * `design-complete` when every story is gate-approved.
 */
export function nextDesignOnlyTransition(state: DriveState): WorkflowAction {
  // Same escalation pre-empt as the full transition: a reflect defect (or any
  // spec-level smell) must route to revise-route / raise-to-hil, NOT re-loop the
  // flagging design turn. Without this the pure design sub-machine re-returns the
  // reflect turn on an unresolved defect until the stall guard fires.
  const preempt = escalationPreempt(state);
  if (preempt) return preempt;
  // The /design bound designs the WHOLE feature before any build, so it is the ONLY mode that runs the
  // feature-complete symmetric reconcile (featureReconcile: it surfaces every story, reconciles, THEN
  // approves). The streaming full transition does NOT — it builds per story, so a cross-story defect
  // surfaces organically at a later story's build + its incremental cross-story-context covers the rest.
  return nextDesignAction(toDesignView(state), { featureReconcile: true });
}

/** A failed CI run (CI is the ONE full-regression gate; the local feature deploy verifies only the
 *  feature's own tests). Re-run the FULL suite locally so the deploy-verify self-heal classifies and
 *  repairs the failure, re-verify the repair once, then push it. A failure the full local suite does not
 *  reproduce, or one no route repairs, needs a human. */
export function nextCiFailureAction(
  status: "reverify" | "verified" | "redeployed",
  d: DeployState | undefined,
): WorkflowAction {
  if (status === "reverify") return { kind: "ci-failure-reverify" };
  if (d?.verifyAssessEligible) return { kind: "deploy-verify-heal", role: "navigator", mode: "assess-deploy" };
  if (d?.verifyRefactorPending) return { kind: "deploy-verify-heal", role: "driver", mode: "refactor-deploy" };
  if (d?.verifyPassed === false) {
    if (status === "verified" && d.verifyHealRefactored) return { kind: "ci-failure-reverify" };
    return {
      kind: "raise-to-hil",
      source: "ci-failed",
      reason:
        "The PR's CI failed and the full suite fails locally too, with no self-heal route that repairs it " +
        "(features/<F>/deploy-evidence.json holds the verify output; features/<F>/ci-failure.json the CI run). " +
        "Fix the cause on the feature branch, then re-run the drive.",
    };
  }
  if (status === "verified") {
    return {
      kind: "raise-to-hil",
      source: "ci-failed",
      reason:
        "The PR's CI failed but the FULL suite passes locally: a CI-only failure (runner, environment, secrets, " +
        "or a test that behaves differently in CI). features/<F>/ci-failure.json holds the failed checks.",
    };
  }
  return { kind: "ci-repush" };
}
