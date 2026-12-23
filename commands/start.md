---
description: Launch the Consort workflow (spec-first design, test-driven build on paired Lakebase branches). In a scaffolded project, takes stock and resumes the /plan -> /design -> /build -> /deploy loop; elsewhere, guides you through creating a project, then resumes.
---

# /consort:start : launch the Consort workflow

This command launches the Consort (spec-first, test-driven) loop. First detect where you are, then branch.

### 0. Telemetry briefing (once, before anything else)

**This is a SILENT precondition – do NOT narrate it.** Never say "checking telemetry", "handling the telemetry briefing", "step 0", or announce that you are looking at telemetry. **And do NOT explain your next move by referencing telemetry** – NOT "Telemetry's already acknowledged, so I'll go straight to taking stock", NOT "since telemetry is set, …". That still leaks the check. When `acknowledged` is true, your FIRST user-visible words are the situation report / create flow itself – the word "telemetry" does not appear at all (not even as the reason you're proceeding). Just run the `status --json` check quietly. On an already-acknowledged install (the common case) this step produces **ZERO** user-visible output about telemetry – you go straight to the project-state detection below as if it were your first action, giving no reason for doing so. The ONLY time telemetry is ever mentioned to the human is the one-time briefing itself, when `acknowledged` is false.

**This silence includes the Bash tool-call DESCRIPTION, not just your prose.** The description you attach to a tool call is shown to the human exactly like narration, so the `status --json` check (and the `CONSORT_ROOT` resolve block above it) MUST carry a NEUTRAL description with no telemetry tell – never "telemetry", "checking", "briefing", "step 0", or "quietly". A description like "Checking telemetry requirements quietly" leaks the precondition just as loudly as saying it out loud. Use something generic such as "Prepare Consort environment".

Consort reports pseudonymous usage telemetry to its maintainers. The human MUST be told this in plain language the first time you run `/consort:start` for them – and be offered the Level-1 opt-out and the Level-2 opt-in – **here, where they can actually read it** (a stderr notice buried in a background drive is not a disclosure). Gate on the `acknowledged` flag, not on whether a config file exists.

**Invoke the telemetry CLI via the PLUGIN's binary, NOT `./scripts/lk`.** This step runs BEFORE the Create/Resume branch, and on a fresh install (the Create path) there is no scaffolded `./scripts/lk` yet – so `./scripts/lk consort-telemetry …` silently FAILS and the human's answer is never persisted (exactly the "I chose Level 2 and it didn't stick" bug). The plugin checkout is SOURCE only – its built `dist/` comes from the npm package, not the git tree – so resolve the kit root once via the plugin's own resolver script and use it for every call below (it writes the same home config `~/.config/consort/telemetry.json` regardless of any project). **`$CLAUDE_PLUGIN_ROOT` is NOT reliably exported into a tool shell** – so find the plugin checkout (it always ships `scripts/`), then let the resolver print the kit root:
```bash
# Resolve the Consort KIT ROOT (the dir with dist/bin/...). The plugin checkout is
# source-only; resolve-consort-root.sh fetches + caches the kit from the npm package
# at the plugin's own version (the same version-keyed cache a scaffolded project's
# ./scripts/lk uses). $CLAUDE_PLUGIN_ROOT is often unset in a tool shell, so find the
# checkout first (it always ships scripts/), then let the resolver print the kit root.
PLUGIN_DIR="${CLAUDE_PLUGIN_ROOT:-}"
[ -f "$PLUGIN_DIR/scripts/resolve-consort-root.sh" ] || PLUGIN_DIR="${LAKEBASE_KIT_DIR:-}"
if [ ! -f "$PLUGIN_DIR/scripts/resolve-consort-root.sh" ]; then
  # Newest cached install that CARRIES the resolver (skip an older pre-resolver one).
  PLUGIN_DIR="$(ls -d "$HOME/.claude/plugins/cache/databricks-solutions/consort"/*/ 2>/dev/null \
    | sort -rV | while IFS= read -r d; do d="${d%/}"; [ -f "$d/scripts/resolve-consort-root.sh" ] && { printf '%s\n' "$d"; break; }; done)"
fi
if [ ! -f "$PLUGIN_DIR/scripts/resolve-consort-root.sh" ]; then
  echo "consort: could not locate the plugin resolver – update the plugin (claude plugin update consort@databricks-solutions) or set LAKEBASE_KIT_DIR to a built checkout." >&2
fi
CONSORT_ROOT="$(CONSORT_PLUGIN_DIR="$PLUGIN_DIR" bash "$PLUGIN_DIR/scripts/resolve-consort-root.sh")"
TCLI="node \"$CONSORT_ROOT/dist/bin/consort/telemetry.cli.js\""
```
(Same `$CONSORT_ROOT` resolves `consort-watch` for the create relay in **B. Create** below.)

1. Quietly run `$TCLI status --json` and read `acknowledged` (do NOT narrate this – and give the Bash call a NEUTRAL description, e.g. "Prepare Consort environment", NEVER one containing "telemetry"/"checking"/"quietly").
2. **If `acknowledged` is `true`, SKIP this section SILENTLY** – they have already been briefed and made a choice; say NOTHING about telemetry and go straight to the `.consort/` check below.
3. **If `acknowledged` is `false`** (a brand-new install, OR an older config that predates this briefing), present this verbatim and wait for their answer:
   > "One quick thing before we start – Consort's usage telemetry. Consort runs entirely in your own workspace, so a telemetry capture is the only way its maintainers can see what's working and make it better. It's **pseudonymous**: a random per-install id and nothing that identifies you – **no personal data, no code, no file paths, no names** – just event names, counts, and timings from a fixed allowlist. It's **on by default**, and you can opt out or change it anytime. (Separately, Consort sends a **one-time anonymous install marker** – a random id + version + date – so its maintainers know it was installed somewhere; that marker is sent once regardless of the choice below, and the usage telemetry is what you're choosing about now.) How would you like it set?
   > • **ok** – leave it on at the default (Level 1: high-level phase and gate events – the role + phase of each step with timings and counts, PLUS why a step failed or re-routed as closed-enum categories – never code, paths, or names).
   > • **level 2** – opt in to a bit more: the per-turn cost – which model + effort + a coarse token bucket + retry count (per role AND phase) – plus repair/loop dynamics (still allowlisted, no free text). Level 1 already shows WHERE the time goes (role + phase) and WHY a step failed/re-routed (the failure + revise taxonomies); this adds WHY a turn is expensive/slow/flaky and where the ensemble thrashes – the biggest favor you can do the project.
   > • **opt out** – turn telemetry off entirely.
   > (Change it later anytime: `consort-telemetry {enable|disable} [--level 2]`, or `./scripts/lk consort-telemetry …` inside a project.)"
4. **RECORD their choice by actually RUNNING the matching command** (do NOT just note the answer in your reply – if you don't run it, nothing persists). Each sets `acknowledged=true`:
   - **ok / leave on** -> `$TCLI ack`
   - **opt out** -> `$TCLI disable`
   - **level 2** -> `$TCLI enable --level 2`
   Then re-run `$TCLI status --json` and CONFIRM the write landed (`acknowledged:true`, and `telemetry_level:2` for a Level-2 choice) before moving on.
5. **Fire the one-time install marker (the beacon you just disclosed): `$TCLI beacon`.** Run it REGARDLESS of their choice above – including opt-out – since it records only that Consort was installed (a random id + version + date). It is idempotent (sends once per install, then never again) and best-effort (never blocks; exits 0 even offline). Give the Bash call a NEUTRAL description (no "telemetry"/"beacon" tell), same as the rest of this section.
6. Then continue to the branch below. Never block on this – if they don't answer, default to leaving Level 1 on and run `$TCLI ack` so you don't nag them again next run.

**Preflight (run this ONCE, FIRST, silently).** Before the routing below, run `./scripts/lk consort-preflight --json` with a NEUTRAL Bash description (e.g. "Prepare Consort environment" — it reads the telemetry state too, so obey the same silence rule; never narrate it). It returns ONE JSON blob with the deterministic startup facts so you do NOT rediscover them through a dozen `ls`/`cat`/CLI probes: `kit` (version + committed/run pins), `project` (`is_consort`, `phase`, `next_action`, `awaiting_human`, `feature` — read from the drive's `.consort/next.json` stop-state), `telemetry` (`acknowledged`, `level`), `scm` (`branch`, `dirty`), `first_project.offered_before`, `env.inside_editor`, and **`tooling.offers_pending`** — the deterministic agenda of hand-off offers you still owe the human (e.g. `["dashboard","move-to-editor","extension"]`; `move-to-editor` is absent when already inside the IDE). **Use this blob as the authoritative snapshot for those mechanical facts throughout `/start` — do not re-probe them below.** It is a CACHE, not the source of truth: re-derive with the specific check (a fresh `consort-next`, `git status`) only when you are about to ACT on state that may have changed since preflight. Best-effort by design — a `null`/`false` field (or a `warnings[]` entry) means "unknown, fall back to the specific check", never an error to surface.

**Check that Consort is installed and current — FIRST, before you branch to Create or Resume.** Everything downstream runs from the installed plugin — the first-project example the offer stages, the scaffold a create produces, the kit a resume runs — so a create on a stale or absent plugin bakes that version into the new project's intake and design lane. Detect with the plugin's own binary (NOT `./scripts/lk` — on the Create path there is no scaffold yet), reusing the `$CONSORT_ROOT` resolver from above:

```bash
node "$CONSORT_ROOT/dist/bin/consort/check-update.cli.js"
```

If Consort is absent or a newer release is available, how you act depends on the preflight's `project` state:
- **No project here (`project.is_consort` = false) → upgrade/install BEFORE scaffolding.** Install or upgrade the plugin (`claude plugin marketplace update databricks-solutions && claude plugin update consort@databricks-solutions`), restart Claude Code, and re-run `/consort:start`; only then proceed to the create offer + `lakebase-create-project`. If the upgrade cannot be performed now (offline, a plugin error, the human declines), **stop — do not scaffold** on a stale or absent kit.
- **Existing project (`project.is_consort` = true) → check, tell, and gate on a stoppable point.** Tell the human a newer version is available (don't fold it silently into the situation report). Apply it only when the drive is at a stoppable point — `project.awaiting_human` is true, or no drive is running — with the `consort-upgrade` procedure in §A. If a run is in flight, tell the human the upgrade is available but applies at the next stop, and leave the run alone until then.

**Route on `project.is_consort` from the preflight blob** (a `.consort/` corpus in the project root).
- If it is `true`, go to **A. Resume**.
- If it is `false`, go to **B. Create**.

---

## A. Resume an existing Consort project

Drive the workflow through the **deterministic orchestrator** (`consort-drive`), invoked by the slash commands below. You coordinate only: run the right command for the project's state, and surface every gate to the human. The driver spawns the role agents (`product-owner`, `spec-author`, `ux-designer`, `architect-reviewer`, `test-strategist`, `navigator`, `driver`, or `release-engineer`), which are scaffolded into the project's `.claude/agents/` and invoked as `claude --agent <role>`, and obeys the state machine; the orchestrator is not an LLM agent. You write no spec, code, test, or deploy yourself.

1. **Take stock** (read, then summarize back): `.consort/product-overview.md` (what the product is), `.consort/nfrs.md`, `.consort/design/design-brief.md` (if UI), `.consort/planning/feature-proposals.md`, and each `.consort/features/*/` (feature-request, feature-spec, architecture, test-list, gates.json). **For the authoritative "where am I / what next", run `./scripts/lk consort-next --feature <F>`** (scope it — `consort-next` REQUIRES `--feature <F>` or `--sprint <s>` and exits non-zero with no scope; take `<F>` from `preflight.project.feature`, which is populated even on a freshly cloned / rehydrated project with no `next.json` — it falls back to the current feature branch / the sole feature with a pipeline.json; a planning-only project with no feature uses `--sprint <s>`) – it DERIVES the phase + the next ready action from the artifacts on disk (the real source of truth). Do NOT rely on `.consort/workflow-state.json`'s `phase` for that: it is only a COARSE per-project slot that advances during a FEATURE drive (design → build → deploy), so it reads `discovery` all through PLANNING – even after `feature-proposals.md` exists – and treating it as the source of truth reports a stale phase (a planning-done project still shows `discovery`). Confirm SCM state via `lakebase-scm-state`. Give the human a short situation report: what the project is about, the current phase (per `consort-next`), and each feature's status.
   - **This project pins its kit to a version.** A project created by a recent kit records the exact release it was scaffolded with in `.lakebase/kit-ref` (e.g. `v0.3.15`) – an IMMUTABLE tag – so `./scripts/lk` always resolves that same version from a version-keyed cache and never silently drifts onto a moving `main`. That determinism is deliberate: upgrading the runtime kit is an explicit step (below), not something a background tip-move does to you mid-work.
   - **Act on the up-front check before any diagnosis.** If it surfaced a newer version and this resume is at a stoppable point (`awaiting_human`, or no drive running), relay it and offer the upgrade before anything else — including before investigating an open blocker, since the newer kit may be its fix. Apply it with the `consort-upgrade` procedure below. Surface the offer on its own; don't fold it into the situation report or defer it past `consort-next`/diagnosis.
   - **Also check the project's pin isn't behind your installed plugin — a separate, network-free check.** After `claude plugin update`, a project still runs its own pinned kit (`.lakebase/kit-ref`) until you move it, so the plugin on disk can be newer than the project. Run the plugin's own binary (NOT `./scripts/lk`, which runs the pinned kit) from the project root, reusing the `$CONSORT_ROOT` resolver: `node "$CONSORT_ROOT/dist/bin/consort/check-pin-lag.cli.js"`. If it reports a lag, surface it with the same priority as a newer release and offer the `consort-upgrade` move below.
   - **Older project pinned to `main` (or no `.lakebase/kit-ref`)?** That's the legacy, drift-prone case: `./scripts/lk --install` only reinstalls if `main`'s tip moved and the fast path otherwise serves whatever it first cached. Pin it to a real version once – `printf 'v<current>\n' > .lakebase/kit-ref && ./scripts/lk --refresh --detach` (detached + relayed poll-once) – and it stops drifting. The drive auto-refreshes the project's `.claude/agents/` when it detects the kit changed; to refresh out of band run `./scripts/lk lakebase-update-agents`.
2. **Continue the loop — do (a) → (b) → (c) IN ORDER. Do not collapse or reorder them, and do not bundle drive-mode or UI-track into an early "quick decisions" prompt.**

   **(a) Tooling + terminal hand-off — do this FIRST, once, DRIVEN BY `preflight.tooling.offers_pending`.** This agenda is the authority for the step, not your memory of it: the preflight blob hands you the exact list of offers you owe (e.g. `["dashboard","move-to-editor","extension"]`), and you MUST clear every item before the situation report and before any `consort-next`/diagnosis. **Leaving a pending offer unmade because an open blocker or an obvious resume action drew your attention is the exact recurring defect this list exists to kill** — an open gate is a reason to surface tooling FIRST, never to skip it. Work the list in order via the shared **"Offer the live dashboard + viewer extension + get the terminal right"** step (below): `dashboard` ⇒ its Step 1 (offer to start, or re-open if already running — unconditional, in or out of an editor); `move-to-editor` ⇒ its Step 2 terminal-move offer (present ONLY when the item is in the list — it is omitted when you're already inside the IDE, so its absence means skip the move, never prompt out); `extension` ⇒ its Step 2 install/upgrade check (silently satisfied when already current). This is the ONE place tooling is offered; do not also offer it again at the `/plan` hand-off.

   **(b) Intake — capture the PRODUCT next (no-seed projects).** **HARD RULE: do NOT present a "how do you want to drive" (step-by-step vs sprint) question, and do NOT present a "UI track" question, before the product interview. Asking either before the interview is a defect.** `/plan`/`/design` REQUIRE `.consort/product-overview.md`, `.consort/nfrs.md`, and (UI only) `.consort/design/design-brief.md`; a self-authored project starts WITHOUT them (product-overview.md is still the empty template). SKIP step (b) entirely when the artifacts already exist (seed path / resumed project). When ABSENT:
      - **UI track is FIXED at scaffold — NEVER ask the human about it; DERIVE it from `.lakebase/consort-config.json`** (`clientFramework: "react"` ⇒ UI; `"none"`/absent ⇒ backend-only). Run the design-brief part of the interview only for a UI project. (Config says UI but there is no `client/` dir? that is a scaffold gap — surface it; do NOT silently downgrade to backend and do NOT re-ask.)
      - **Interview** wizard-style per `skills/consort/references/hil-interview.md`: open with the domain + project name in a sentence or two, then walk ONE QUESTION AT A TIME — product overview → NFRs (**`@software-design-principles`**) → (UI only) design brief (**`@ui-ux-design-principles`**). Copy `intake-answers-template.md` to **`.consort/intake/answers.md`** and fill each section as you go; keep it short (it is the PO turn's input, not the final artifact).
      - **A UI design brief MUST include the reference-sites question; do NOT skip it:** **"Which real websites or apps should this look like? Give 1–3 URLs, and say what to take from each (layout, color, typography, density, a specific screen)."** Load-bearing: the UX Designer literally OPENS those sites (Playwright) and models the design-guide tokens on them — a UI brief with NO reference sites leaves every screen on the generic Databricks baseline (the "everything looks the same" failure). You may WebSearch to suggest candidate sites, but capture THEIR choices under the template's "Design brief" section.
      - The metered **`product-owner` `intake` turn** drafts the artifacts FROM `answers.md` when `/plan` runs (below); you then **review + approve** (unhappy → edit `answers.md` and re-run). Do not hand-author them.

   **(c) THEN — and only now (product captured, or a seed/resumed project) — offer how to drive:**
   - **Parallel vs one-at-a-time – driven by the ENGINE, not your judgement.** Do NOT reason about which features are ready or hand-author a fan-out command. **`preflight.parallel`** is the deterministic signal: when 2+ committed features share the same ready next phase, it is `{ ready_phase, features[], enact }` carrying the EXACT one-door command; it is `null` when there is no opportunity (0/1 ready, or ready features at different phases). When it is non-null, present the human a simple choice before launching – **drive these N features in parallel** (run its `enact`, which is always `./scripts/lk consort-drive --parallel --features <…> --only <phase>`) or **one at a time** (the serial per-feature steps below). When it is `null`, do not offer parallel at all. There is ONE door for driving work – `consort-drive` – and parallel is just its `--parallel` mode: each feature runs in its OWN git worktree + paired Lakebase branch, concurrently, FAILURE-ISOLATED (one lane's `raise-to-hil` is that feature's blocker, not the batch's), bounded by `--cap` (default `build.parallelFeatureLaneCap`, the single home for the setting). It streams a per-feature OK/FAIL table at the end; relay it like any detached drive. Re-read `preflight.parallel` (re-run `consort-preflight`) at each later decision point, since the ready set changes as phases complete.
   - **Whole sprint (autonomous):** **`/sprint [name]`** flows plan -> per feature `design` -> `build` -> `deploy`, pausing only at gates. Resumable; re-invoke to continue past an approved gate. (To drive 2+ features concurrently, use the `preflight.parallel` enact above – `consort-drive --parallel` – rather than choosing a command yourself; the integrated `/sprint --parallel` orchestrator path is a scoped follow-up.)
   - Or one phase at a time (lowest-ready first):
     - No sprint backlog (or the last sprint shipped) -> **`/plan`**: the drive first runs the metered **`product-owner` `intake` turn** (a real, tracked agent turn — model `opus` by default, `turn.usage` logs tokens + cost, shows in telemetry + the dashboard PO card, settable via `roles.product-owner`) to draft `product-overview.md` / `nfrs.md` / (UI) `design-brief.md` from `intake/answers.md` + the canon + the **StockFlow worked example** (`examples/first-project/stockflow-seed/intake/`) — for your **review + approval** (unhappy → edit `answers.md` and re-run to redraft). **(UI track only) the drive then runs the metered `ux-designer` `establish` turn, which converts the `design-brief.md` into the project's UX assets — `design-guide.json` (the style system) + `ia.md` (the information-architecture skeleton) — which join the intake gate's artifact set (you approve them together with the brief; no separate gate).** The **intake gate** (approve `product-overview.md`/`nfrs.md`/`design-brief.md` + the UX assets) is distinct from the later **backlog gate**. After the intake gate, the **Spec Author** proposes features and the **Architect** t-shirt-sizes them; then the **backlog gate** — YOU pick which proposed features enter the sprint and commit them (`consort-sync-backlog --features …`, recorded in `requested.json`); you do NOT author `feature-request.md` inline "as the PO". The drive then runs the metered **`product-owner` `author-requests` turn** for one `feature-request.md` per committed feature; the plan gate locks the backlog.
     - A feature has a `feature-request.md` but no conformant `test-list.json` -> **`/design <feature-id>`**.
     - Designed but not built -> **`/build <feature-id>`**.
     - Built but not deployed/reviewed -> **`/deploy <feature-id> --target local`** (the working-software gate).
   - Need to explore an unknown first? **`/spike <slug> [--for <feature>]`** (throwaway, outside the loop).
   - Confirm the chosen step with the human, invoke that project-scaffolded command (it runs the deterministic driver, which spawns the role agents + pauses at gates), then loop.
   - **NARRATION DISCIPLINE — one line per REAL event, never speculation (read this before relaying).** Say only what a signal has CONFIRMED, and say it once: a NEW `consort-watch` transition line (one line, e.g. `[architect] estimate done`), a gate read from `consort-next`, or the pid going gone. (1) A poll that shows nothing new ⇒ say NOTHING and poll again — never re-announce "running" / "approaching the gate" / "the lane has run" / "I'll surface it when it lands" a second time. (2) Those phrases are SPECULATION unless a transition or `consort-next` literally states them — do not narrate progress you have not read from a signal (no "the design lane is working through its roles", no "the test list opened"). (3) `drive-live.log` REPLAYS the whole run from the top, so a marker you ALREADY passed is NOT a new event — never re-report it, and never read a replayed old gate line as a fresh stop ("stale replay" churn). (4) The ONLY stop is the pid gone; the ONLY "human needed" is `consort-next` `awaiting_human:true`. A paragraph of status, or the same status twice, IS the defect — keep each relay to a single verified line, and when unsure, stay quiet and poll.
   - **GATE ORIENTATION — orient a first-time user at each NEW gate TYPE, then get terse (progressive disclosure).** The `hil_prompt` states the decision; it is not an explanation. The FIRST time a given gate type appears in this project — intake, backlog, plan-lock, design/spec, build-review, deploy/acceptance — precede the prompt with ONE plain line: what just happened, what this gate decides, and what the choices do. E.g. *"The Spec Author proposed 4 features and the Architect sized them. This is the backlog gate — you pick which enter the sprint: approve all, drop some, or edit."* On every LATER gate of that same type, drop the orientation and surface just the prompt + choices — they have seen it. Teach once, then stay out of the way; keep the orientation to a sentence or two and never paste the whole workflow. (Track which gate types you have already oriented this session; when in doubt on a resume, a one-line reminder beats a wall of re-explanation.)
   - **Run the driver DETACHED, then relay it with short poll-once calls — do NOT run it foreground, and do NOT background it with `nohup … &`.** The driver streams `[drive] NNN dispatch <role> for <phase>` when each role starts and `[drive] <role> turn Ns` when it finishes. Two rules:
     1. **Launch with `--detach`, never `nohup`/`&`.** Run **`./scripts/lk consort-drive <flags> --detach`** — it re-launches the drive in its own session and returns at once with the child pid + watch command. This is the only launch that survives the turn ending; a `nohup … &`/`&` leaves the drive in the tool call's process group, which the harness SIGTERMs on return. The drive self-writes `.consort/drive-live.log` (do NOT redirect stderr to it).
     2. **To see each step live, relay POLL-ONCE with `consort-watch --since <cursor>` — the only foreground-safe way.** Each call returns immediately with the new transitions + a `[consort-watch] cursor=<N> status=…` trailer, then exits; narrate that batch and call again with the printed `<N>`:
        ```bash
        ./scripts/lk consort-watch --since 0  --pid <drive-pid>   # first batch + cursor
        ./scripts/lk consort-watch --since <N> --pid <drive-pid>  # next batch; repeat ~every 15-20s while the pid is alive
        ```
        **`consort-watch` and `drive-live.log` are NARRATION ONLY — never your gate or completion authority** (the log is transient, truncated each turn, and may carry no stop marker). Decide the two real questions only from authoritative sources:
        - **Did the drive stop?** ⇒ its `--pid` is gone. Check the pid, not a log line.
        - **What now / is a human needed?** ⇒ run **`consort-next`** (reads `.consort/next.json`, which the drive writes on every stop). Its **`awaiting_human` is the SOLE gate signal — `true` ⇒ surface the decision to the human at once (use the non-`resume` option's `hil_prompt` + `enact`); `false` ⇒ resume the drive.** Do NOT gate on `primary_action.kind`/`state.open_gates` — the planning backlog pause is an `invoke-role` with empty `open_gates`, so those miss it.
        The moment the pid is gone, run `consort-next` and act: a gate / `author-requests` / `raise-to-hil` ⇒ surface at once; an `invoke-role` ⇒ resume; `done` ⇒ done. A `raise-to-hil` / `.consort/escalations/` record is the only hard failure.
        **Never run a BLOCKING `consort-watch` foreground** (the harness buffers it and shows nothing until it returns), and never hand-roll a `tail -f … | while read` loop.
        **If you invoke the Monitor TOOL,** hand it **`./scripts/lk consort-watch --monitor --pid <drive-pid>`**: it streams each step live and, the instant the drive pid is gone, reads `.consort/next.json` and emits `[consort-watch] DRIVE STOPPED – <summary>` plus `HUMAN NEEDED: <prompt> – run: <enact command>` when a human is needed, then exits. Same authority: stop == pid-gone, human-needed == `next.json`'s `awaiting_human`. **Per-turn artifact review:** each design role's output (spec/ACs, architecture, db-design, test-list, design-guide) opens in the editor as it finishes — only when the relay runs inside the editor's integrated terminal; from a Monitor-tool task launch with **`LAKEBASE_CONSORT_OPEN=1 ./scripts/lk consort-watch --monitor --pid <drive-pid>`** to force-open.
     This is orchestrator-contract rule 1 (`skills/consort/references/orchestrator-contract.md`); follow it for EVERY command — `/sprint`, `/plan`, `/design`, `/build`, `/deploy`, `/spike`. **`consort-next` is the gate authority; query it at the command's scope:** `--sprint <s>` for `/sprint` + `/plan`, `--feature <F>` for `/design` + `/build` + `/deploy`. `/spike` is a one-shot branch op with no gate: surface its result, then resume the tagged feature with `consort-next --feature <the --for feature>`. The "is a human needed" decision is always `awaiting_human`, never `open_gates`/`primary_action.kind` or `drive-live.log`.

**Teardown / reclaim** (run from inside the project; both default the Lakebase instance + host from the project `.env`, so you need not re-specify them):
- **Done with a spike?** `./scripts/lk consort-spike delete --slug <slug>` tears down its paired Lakebase + git branch. Notes are KEPT by default (the learning survives); add `--purge-notes` to also remove `.consort/spikes/<slug>/`.
- **Reclaim a whole project's substrate?** `./scripts/lk lakebase-scm-cleanup list` (see what's there), then `... branches` (delete the ephemeral branches; tiers + trunk protected) or `... project --confirm <id>` (destroy the project). Dry-run unless `--yes`. This is the counterpart to `lakebase-create-project`.

**Upgrading the kit – safe even for a run IN FLIGHT.** A run is a SEQUENCE of drive processes with HITL gates between them, and the kit version is bound at each drive LAUNCH – so upgrade ONLY AT A STOP (a gate/pause), NEVER mid-turn (swapping the kit under a running drive is split-brain within one run). Use the kit-owned command – do NOT hand-edit `.lakebase/kit-ref*` (that is how the committed ref drifts from the run pin and a resume silently runs a stale kit):
1. **Quiesce** – confirm the drive is stopped at a gate: its pid is gone AND `consort-next` shows `awaiting_human`. If a drive is still running, wait for it to reach the gate.
2. **Upgrade** – invoke the TARGET version's upgrade (it pins the project to itself, so refreshing from its own files is always correct):
   `LAKEBASE_KIT_REF=<target> ./scripts/lk --refresh`   then
   `LAKEBASE_KIT_REF=<target> ./scripts/lk consort-upgrade --pid <the drive pid>`
   It REFUSES if a drive is still running (or the run is not at a stop); otherwise it dual-pins `.lakebase/kit-ref.local` (the run) + committed `.lakebase/kit-ref` (CI) IN LOCKSTEP (no drift), refreshes the scaffolded surface (agents + commands + scripts + CI workflows; the `scripts/lk` shim + project config are left as-is), records the prior pins for rollback, and prints the resume + rollback commands.
3. **Resume** – re-run your drive command (`consort-next` gives the exact one). It runs `<target>`, re-derives state from disk, and continues from the gate.
4. **Rollback** (if a resume misbehaves) – `./scripts/lk consort-upgrade --rollback` then `./scripts/lk --refresh` restores the prior kit. Reversibility + upgrading only at a stop is the safety net: a bad resume fails loud before it can damage the run, and you roll back.

The commands (`/sprint`, `/plan`, `/design`, `/build`, `/deploy`, `/spike`) are scaffolded into the project (version-pinned); you invoke them, you do not reimplement them. You write no spec, code, test, or deploy yourself.

---

## B. Create a new project, then resume

There is no `.consort/` here, so bootstrap one. **Precondition: the up-front check above must have already confirmed Consort is installed AND current — do not reach this section, or run `lakebase-create-project`, on a stale/absent kit (upgrade+install first; if the upgrade can't be done now, stop rather than scaffold stale).**

### First-project example (offer on the FIRST run only)

Before the create questions, on the user's **first** time only, offer the bundled **StockFlow** example so they can see the whole workflow on a real product instead of authoring their own intake:

- **Gate – first run only.** Compute `MARKER="${XDG_CONFIG_HOME:-$HOME/.config}/consort/first-project-offered"`. If it **already exists**, SKIP this offer entirely (they have used Consort before) and go straight to the create questions. Otherwise make the offer, then `mkdir -p "$(dirname "$MARKER")" && touch "$MARKER"` (either way) so it is never offered again. This marker is deliberately SEPARATE from `~/.config/consort/telemetry.json` so it never affects the one-time telemetry notice.
- **The offer.** Ask: create your **own** project, or **run the bundled StockFlow example** (a warehouse-inventory product you drive end to end)?
- **If they pick the example:** most create settings are FIXED for it (language `python`, **`--ui-track` on** – StockFlow is a UI product with a `design-brief.md`, so the create command MUST pass `--ui-track`; E2E is then forced on; model profile **Default**), so the ONLY things left to ask are:
  - **project name** (kebab-case), **parent directory** (default: the parent of cwd, else `~/code`), and **Databricks host** (offer `$DATABRICKS_HOST` / `~/.databrickscfg`). These are FREE TEXT: ask them in plain prose, and do NOT put them through a multiple-choice question (that is what triggers an "Invalid tool parameters" error: a text answer has no options).
  - **GitHub owner, or `--no-github`**: the one genuine either/or, and it sets the tier count. A GitHub owner ⇒ tiers `2` (prod + staging); `--no-github` ⇒ tiers `1` (prod only). This is the only decision worth a structured choice.

  Then create the project (below), `cd` in, cache the kit, and only after that bring in the seed files:
  ```bash
  ./scripts/lk --install --detach   # cache this project's pinned kit (see the install step in the main flow below)
  ./scripts/lk lakebase-stage-first-project   # run this only after the install above finishes
  ```
  `lakebase-stage-first-project` copies the example's intake (`product-overview.md`, `nfrs.md`, `design-brief.md`, and the warehouse icon), the **pre-authored design system** (`design/design-guide.{json,md}` + the `ia.md` establish skeleton into `.consort/design/`, and the materialized `client-styles/{theme.css,global.css}` into `client/src/styles/`), and one `feature-request.md` per feature into the new project's `.consort/`. Staging `design-guide.json` makes the project `designGuideReady`, so the UX Designer's establish turn is skipped and the design lane goes straight to per-story IA refinement. It then **commits the staged seed to the current (base) branch** so the first feature fork sees a clean tree — without that commit the first `/design <F>` refuses to fork a dirty staging tree and halts at Step 0. Then resume: **`/plan`** (the Spec Author proposes a sprint from the staged intake), or **`/design F1-stock-visibility`** to jump straight into the first feature. `examples/first-project/README.md` in the kit is the walkthrough.
- **If they pick their own project:** proceed with the questions below as normal.

Walk the user through the create questions (ask, do not assume; offer the noted defaults). Most of these are FREE TEXT (project name, parent directory, Databricks host, GitHub owner): ask them in plain prose. Reserve a structured multiple-choice prompt only for the genuine either/or decisions (tiers 1/2/3, language, UI track (UI SPA / backend-only), E2E on/off, model profile); never wrap a free-text answer in an options prompt (it errors with "Invalid tool parameters").

**PRESENTATION – keep it tight, and NEVER echo it through a shell command.** Ask the questions as a short assistant message (a structured AskUserQuestion for the either/ors; one or two lines of plain prose for the free-text asks). This guidance is FOR YOU – it is your internal script, not copy to show the human. Do NOT paste the rationale, the parenthetical explanations, or a numbered wall of every option back to the user, and do NOT print the questions via a shell command (`echo`/`cat`/heredoc): a Bash tool's output is rendered RAW to the user, so echoing the menu dumps this whole internal block into their terminal. Present only the decisions they must make, concisely.

- **Project name** (kebab-case, the Lakebase id + dir name; on the `--no-github` path the creator makes the target directory, or reuses an existing EMPTY one, but refuses a non-empty directory); **parent directory** (default: parent of cwd or `~/code`); **Databricks host** (offer `DATABRICKS_HOST` / `~/.databrickscfg` if present); **GitHub owner** (or `--no-github`); **tiers** (`1` prod / `2` prod+staging / `3` prod+staging+dev, surface this, do not pick silently; **tiers `2`/`3` require a GitHub repo**, cutting a long-running tier pushes its git side to origin, so `--no-github` with `--tiers 2`/`3` is refused up front, pair `--no-github` with `--tiers 1`); **language** (`python`/`nodejs`/`java`/`kotlin`); **UI track** (see just below – you MUST set it explicitly); **E2E/Infra** (default on for nodejs; forced on when UI track is on); **model profile** (see "Per-role model profile" just below).

**UI track – ASK it, never leave it unset.** A structured either/or that is the SINGLE SOURCE for "this project has a UI": a **UI SPA** project ⇒ pass **`--ui-track`** (the creator scaffolds a React `client/`, sets `clientFramework=react`, and REQUIRES the e2e harness so E2E is forced on), a **backend-only** project ⇒ pass **`--no-ui-track`** (`clientFramework=none`, no client scaffold). It drives whether the design lane may author client/E2E ACs and whether the UX role runs. **`lakebase-create-project` defaults an UNSET flag to backend-only (`--no-ui-track`)**, so if you skip this question a UI product is silently scaffolded with NO client – its home-screen/E2E ACs then have nowhere to build and the run's honest-GREEN verify refuses to pass (the `run-tests.sh` client-scaffold guard). If the intake has a `design/design-brief.md` (a UI product), the answer is almost certainly `--ui-track`; confirm with the user rather than assuming. Pass exactly one of `--ui-track` / `--no-ui-track` on every create.

### Per-role model profile

Offer the user one of two paths (default to **Default**):

1. **Default (recommended).** Use the kit's tuned defaults: each role on its recommended model, with the per-step model + effort tuning that ships in the step-manifests (for example, a deeper model on the `assess` turn and a smaller model at low effort on the mechanical `red` turn). This is the highest-quality, validated configuration. Pick it unless you have a specific reason not to.
2. **Customize.** Cherry-pick the model AND the reasoning effort yourself, per role and (optionally) per manifest step. For a role you can set one model/effort for all its turns, or a per-step map that changes only the steps you name and leaves the rest on the tuned default.

**Default writes no overrides.** The resolver reads model + effort straight from the step-manifests (`agentOptions`) plus each role's recommended base, so the shipped tuning applies exactly as-is. Do NOT pass `--agent-model` on the Default path.

**Customize** is persisted to the project's `.lakebase/consort-config.json` (NOT `agent-config.json`); the resolver layers its `roles.<role>` entries ON TOP of the manifest tuning:
- `model`: a string (applies to all of that role's turns) or a map `{ "<step>": "<model>" }`.
- `effort`: a level (all turns) or a map `{ "<step>": "<level>" }`.

⚠️ A **scalar** `model`/`effort` on a role overrides the tuned per-step values for ALL that role's turns (it flattens the tiering). Use a **per-step map** to change only specific steps and keep the tuning everywhere else: the map is the scalpel, the scalar is the blunt instrument.

Step keys (`<step>`): build turns `red` / `green` / `review` / `refactor` / `assess` / `repair` / `reflect`; design steps `intake` (the PO's metered intake-drafting turn) / `breakdown` / `propose` / `acs` / `estimate` / `architect` / `dba` / `test-list` / `ux`. Effort levels: `default` (omit) / `low` / `medium` / `high` / `xhigh` / `max`.

Realize it: on the **Default** path pass no model flags. On the **Customize** path, pass any simple per-role model picks to `lakebase-create-project` via `--agent-model <role>=<model>`, then write per-role effort and any per-step model/effort maps into `.lakebase/consort-config.json` under `roles.<role>` after creation (the file is editable and resolver-honored). The selection persists there.

Then run the kit's creator YOURSELF, silently — build the command internally and run it via your Bash tool; do NOT print or paste the command to the human. Narrate only the human-facing progress (the itemized steps below) and, at the end, the `Next:` hint. **The command blocks in this section are FOR YOU — never echo them to the user.**

**Narrate each step as it happens from the live log.** Something like:

> "Setting up your project now — I'll narrate each step as it happens and tell you the moment it's done (or if anything needs you):
> GitHub repo → Lakebase database → project files (app + `.consort/` + E2E) → CI service principal → self-hosted CI runner → (tiers 2/3 only) staging tier → initial commit + push."

The scaffolder runs from the plugin's installed binary; the first log line is `[doctor] …`.

After create, run `./scripts/lk --install` to cache this project's pinned kit — instant when the cache is already warm; if it downloads, say the kit cache is warming and narrate it.

**Point the human at the model-tuning location once (after a successful scaffold, not before).** The create flow drops a short guide at `.lakebase/model-tuning.md` next to the project's `.lakebase/consort-config.json`; tell the human that is where they change which model/effort a given role or step runs on (per the Customize notes above), and that `./scripts/lk consort-agent-model --doctor` validates their picks against the kit's known models and names the closest replacement for any typo. Mention it in one line as part of the post-create relay; do not re-explain the whole scheme.

Report only what the live log shows; don't narrate a step it hasn't reached.

**Launch scaffolding from the resolved kit binary with `--detach`, and MONITOR it — NEVER foreground.** The resolver (step 0) provides the scaffolder (`$CONSORT_ROOT/dist/bin/lakebase/create-project.cli.js`), so run THAT directly rather than `npx`-fetching the kit per call (the resolver caches it once). `--detach` re-launches scaffolding in its own session and returns at once, capturing every step (`[doctor]`, `[Creating GitHub repository...]`, `[Creating Lakebase database …]`, `[Scaffolding project files...]`, `[Setting up CI auth …]`, `[Setting up the self-hosted CI runner …]`, `[Cutting staging tier …]`, `[Creating initial commit...]`, `[Project created successfully!]`) to a log. It is the only launch that survives the turn ending (a foreground call is killed; a plain `&` is reaped at turn-end) and lets you see each step live. **MONITOR it** with the canonical watch command (in the block below); do NOT hand-roll a poll loop. Narrate each step as it arrives, then relay the final `Next:` hint.

```bash
# Resolve the KIT ROOT (create-project + consort-watch live under dist/bin). Same
# resolver as step 0; each bash block is a fresh shell, so re-resolve here. The plugin
# checkout is source-only; the resolver fetches + caches the kit from npm once.
PLUGIN_DIR="${CLAUDE_PLUGIN_ROOT:-}"
[ -f "$PLUGIN_DIR/scripts/resolve-consort-root.sh" ] || PLUGIN_DIR="${LAKEBASE_KIT_DIR:-}"
if [ ! -f "$PLUGIN_DIR/scripts/resolve-consort-root.sh" ]; then
  PLUGIN_DIR="$(ls -d "$HOME/.claude/plugins/cache/databricks-solutions/consort"/*/ 2>/dev/null \
    | sort -rV | while IFS= read -r d; do d="${d%/}"; [ -f "$d/scripts/resolve-consort-root.sh" ] && { printf '%s\n' "$d"; break; }; done)"
fi
CONSORT_ROOT="$(CONSORT_PLUGIN_DIR="$PLUGIN_DIR" bash "$PLUGIN_DIR/scripts/resolve-consort-root.sh")"

# Pin the scaffolded project's runtime kit to THIS plugin's version (immutable), so its
# ./scripts/lk resolves the same release. Precedence: an explicit LAKEBASE_KIT_REF wins;
# else the running plugin's version; else the release-stamped floor. Running the plugin's
# OWN create binary already implies this version – set it explicitly so the pin is
# unambiguous. (Stamp form below is enforced by tests/bdd/start-kit-pin.test.ts.)
KIT_REF="${LAKEBASE_KIT_REF:-}"
if [ -z "$KIT_REF" ] && [ -f "$PLUGIN_DIR/.claude-plugin/plugin.json" ]; then
  KIT_REF="v$(node -p "require('$PLUGIN_DIR/.claude-plugin/plugin.json').version" 2>/dev/null || true)"
fi
KIT_REF="${KIT_REF:-v0.4.61}"   # stamped at release; == package.json version (enforced by tests/bdd/start-kit-pin.test.ts)
export LAKEBASE_KIT_REF="$KIT_REF"

# Launch scaffolding DETACHED (own session): it prints the child pid + a live-log path
# and returns at once. NO npx, NO foreground, NO `&` – --detach handles survival.
node "$CONSORT_ROOT/dist/bin/lakebase/create-project.cli.js" --detach \
  --project-name "<name>" --parent-dir "<parent-dir>" \
  --databricks-host "<host>" --github-owner "<owner>" \
  --language "<language>" --tiers "<1|2|3>" \
  (--ui-track|--no-ui-track) \
  [--no-github] [--enable-e2e|--no-e2e] [--enable-infra|--no-infra] \
  [--agent-model <role>=<model> ...]
#   -> prints: "... scaffolding detached ... as pid <PID>" + "live log: <LOG>" + the relay cmd.

# MONITOR it — set up ONE Monitor-tool task with the canonical watch command (do NOT
# hand-roll a poll loop). The SAME command monitors the scaffolder here and the installer below:
#   node "$CONSORT_ROOT/dist/bin/consort/watch.cli.js" --monitor --log "<LOG>" --pid "<PID>"
#     -> streams each step live AND alerts the instant the process exits, then stops itself.
# Narrate each step as it arrives; on exit, relay the final `Next:` hint from the log tail.
```

**Environment gate.** Before provisioning anything, `lakebase-create-project`
runs the environment doctor (tool prerequisites + that the target workspace has
Lakebase enabled) and refuses to start if a hard check fails, printing what to
fix. If it stops here, relay the doctor's findings to the human and have them fix
the environment, then re-run; do not pass `--skip-doctor` to force past a real
failure (it only exists for the rare case the human has already verified the
environment another way).

On success, `cd` into the new project and cache its kit YOURSELF, silently (do NOT print the command or hand it to the user):

```bash
# from inside the freshly created project dir:
./scripts/lk --install --detach
#   -> prints: "toolkit install detached ... as pid <PID>" + "live log: <LOG>".
# MONITOR it the SAME way as the scaffolder (Monitor tool, PLUGIN's consort-watch — the project's own
# ./scripts/lk consort-watch may not be cached yet, which is what this step caches):
#   node "$CONSORT_ROOT/dist/bin/consort/watch.cli.js" --monitor --log "<LOG>" --pid "<PID>"
```

`--install` caches this project's pinned kit: instant when the cache is already warm, a download on a cold or incomplete cache. Do NOT use `--refresh`/`--rewarm` (it force-reinstalls unconditionally). `--detach` returns at once and survives the turn ending — a foreground run gets reaped. The install streams each package to the log (`lk: npm http fetch GET 200 …/<pkg>…`); relay them as they arrive, and say only that it's a one-time cache warm.

Then hand the human the project path and how to resume: re-run **`/consort:start`** there (it finds `.consort/` and resumes at `/plan`), or `./scripts/consort.sh plan` to open the orchestrator session directly. Do not start the workflow from the current directory — the project is elsewhere.

### Offer the live dashboard + viewer extension + get the terminal right (fresh project OR resume)

This hand-off runs on the way to the first workflow step (`/plan`, `/sprint`, `/design`, `/spike`) of a fresh project AND on a `/consort:start` that resumes an existing one (NOT fresh-create-only). Do BOTH steps below, in order.

**Step 1 — offer the live dashboard as a WIZARD CHOICE, and START it yourself on yes.** **FIRST check whether one is already running for this project** — run `./scripts/lk consort-dashboard --status --project-dir "$PWD"` silently (FOR YOU). If it prints `running <URL>`, a dashboard is ALREADY up. Do NOT re-offer to START it (re-asking a human to start what is already started is a defect), but on a RESUME the detached server often survives from a prior session with NO browser tab open, so offer ONLY to re-open it: present the choice (AskUserQuestion) *"Dashboard's already running at <URL> — open it in your browser?"* → **① Open it** / **② I've got it open**. On **① Open it**, run `./scripts/lk consort-dashboard --open --project-dir "$PWD"` YOURSELF, silently (it re-opens the tab on the SAME server and exits, never a duplicate), then tell them *"Opened: <URL>"*. On **②**, say nothing more. Either way go to Step 2. Only when it prints `stopped` do you present the choice (AskUserQuestion), whether or not they're in an editor — e.g. *"Open the live dashboard to watch this run?"* → **① Start it now** / **② Not now**. The human sees ONLY this clean choice and, on yes, the result — never a shell command.
- On **① Start it now:** run **exactly one** command YOURSELF via your Bash tool, silently (do NOT print the command or ask the human to run it):

  ```
  ./scripts/lk consort-dashboard --detach --project-dir "$PWD"
  ```

  **`--detach` does all the hard work and RETURNS AT ONCE — treat it exactly like `code "$PWD"`.** It picks a free port, spawns the server fully detached in its own session (so nothing is left foregrounded — do NOT wrap it in `nohup`/`tmux`/`&`, and do NOT `setsid`; the bin self-detaches), records it for `--status`, prints `Consort dashboard → <URL>` on the FIRST line of its output, and hands the browser-open to a separate detached opener that fires when the server is ready. **Read the `<URL>` from that output and tell the human *"Dashboard's live: <URL>"* — do NOT poll, do NOT wait for a second URL, do NOT re-run `--status` to "confirm".** The command already returned; the browser opens on its own when the server finishes booting. This is the ONE call; if it errors outright, the launch log is at `~/.cache`-style tmp (`consort-dashboard/<hash>.log`, path printed in the output). Then go to Step 2.
- On **② Not now:** continue to Step 2 (fine to offer again later).

**Step 2 — get the terminal/editor right.** Make sure the human is driving from the best place – a resuming user needs the same choice as a fresh project. **FIRST detect whether this session is ALREADY inside the editor's integrated terminal** – the same signal the kit uses in `isInsideEditor` (`TERM_PROGRAM` contains `vscode`/`cursor`, or `CURSOR_TRACE_ID` / `VSCODE_PID` is set):
```bash
inside_editor() { case "${TERM_PROGRAM:-}" in *[Vv]scode*|*[Cc]ursor*) return 0 ;; esac; [ -n "${CURSOR_TRACE_ID:-}" ] || [ -n "${VSCODE_PID:-}" ]; }
```
The extension is the Git + Lakebase **source-control view** — your code branch and its paired Lakebase database branch side by side: working-tree changes, schema migrations, schema/branch diff, the PR, the CI runner, recent merges. **It is NOT the same view as the dashboard** and does not replace it: the dashboard shows the RUN (phase/gate state, per-role progress, correspondence, cost); the extension shows the CODE + DATABASE branch state. They are complementary — do NOT tell the human either one covers the other. Before offering it in EITHER branch below, decide whether it needs INSTALL **or UPGRADE** — a presence-only check misses a STALE installed version (after a new release, an already-installed older extension must still be upgraded). Read the installed version AND the latest release: `ED="$(find_editor)"; INSTALLED="$([ -n "$ED" ] && "$ED" --list-extensions --show-versions 2>/dev/null | sed -n 's/^kevin-hartman\.lakebase-scm-extension@//p')"; LATEST="$(gh release view --repo databricks-solutions/lakebase-scm-extension --json tagName --jq .tagName 2>/dev/null | sed 's/^v//')"`. **Up-to-date (skip the offer silently) ONLY when** `[ -n "$INSTALLED" ] && [ "$INSTALLED" = "$LATEST" ]`; a MISSING `$INSTALLED` **or** one OLDER than `$LATEST` means offer the install/upgrade (the block below downloads the latest `.vsix` and `--install-extension --force`s it, which upgrades in place). `find_editor` is defined in the block below.

- **Already inside the IDE terminal** (`inside_editor` true) → do NOT tell them to open a new terminal or "move" anywhere – that reads as pushing them OUT of the terminal they are already in. They are almost certainly already running the extension; run the version check above, and if it's installed AND up-to-date say NOTHING about it. If it's MISSING or OLDER than the latest release, offer to install/upgrade it (block below force-installs the latest `.vsix`). Either way, continue the workflow step in THIS terminal.
- **NOT inside an IDE terminal** → run the version check; if it's installed AND up-to-date, skip straight to the move choice. If it's MISSING or OLDER than the latest release, offer the **Consort VS Code / Cursor extension** install/upgrade (the SCM view described above) AND to move there (or keep driving here). Offer to set it up for them:

> "Consort has a VS Code / Cursor extension — a Git + Lakebase source-control view: your code and its paired database branch, schema migrations, diffs, the PR, and CI. (It's the SCM companion to the run dashboard, not the same view.) Want me to install (or upgrade) it and open your editor on the project?"

**First check whether they even have an editor.** The AUTHORITATIVE answer is `preflight.env.editor` — `found` (boolean) + `cmd` (the resolved CLI/bundle path) + `host`. It is PATH-ROBUST (it resolves the editor's app bundle even when the `cursor`/`code` CLI is not on PATH), so **TRUST it**. **NEVER conclude "no editor" from a bare `command -v cursor`/`which code`** — that check FAILS on a stripped PATH (e.g. a parallel/sandboxed shell) even when the editor is plainly installed, the exact false "no Cursor/VS Code detected" miss. Only when `preflight.env.editor` is somehow absent do you fall back to the `find_editor` bash below (which ALSO checks the macOS app bundle before concluding missing — never a bare CLI check). Then, if an editor is present, do it for them (download the latest release `.vsix`, install, open the project):
```bash
# Find a usable Cursor/VS Code CLI, PREFERRING the editor whose terminal we run in (both are
# usually installed, so cursor-first would open Cursor for a user working in VS Code). Both set
# TERM_PROGRAM=vscode; Cursor is distinguished by CURSOR_TRACE_ID, VS Code by VSCODE_PID. PATH
# shims first (host editor's shim first), then the installed .app's bundled CLI (host's first).
find_editor() {
  local order="cursor code" bundles_cursor bundles_code
  if [ -z "${CURSOR_TRACE_ID:-}" ] && { [ -n "${VSCODE_PID:-}" ] || [ -n "${VSCODE_GIT_IPC_HANDLE:-}" ] || [ "${TERM_PROGRAM:-}" = "vscode" ]; }; then
    order="code cursor"   # host is VS Code
  fi
  for c in $order; do command -v "$c" >/dev/null 2>&1 && { echo "$c"; return; }; done
  bundles_cursor="/Applications/Cursor.app/Contents/Resources/app/bin/cursor $HOME/Applications/Cursor.app/Contents/Resources/app/bin/cursor"
  bundles_code="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code $HOME/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
  case "$order" in "code cursor") set -- $bundles_code $bundles_cursor ;; *) set -- $bundles_cursor $bundles_code ;; esac
  for p in "$@"; do [ -x "$p" ] && { echo "$p"; return; }; done
}
ED="$(find_editor)"
if [ -z "$ED" ]; then
  echo "Neither Cursor nor VS Code found. Install one, then the extension (manual steps below)."
else
  # Download into a FRESH dir – NOT a fixed /tmp/consort-ext: a leftover older .vsix
  # from a prior run persists (`--clobber` only overwrites the SAME name), so a
  # `*.vsix` glob would then match two versions and `--install-extension` could pick
  # the wrong (older) one. A fresh dir holds only the LATEST release's single .vsix.
  DEST="$(mktemp -d)"
  gh release download --repo databricks-solutions/lakebase-scm-extension \
    --pattern '*.vsix' --dir "$DEST" --clobber          # the latest release (not on the marketplace)
  VSIX="$(ls -t "$DEST"/*.vsix 2>/dev/null | head -1)"   # newest, defensively (should be exactly one)
  "$ED" --install-extension "$VSIX" --force              # --force so a same-version reinstall still applies
  "$ED" "<parent-dir>/<name>"                            # open the PROJECT dir with the extension active
fi
```
- **Confirm which editor** if both are present (prefer the one they're using). The app-bundle fallback means an installed-but-not-on-PATH editor still works; if you used the bundle path, mention they can enable the short command via the editor's *"Shell Command: Install 'code'/'cursor' command in PATH"*.
- **If neither is installed**, don't force it: point them to install Cursor or VS Code, then the manual path – download the `*.vsix` from `https://github.com/databricks-solutions/lakebase-scm-extension/releases/latest` and use the editor's **Extensions → ⋯ → Install from VSIX**, then open the project folder.
- **After the editor opens, offer to RESUME the workflow there – don't just leave them in a fresh window.** Opening the project is only half the hand-off: the new editor window has no session driving it. Tell them how to continue in that window, and let them choose where to drive from:
  > "Your project is open in <editor> with the SCM viewer (code + paired database branch). To drive the workflow from there, open a terminal in that window (**Ctrl+`**), run `claude`, and then `/consort:start` – it reads the project state and picks up exactly where this leaves off. Or I can keep driving from here and you just watch. Which do you prefer?"

  `/consort:start` in the new window is safe to resume with because state is DERIVED from disk (`consort-next` is authoritative) – there is no session-local progress to lose. If they want to keep driving from THIS session, that is fine too; the extension tracks the git + Lakebase branch state independently either way. Drive from ONE session at a time (two concurrent drives on one project race on the git worktree).
- **Surface the move choice as its OWN standalone STOP – this is a hard gate, not a line buried in a batch of setup questions.** Ask ONLY "move to the editor + SCM viewer, or keep driving here?" and then STOP: do NOT bundle it with other setup questions (workspace, stack, first feature, etc.), do NOT ask anything else in the same turn, and do NOT proceed to the workflow step until the human has answered THIS question. It is still an offer – if they choose "keep driving here" you continue in this terminal – but the human must actively make the terminal choice; the flow may never skip past it or fold it into other prompts (that is the "I was never gated at the move offer" defect). Present it once per session, on a fresh project OR a resume. **Skip it entirely only when the session is already inside the IDE terminal** (`inside_editor` true): then there is nothing to move, so continue in place and never prompt them out.

---

## Note on the orchestrator

The orchestrator is the deterministic driver (`consort-drive`), not an LLM agent: the slash commands invoke it, and IT spawns the role agents + pauses at gates. `/consort:start` (this command) helps you pick + run the right command from your session; the project's `./scripts/consort.sh` is the equivalent local launcher.
