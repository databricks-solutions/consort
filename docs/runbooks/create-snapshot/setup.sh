#!/usr/bin/env bash
#
# setup.sh – stand up a git-pulled Consort project as a *new*
# Lakebase + git project (new Lakebase project on a workspace you choose, dir renamed,
# git repo detached and re-attached to a new repo, CI runner registered, .env regen'd).
#
# This is the executable form of RUNBOOK-rehydrate-as-new-project.md. Each phase maps to a
# runbook Step; the hard-won gotchas are enforced as guards here instead of described in prose:
#   - no_expiry is sent inside a {"spec": {...}} wrapper (Gotcha 1)
#   - the whole branch ancestry (main + staging + feature) is pushed, not just the feature (Step 6)
#   - git trunk is `main`, never a git branch named `production` (Step 6)
#   - a self-hosted CI runner is registered against the new repo (Step 6b)
#   - CI auth secrets are provisioned on the new repo so promotion CI isn't DOA (Step 7g)
#   - DATABRICKS_CONFIG_PROFILE is pinned in .env – it overrides DATABRICKS_HOST (Gotcha 0)
#   - LAKEBASE_HOST is re-read region-specifically after sync-env (Gotcha 4)
#
# Prerequisite: run the Consort bootstrap first – it installs + authenticates the tools
#   (Node, Python, JDK, gh, Databricks CLI). Do NOT pin it to a tag/release; use main:
#   bash <(curl -sL https://tinyurl.com/consort-bootstrap)
#
# Usage:
#   ./setup.sh <project-name> [options]
#
# Required:
#   <project-name>           REQUIRED. The project name as the first bare argument
#                            (or via --project-name <name>). kebab-case, 1-63 chars,
#                            lowercase, starts with a letter. Becomes Lakebase project
#                            id == dir name == GitHub repo name.
#   --profile <name>         Databricks CLI profile for the TARGET workspace.
#                            If omitted, you are shown the profile list and asked to pick
#                            (never auto-selected).
#
# Optional:
#   --host <url>             Workspace host. Default: derived from the chosen profile.
#   --gh-owner <owner>       GitHub owner for the new repo. If omitted and more than one
#                            gh account is authenticated, you are shown the list and asked
#                            to pick (never auto-selected); a single account is used as-is.
#                            With --yes, falls back to the active gh login.
#   --parent-dir <path>      Parent dir the project lives in. Default: the project's parent.
#   --feature-branch <name>  Live feature branch. Default: current branch.
#   --tiers <1|2|3>          Lakebase tier count. Default: derived from lakebase-scm-state, else 2.
#   --no-github              Skip the GitHub repo create + push + runner (local/Lakebase only).
#   --skip-runner            Do the GitHub repo but skip the self-hosted CI runner (Step 6b).
#   --no-rename              Don't rename the directory (Step 4).
#   --runner-version <v>     actions-runner version. Default: 2.333.1.
#   --yes, -y                Non-interactive: assume yes at every confirmation.
#   --dry-run                Print what would run; make no changes.
#   --help, -h               This help.
#
# Idempotent: re-running skips a Lakebase project/branch that already exists, a remote already
# wired, branches already pushed, and a runner already online. Safe to resume after a failure.

set -euo pipefail

# ---------------------------------------------------------------------------- helpers
RUNNER_VERSION_DEFAULT="2.333.1"
C_BLUE=$'\033[34m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_GREEN=$'\033[32m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
step() { printf '\n%s=== %s ===%s\n' "$C_BLUE" "$*" "$C_OFF"; }
log()  { printf '%s•%s %s\n' "$C_DIM" "$C_OFF" "$*"; }
ok()   { printf '%s✓%s %s\n' "$C_GREEN" "$C_OFF" "$*"; }
warn() { printf '%s!%s %s\n' "$C_YELLOW" "$C_OFF" "$*" >&2; }
die()  { printf '%s✗ %s%s\n' "$C_RED" "$*" "$C_OFF" >&2; exit 1; }

DRY_RUN=0
# run: execute a command, or just print it under --dry-run. Use for state-changing calls.
run() {
  if [ "$DRY_RUN" = 1 ]; then printf '%s[dry-run]%s %s\n' "$C_DIM" "$C_OFF" "$*"; return 0; fi
  "$@"
}
# run_sh: same, for a shell snippet (pipes/redirs). Pass a single string.
run_sh() {
  if [ "$DRY_RUN" = 1 ]; then printf '%s[dry-run]%s %s\n' "$C_DIM" "$C_OFF" "$1"; return 0; fi
  bash -c "$1"
}
ASSUME_YES=0
confirm() { # confirm "<prompt>"  -> returns 0 on yes; defaults to YES (Enter = yes)
  [ "$ASSUME_YES" = 1 ] && return 0
  local reply; printf '%s? %s [Y/n] %s' "$C_YELLOW" "$1" "$C_OFF"
  read -r reply </dev/tty || return 1
  [[ ! "$reply" =~ ^[Nn]$ ]]   # anything but an explicit n/N (incl. empty) is yes
}
# portable in-place sed (BSD/macOS needs the empty-arg; GNU doesn't)
sed_inplace() { # sed_inplace <expr> <file>
  if sed --version >/dev/null 2>&1; then run sed -i -E "$1" "$2"; else run sed -i '' -E "$1" "$2"; fi
}
need() { command -v "$1" >/dev/null 2>&1 || die "required tool not found on PATH: $1"; }

# ---------------------------------------------------------------------------- args
NEW_NAME="" PROFILE="" HOST="" GH_OWNER="" PARENT_DIR="" FEATURE_BRANCH="" TIERS=""
NO_GITHUB=0 SKIP_RUNNER=0 NO_RENAME=0 RENAMED=0 RUNNER_VERSION="$RUNNER_VERSION_DEFAULT"
while [ $# -gt 0 ]; do
  case "$1" in
    --project-name) NEW_NAME="$2"; shift 2;;
    --profile) PROFILE="$2"; shift 2;;
    --host) HOST="$2"; shift 2;;
    --gh-owner) GH_OWNER="$2"; shift 2;;
    --parent-dir) PARENT_DIR="$2"; shift 2;;
    --feature-branch) FEATURE_BRANCH="$2"; shift 2;;
    --tiers) TIERS="$2"; shift 2;;
    --no-github) NO_GITHUB=1; shift;;
    --skip-runner) SKIP_RUNNER=1; shift;;
    --no-rename) NO_RENAME=1; shift;;
    --runner-version) RUNNER_VERSION="$2"; shift 2;;
    -y|--yes) ASSUME_YES=1; shift;;
    --dry-run) DRY_RUN=1; shift;;
    -h|--help) sed -n '2,55p' "$0" | sed 's/^# \{0,1\}//'; exit 0;;
    -*) die "unknown option: $1 (see --help)";;
    *)  # first bare argument is the project name (positional default)
        if [ -z "$NEW_NAME" ]; then NEW_NAME="$1"; shift; else die "unexpected argument: $1 (project name already set to '$NEW_NAME')"; fi;;
  esac
done

need git; need databricks
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"   # setup.sh lives at the project root
cd "$REPO_ROOT"
[ -x "$REPO_ROOT/scripts/lk" ] || die "no ./scripts/lk here – run from a lakebase-create-project root."
[ -d "$REPO_ROOT/.consort" ] || warn ".consort/ not found – is this really a Consort project?"

# ---------------------------------------------------------------------------- Step 1: workspace + auth
step "Step 1 – Choose the workspace and authenticate"
if [ -z "$PROFILE" ]; then
  [ "$ASSUME_YES" = 1 ] && die "--profile is required with --yes (never auto-select a workspace)."
  log "Available profiles (host shown):"
  databricks auth profiles 2>/dev/null | awk 'NR==1||$0!~/^Warn/' || grep -E '^\[|^host' "$HOME/.databrickscfg"
  printf '%s? Profile for the TARGET workspace: %s' "$C_YELLOW" "$C_OFF"; read -r PROFILE </dev/tty
  [ -n "$PROFILE" ] || die "no profile chosen."
fi
# Derive HOST from the profile if not supplied (reads ~/.databrickscfg).
if [ -z "$HOST" ]; then
  HOST="$(awk -v p="[$PROFILE]" '$0==p{f=1;next} f&&/^host/{sub(/^host[ \t]*=[ \t]*/,"");print;exit} /^\[/{f=0}' "$HOME/.databrickscfg" 2>/dev/null || true)"
fi
[ -n "$HOST" ] || die "could not resolve host for profile '$PROFILE' – pass --host explicitly."
case "$HOST" in https://*) ;; *) die "host must start with https:// (got: '$HOST'). Do not paste it into an interactive prompt.";; esac
log "profile=$PROFILE  host=$HOST"
# Verify auth; only (re)login if the token is dead. Always pass --host AND --profile (Gotcha 2 / Step 1).
if databricks current-user me -p "$PROFILE" >/dev/null 2>&1; then
  ok "already authenticated to $PROFILE"
else
  log "token invalid/absent – logging in (non-interactive host via --host)"
  run databricks auth login --host "$HOST" --profile "$PROFILE"
  run databricks current-user me -p "$PROFILE" >/dev/null || die "auth still failing for $PROFILE"
fi

# Resolve remaining params now that we're in the repo.
# Every feature branch shipped in the snapshot. A PARALLEL snapshot carries more than one
# (e.g. feature-f2-… built + feature-f6-… designed); Step 3 creates a paired Lakebase + git branch
# for EACH. The LAND branch (where .env/config/claim run and the script leaves you) is the one you
# have checked out — `git checkout <feature-branch>` the one you want to work before running this,
# exactly as the single-feature snapshots do — or pass --feature-branch.
FEATURE_BRANCHES=()
while IFS= read -r _fb; do [ -n "$_fb" ] && FEATURE_BRANCHES+=("$_fb"); done < <(
  git for-each-ref --format='%(refname:short)' 'refs/heads/feature-*' 'refs/remotes/origin/feature-*' \
    | sed 's#^origin/##' | sort -u)
# HAS_FEATURE=0 marks a no-feature STARTER (no feature-* branch at all): the working branch is a
# long-running tier, so there is nothing to claim and no feature Lakebase branch to cut — the project
# just lands on the top tier. The land tier is resolved after TIERS is known, below.
HAS_FEATURE=1
if [ -z "$FEATURE_BRANCH" ]; then
  _cur="$(git branch --show-current)"
  case "$_cur" in
    feature-*) FEATURE_BRANCH="$_cur";;
    *)
      if [ "${#FEATURE_BRANCHES[@]}" -eq 1 ]; then FEATURE_BRANCH="${FEATURE_BRANCHES[0]}"
      elif [ "${#FEATURE_BRANCHES[@]}" -eq 0 ]; then HAS_FEATURE=0   # no feature-* branch → starter; land on the top tier
      else die "multiple feature branches (${FEATURE_BRANCHES[*]}) and HEAD is not on one – 'git checkout <branch>' the one to work (or pass --feature-branch <name>)."; fi;;
  esac
fi
# The land branch is always part of the create/push set — but only when there IS a feature. A
# no-feature starter keeps FEATURE_BRANCHES empty so the per-feature Lakebase/materialize/push loops
# below all no-op, leaving just main + staging.
[ "$HAS_FEATURE" = 1 ] && { printf '%s\n' "${FEATURE_BRANCHES[@]}" | grep -qxF "$FEATURE_BRANCH" || FEATURE_BRANCHES+=("$FEATURE_BRANCH"); }
[ -n "$PARENT_DIR" ] || PARENT_DIR="$(dirname "$REPO_ROOT")"
[ -n "$NEW_NAME" ] || die "project name is required: ./setup.sh <project-name> (or --project-name <name>)."
[[ "$NEW_NAME" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || die "invalid project name '$NEW_NAME' (lowercase, start with a letter, 1-63 chars)."
if [ "$NO_GITHUB" = 0 ] && [ -z "$GH_OWNER" ]; then
  # Never silently inherit the ACTIVE gh login: with more than one authenticated account
  # that quietly lands the repo under the wrong owner (e.g. a *_data alt). Ask, exactly
  # like the profile pick in Step 1. --gh-owner bypasses this; --yes uses the active login.
  _GH_ACTIVE="$(gh api user -q .login 2>/dev/null || true)"
  _GH_ACCTS="$(gh auth status 2>/dev/null | sed -nE 's/.*account ([A-Za-z0-9_-]+).*/\1/p' | sort -u)"
  if [ "$ASSUME_YES" = 1 ]; then
    GH_OWNER="$_GH_ACTIVE"
    [ -n "$GH_OWNER" ] || die "--gh-owner is required with --yes (could not infer owner from gh)."
  elif [ "$(printf '%s\n' "$_GH_ACCTS" | grep -c .)" -gt 1 ]; then
    log "GitHub accounts authenticated with gh (active: ${_GH_ACTIVE:-none}):"
    printf '%s\n' "$_GH_ACCTS" | sed 's/^/    /'
    printf '%s? GitHub owner for the new repo: %s' "$C_YELLOW" "$C_OFF"; read -r GH_OWNER </dev/tty
    [ -n "$GH_OWNER" ] || die "no GitHub owner chosen."
  else
    GH_OWNER="$_GH_ACTIVE"
    [ -n "$GH_OWNER" ] || warn "could not infer --gh-owner from gh; pass it explicitly if repo create fails."
  fi
  # Steps 6/6b (repo create, runner token) run as the ACTIVE gh account, so make it match
  # the chosen owner — else `gh repo create $GH_OWNER/...` errors when the owner is a
  # different personal account than the one currently active.
  if [ -n "$GH_OWNER" ] && [ "$GH_OWNER" != "$_GH_ACTIVE" ]; then
    if printf '%s\n' "$_GH_ACCTS" | grep -qxF "$GH_OWNER"; then
      run gh auth switch --hostname github.com --user "$GH_OWNER" && ok "active gh account → $GH_OWNER"
    else
      warn "owner '$GH_OWNER' is not a gh-authenticated account – repo create may fail (gh auth login --user $GH_OWNER)."
    fi
  fi
fi
# Tier count: honor --tiers, else derive from scm-state, else default 2.
if [ -z "$TIERS" ]; then
  TIERS="$(./scripts/lk lakebase-scm-state 2>/dev/null | grep -oiE 'tier[_-]?topology[^0-9]*([0-9])' | grep -oE '[0-9]' | head -1 || true)"
  [ -n "$TIERS" ] || TIERS=2
fi
# No-feature starter: now that TIERS is known, land on the top long-running tier (staging for 2-tier).
if [ "$HAS_FEATURE" = 0 ]; then
  case "$TIERS" in 1) FEATURE_BRANCH=main ;; 2) FEATURE_BRANCH=staging ;; 3) FEATURE_BRANCH=dev ;; esac
  log "no feature branch (working branch is a tier) – starter; landing on the top tier '$FEATURE_BRANCH'"
fi
log "project-name=$NEW_NAME  land-branch=$FEATURE_BRANCH  feature-branches=[${FEATURE_BRANCHES[*]:-}]  tiers=$TIERS  gh-owner=${GH_OWNER:-<none>}  parent=$PARENT_DIR"
confirm "Proceed with these settings?" || die "aborted."

# ---------------------------------------------------------------------------- Step 2: create Lakebase project
step "Step 2 – Create the Lakebase project '$NEW_NAME'"
# get-project returns exit 0 even for a SOFT-DELETED project – a tombstone carrying a
# delete_time. Treat that as not-existing, else Step 3's create-branch fails with
# "Project not found" against a deleted project.
PROJ_JSON="$(databricks postgres get-project "projects/$NEW_NAME" -p "$PROFILE" -o json 2>/dev/null || true)"
if [ -n "$PROJ_JSON" ] && ! printf '%s' "$PROJ_JSON" | grep -q '"delete_time"'; then
  ok "project '$NEW_NAME' already exists – skipping create"
else
  [ -n "$PROJ_JSON" ] && warn "a soft-deleted '$NEW_NAME' tombstone exists – creating fresh (if the name is still reserved, pick a different --project-name)"
  run databricks postgres create-project "$NEW_NAME" -p "$PROFILE" -o json
  ok "created project '$NEW_NAME' (default branch: production)"
fi

# ---------------------------------------------------------------------------- Step 3: tier + feature branches
step "Step 3 – Recreate tier + feature branches (${TIERS}-tier)"
# Lakebase branch ancestry by tier count: production -> [staging] -> [dev] -> feature-*
LB_BRANCHES=()
case "$TIERS" in
  1) LB_PARENT_OF_FEATURE="production";;
  2) LB_BRANCHES+=("staging:production"); LB_PARENT_OF_FEATURE="staging";;
  3) LB_BRANCHES+=("staging:production" "dev:staging"); LB_PARENT_OF_FEATURE="dev";;
  *) die "unsupported --tiers '$TIERS' (use 1, 2, or 3).";;
esac
for _fb in ${FEATURE_BRANCHES[@]:+"${FEATURE_BRANCHES[@]}"}; do LB_BRANCHES+=("$_fb:$LB_PARENT_OF_FEATURE"); done

branch_exists() { databricks postgres get-branch "projects/$NEW_NAME/branches/$1" -p "$PROFILE" >/dev/null 2>&1; }
for pair in "${LB_BRANCHES[@]}"; do
  br="${pair%%:*}"; parent="${pair##*:}"
  if branch_exists "$br"; then
    ok "branch '$br' already exists – skipping"
  else
    log "creating branch '$br' (parent: $parent, no-expiry)"
    # Gotcha 1: no_expiry MUST be inside {"spec": {...}} – top-level is silently dropped.
    run databricks postgres create-branch "projects/$NEW_NAME" "$br" -p "$PROFILE" -o json \
      --json "{\"spec\": {\"source_branch\": \"projects/$NEW_NAME/branches/$parent\", \"no_expiry\": true}}"
  fi
done
log "branches on '$NEW_NAME':"
run databricks postgres list-branches "projects/$NEW_NAME" -p "$PROFILE" -o json

# ---------------------------------------------------------------------------- Step 4: rename the directory
step "Step 4 – Rename the project directory"
if [ "$NO_RENAME" = 1 ]; then
  log "--no-rename: leaving directory as-is ($REPO_ROOT)"
elif [ "$(basename "$REPO_ROOT")" = "$NEW_NAME" ]; then
  ok "directory already named '$NEW_NAME'"
else
  TARGET_DIR="$PARENT_DIR/$NEW_NAME"
  [ -e "$TARGET_DIR" ] && die "target dir already exists: $TARGET_DIR"
  run mv "$REPO_ROOT" "$TARGET_DIR"
  REPO_ROOT="$TARGET_DIR"; RENAMED=1; [ "$DRY_RUN" = 1 ] || cd "$REPO_ROOT"
  ok "renamed; now operating in $REPO_ROOT"
fi

# ---------------------------------------------------------------------------- Step 5: detach old remote
step "Step 5 – Detach from the repo it was pulled from"
# FIRST materialize the full ancestry (main + staging + feature) as LOCAL branches from
# origin/*. A fresh clone only has the clone-default branch and whatever you checked out as
# local branches; the others exist only as origin/* refs – which `git remote remove` below
# deletes. Without this, Step 6 would push only the local branches and the new repo would be
# missing staging (and/or main), leaving the feature branch with no parent there.
# A shallow / single-branch clone (git clone --depth 1, or a default-branch-only fetch) has NO
# origin/* refs for the other branches, so unshallow + fetch all of origin first — this recovers
# the REAL staging/dev when the source carried them. The synthesize-from-main fallback below is
# only for when a tier branch genuinely never existed on the source. Best-effort (origin is still
# attached here; Step 5's remove runs after): a source with only main simply yields nothing new.
if [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
  run_sh "git fetch --quiet --unshallow origin 2>/dev/null || git fetch --quiet origin 2>/dev/null || true"
else
  run_sh "git fetch --quiet origin 2>/dev/null || true"
fi
for b in main staging ${FEATURE_BRANCHES[@]:+"${FEATURE_BRANCHES[@]}"}; do
  if git show-ref --verify --quiet "refs/heads/$b"; then
    continue  # already a local branch
  fi
  if git show-ref --verify --quiet "refs/remotes/origin/$b"; then
    run git branch "$b" "origin/$b"
    log "materialized local branch '$b' from origin/$b (so Step 6 can push it)"
  elif [ "$b" = staging ] || [ "$b" = dev ]; then
    # The SOURCE repo may carry NO long-running tier branch: a shallow clone that fetched only the
    # default branch, or a source that only ever had main. A tier branch is REQUIRED — it pairs with
    # the Lakebase staging/dev branch for the paired-branch SCM model — so synthesize it from the
    # trunk when its origin ref is absent: a fresh tier branch at the baseline, which Step 6 pushes.
    # Without this the new repo ships with NO staging (git) even though the Lakebase staging branch
    # exists, and the feature branch has no git parent to merge/promote into.
    if git show-ref --verify --quiet "refs/heads/main"; then
      run git branch "$b" main
      log "origin/$b absent (source carried no '$b'); created '$b' from main so the git ancestry matches the Lakebase tiers"
    else
      warn "cannot synthesize tier branch '$b': no origin/$b and no local main"
    fi
  fi
done
for r in origin snapshot; do
  if git remote get-url "$r" >/dev/null 2>&1; then
    log "removing remote '$r' ($(git remote get-url "$r"))"; run git remote remove "$r"
  fi
done
ok "remotes now: $(git remote || echo none)"

# ---------------------------------------------------------------------------- Step 5b: untrack rehydration-only ephemeral files
# The snapshot repo FORCE-TRACKS files the scaffold normally gitignores (.consort/turns/**,
# agent-log.jsonl, ...) so a CLONE transfers them — the dashboard design-journey + the rehydration
# state. But once live here the drive REWRITES those files every turn; left TRACKED they become
# uncommitted drift that blocks prepare-pr / a plain pull and strands acceptance churn (the exact
# footgun that made a shipped branch look stale). `git rm --cached` drops them from the index but
# KEEPS them on disk, so the dashboard still renders the journey (it reads the filesystem, not git)
# while the drive treats them as normal ephemeral (gitignored) churn again. Done on EVERY ancestry
# branch BEFORE the push, so the new repo ships clean and the drift can't recur on whichever branch
# you land on. Generic by construction: untrack EXACTLY the tracked-but-ignored set, whatever it is.
step "Step 5b – Untrack rehydration-only ephemeral runtime files (keep on disk)"
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] per ancestry branch: git rm --cached \$(git ls-files --cached --ignored --exclude-standard)"
else
  _ret_branch="$(git branch --show-current)"
  for b in main staging ${FEATURE_BRANCHES[@]:+"${FEATURE_BRANCHES[@]}"}; do
    git show-ref --verify --quiet "refs/heads/$b" || continue
    if ! git checkout -q "$b" 2>/dev/null; then warn "5b: could not checkout '$b' (dirty tree?); skipping"; continue; fi
    _eph="$(git ls-files --cached --ignored --exclude-standard)"
    if [ -n "$_eph" ]; then
      printf '%s\n' "$_eph" | tr '\n' '\0' | xargs -0 git rm --cached -q --
      git commit -q -m "chore: untrack rehydration-only ephemeral runtime files (keep on disk)" \
        && ok "5b: $b – untracked $(printf '%s\n' "$_eph" | grep -c .) ephemeral file(s)"
    else
      log "5b: $b – nothing tracked-but-ignored"
    fi
  done
  [ -n "$_ret_branch" ] && git checkout -q "$_ret_branch" 2>/dev/null || true
fi

# ---------------------------------------------------------------------------- Step 6: new repo + full ancestry push
if [ "$NO_GITHUB" = 1 ]; then
  step "Step 6 – Re-attach to a new repo  [SKIPPED: --no-github]"
else
  step "Step 6 – Re-attach to a new repo '$GH_OWNER/$NEW_NAME'"
  need gh
  # Branches to push = the feature's whole git ancestry (Step 6): main + staging + feature.
  # git trunk is `main`, NOT a git branch named `production`.
  PUSH_BRANCHES=()
  for b in main staging ${FEATURE_BRANCHES[@]:+"${FEATURE_BRANCHES[@]}"}; do
    git show-ref --verify --quiet "refs/heads/$b" && PUSH_BRANCHES+=("$b")
  done
  # de-dup (feature could equal main/staging in odd setups)
  PUSH_BRANCHES=($(printf '%s\n' "${PUSH_BRANCHES[@]}" | awk '!seen[$0]++'))
  log "will push ancestry: ${PUSH_BRANCHES[*]}"
  if git remote get-url origin >/dev/null 2>&1; then
    ok "origin already set ($(git remote get-url origin))"
  elif gh repo view "$GH_OWNER/$NEW_NAME" >/dev/null 2>&1; then
    log "repo exists – wiring it as origin"
    run git remote add origin "https://github.com/$GH_OWNER/$NEW_NAME.git"
  else
    log "creating private GitHub repo '$GH_OWNER/$NEW_NAME' and wiring origin"
    run gh repo create "$GH_OWNER/$NEW_NAME" --private --source=. --remote=origin
  fi
  run git push -u origin "${PUSH_BRANCHES[@]}"
  log "remote heads now:"; run_sh "git ls-remote --heads origin"
  ok "pushed full ancestry (feature branch has its parent + trunk on the new repo)"
fi

# ---------------------------------------------------------------------------- Step 6b: self-hosted CI runner
if [ "$NO_GITHUB" = 1 ] || [ "$SKIP_RUNNER" = 1 ]; then
  step "Step 6b – Register self-hosted CI runner  [SKIPPED]"
else
  step "Step 6b – Register a self-hosted CI runner for '$GH_OWNER/$NEW_NAME'"
  # ONE source of truth: delegate to the kit's `consort-register-runner` (idempotent — skips an
  # already-online runner, re-registers a stale local config; downloads/caches the actions-runner,
  # mints a token, launches detached, polls online). The rehydrate runbook's Step 6b calls the SAME
  # bin. Resolves via the project's pinned kit through ./scripts/lk.
  _RUNNER_DRY=""; [ "$DRY_RUN" = 1 ] && _RUNNER_DRY="--dry-run"
  ./scripts/lk consort-register-runner --owner "$GH_OWNER" --repo "$NEW_NAME" \
      --runner-version "$RUNNER_VERSION" $_RUNNER_DRY \
    || warn "runner registration did not complete – check: gh api repos/$GH_OWNER/$NEW_NAME/actions/runners"
fi

# ---------------------------------------------------------------------------- Step 7: repoint config + regen .env
step "Step 7 – Repoint config + regenerate .env"
# 7a – .env host/profile/project (Gotcha 0: DATABRICKS_CONFIG_PROFILE overrides DATABRICKS_HOST).
# Seed .env from .env.example when absent (as the manual run did: `cp .env.example .env`)
# so the three pins – above all DATABRICKS_CONFIG_PROFILE – land BEFORE sync-env (7c).
# Skipping the pin until "after sync-env writes .env" never sets DATABRICKS_CONFIG_PROFILE
# (.env.example has no such line, and sync-env writes only connection metadata) -> Gotcha 0.
if [ ! -f .env ] && [ -f .env.example ]; then
  log "7a: no .env yet – seeding from .env.example (so the profile pin precedes sync-env)"
  run cp .env.example .env
fi
if [ -f .env ]; then
  grep -q '^DATABRICKS_HOST=' .env            && sed_inplace "s#^DATABRICKS_HOST=.*#DATABRICKS_HOST=$HOST#" .env           || run_sh "echo 'DATABRICKS_HOST=$HOST' >> .env"
  grep -q '^DATABRICKS_CONFIG_PROFILE=' .env  && sed_inplace "s#^DATABRICKS_CONFIG_PROFILE=.*#DATABRICKS_CONFIG_PROFILE=$PROFILE#" .env || run_sh "echo 'DATABRICKS_CONFIG_PROFILE=$PROFILE' >> .env"
  grep -q '^LAKEBASE_PROJECT_ID=' .env        && sed_inplace "s#^LAKEBASE_PROJECT_ID=.*#LAKEBASE_PROJECT_ID=$NEW_NAME#" .env || run_sh "echo 'LAKEBASE_PROJECT_ID=$NEW_NAME' >> .env"
  ok "7a: .env host/profile/project pinned"
else
  warn "7a: no .env and no .env.example – DATABRICKS_CONFIG_PROFILE will not be pinned (Gotcha 0 risk)"
fi

# 7b – load-bearing config files (edit only if present).
if [ -f deploy-targets.yaml ]; then
  sed_inplace "s#^( *lakebase_project:).*#\\1 $NEW_NAME#" deploy-targets.yaml
  sed_inplace "s#^( *app_name:).*#\\1 $NEW_NAME#" deploy-targets.yaml
  sed_inplace "s#(workspace_path:.*/)[^/]+\$#\\1$NEW_NAME#" deploy-targets.yaml
  # Pin the workspace profile too (the manual run set this from the `your-profile-name`
  # template placeholder); only when it's still the placeholder, so a real value is kept.
  sed_inplace "s#^( *workspace_profile:) *your-profile-name *\$#\\1 $PROFILE#" deploy-targets.yaml
  ok "7b: deploy-targets.yaml -> lakebase_project/app_name/workspace_path/workspace_profile"
fi
for wf in .lakebase/workflow-state.json .consort/workflow-state.json; do
  [ -f "$wf" ] || continue
  if [ "$DRY_RUN" = 1 ]; then log "[dry-run] set project_id=$NEW_NAME in $wf"; else
    python3 -I - "$wf" "$NEW_NAME" <<'PY'
import json,sys
f,name=sys.argv[1],sys.argv[2]
try: d=json.load(open(f))
except Exception: sys.exit(0)
if isinstance(d,dict) and "project_id" in d:
    d["project_id"]=name; json.dump(d,open(f,"w"),indent=2); print("  set project_id in",f)
PY
  fi
done
warn "7b: set lakebase_branch_uid in workflow-state.json to the NEW feature branch's uid"
warn "    (from the Step 3 list-branches output) if the kit doesn't reconcile it in 7c/verify."

# 7c – regenerate DATABASE_URL through the kit (mints a token against the new workspace).
log "7c: regenerating .env via kit sync-env for '$FEATURE_BRANCH'"
run ./scripts/lk lakebase-branch sync-env --instance "$NEW_NAME" --branch "$FEATURE_BRANCH" --host "$HOST"
# Gotcha 4: LAKEBASE_HOST is region-specific; re-read the real endpoint and set it.
if [ "$DRY_RUN" != 1 ] && [ -f .env ]; then
  EP="$(databricks api get "/api/2.0/postgres/projects/$NEW_NAME/branches/$FEATURE_BRANCH/endpoints" -p "$PROFILE" 2>/dev/null \
        | python3 -I -c 'import sys,json
try:
    d=json.load(sys.stdin); h=(d.get("status") or {}).get("hosts") or {}
    print(h.get("host","") if isinstance(h,dict) else "")
except Exception: print("")' || true)"
  if [ -n "$EP" ]; then
    grep -q '^LAKEBASE_HOST=' .env && sed_inplace "s#^LAKEBASE_HOST=.*#LAKEBASE_HOST=$EP#" .env || run_sh "echo 'LAKEBASE_HOST=$EP' >> .env"
    ok "7c: LAKEBASE_HOST set to region endpoint $EP"
  else
    warn "7c: could not auto-read the region endpoint; verify LAKEBASE_HOST manually (Gotcha 4)."
  fi
fi

# 7d – seed the SCM workflow state machine so the build lane can run. lakebase-create-project
# normally writes .lakebase/workflow-state.json; a rehydrated project lacks it, so /build
# refuses ("can't claim a paired git+Lakebase branch"). lakebase-scm-adopt-state constructs it
# from the current git branch + the Lakebase tier inventory. --force makes re-runs idempotent.
#
# It only recognizes a long-running TIER branch (main/staging) or a feature/<slug> branch – NOT
# a feature-<id> branch like feature-f2-stock-adjustment (else: "unrecognized-branch"). So seed
# from a tier branch, then return to the working branch; the build lane claims the feature
# branch afterwards.
# First commit the config edits (deploy-targets.yaml from 7b) so the tier hop below checks out
# over a CLEAN working tree. Carrying an uncommitted tracked edit across `git checkout` is
# fragile — it only succeeds while the file is identical across tiers; a divergence would make
# the checkout refuse ("local changes would be overwritten"). Commit first and that's a non-issue.
if [ "$DRY_RUN" != 1 ] && ! git diff --quiet; then
  git add -u
  git commit -q -m "chore: point project config at $NEW_NAME ($PROFILE)" && ok "committed config edits (clean tree for the tier hop)"
fi

log "7d: seeding SCM workflow state (lakebase-scm-adopt-state, from a tier branch)"
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] (checkout tier) ./scripts/lk lakebase-scm-adopt-state --instance $NEW_NAME --force"
else
  SEED_TIER=staging; git show-ref --verify --quiet refs/heads/staging || SEED_TIER=main
  CUR_BRANCH="$(git branch --show-current)"
  git checkout -q "$SEED_TIER"
  ./scripts/lk lakebase-scm-adopt-state --instance "$NEW_NAME" --force \
    || warn "7d: scm-adopt-state failed; /build may refuse until SCM state is seeded"
  git checkout -q "$CUR_BRANCH"
fi

# 7e – claim the feature branch: advances workflow-state scaffold-complete -> feature-claimed,
# cuts the paired Lakebase branch, and syncs .env. Without this, /build refuses (feature_id is
# empty, so it would write onto the tier parent). The feature-id is the .consort/features/<id>
# that matches the current feature-<slug> branch (recovering the dir's exact casing, e.g.
# feature-f2-stock-adjustment -> F2-stock-adjustment).
case "$FEATURE_BRANCH" in
  feature-*|feature/*)
    FEATURE_ID="${FEATURE_BRANCH#feature-}"; FEATURE_ID="${FEATURE_ID#feature/}"
    for d in .consort/features/*/; do
      bn="$(basename "$d")"
      [ "$(printf '%s' "$bn" | tr '[:upper:]' '[:lower:]')" = "$(printf '%s' "$FEATURE_ID" | tr '[:upper:]' '[:lower:]')" ] && { FEATURE_ID="$bn"; break; }
    done
    log "7e: claiming feature '$FEATURE_ID' (lakebase-scm-claim-feature-branch)"
    run ./scripts/lk lakebase-scm-claim-feature-branch "$FEATURE_ID" \
      || warn "7e: claim failed; run ./scripts/lk lakebase-scm-claim-feature-branch <feature-id> before /build"
    ;;
  *) log "7e: branch '$FEATURE_BRANCH' is not a feature-* branch – skipping claim" ;;
esac

# 7f – commit any remaining tracked edits from the SCM steps (e.g. .lakebase/workflow-state.json
# advanced to feature-claimed by 7d/7e). deploy-targets.yaml was already committed before the
# tier hop. The build lane's experiment fork REFUSES to run over a dirty working tree, so land
# these before /build. `git add -u` stages only tracked modifications (never .env, gitignored).
if [ "$DRY_RUN" != 1 ] && ! git diff --quiet; then
  git add -u
  git commit -q -m "chore: record SCM feature-claimed state for $NEW_NAME" && ok "7f: committed SCM-state edits (clean tree for the build lane)"
fi

# 7g – provision CI auth secrets. lakebase-create-project sets these at create time, but a
# rehydrated project (Steps 5-6 detach+re-attach to a BRAND NEW repo) starts with an empty
# Actions secret store — so a promotion CI run later fails the whole feature on an empty
# DATABRICKS_TOKEN → no DATABASE_URL → the test step aborts (observed: secrets simply MISSING,
# not expired). Mint a fresh CI PAT and set DATABRICKS_HOST / LAKEBASE_PROJECT_ID /
# DATABRICKS_TOKEN now, then verify all three landed. The CLI resolves host + project-id from
# the .env pinned in Step 7 and the target repo from the origin set in Step 6 — no flags needed.
# Needs the GitHub repo, so skip under --no-github.
if [ "$NO_GITHUB" = 1 ]; then
  step "Step 7g – Provision CI auth secrets  [SKIPPED: --no-github]"
else
  step "Step 7g – Provision CI auth secrets for '$GH_OWNER/$NEW_NAME'"
  if [ "$DRY_RUN" = 1 ]; then
    log "[dry-run] ./scripts/lk lakebase-sync-ci-secrets"
  elif ./scripts/lk lakebase-sync-ci-secrets; then
    ok "7g: CI secrets (DATABRICKS_HOST / LAKEBASE_PROJECT_ID / DATABRICKS_TOKEN) set + verified"
  else
    warn "7g: CI secrets NOT fully provisioned — the next promotion CI run will fail on empty"
    warn "    DATABRICKS_TOKEN. Repair with: ./scripts/lk lakebase-sync-ci-secrets"
  fi
fi

# 7h – seed .consort/next.json so the dashboard + /consort:start preflight show the resumable
# state IMMEDIATELY on a fresh clone, before any drive run writes it. next.json is the drive's
# runtime stop-state (gitignored), so a rehydrated project never carries one; without it the
# /consort:start preflight resolves feature=null and dead-ends on a scope-less consort-next.
# Regenerate it from the READ-ONLY consort-next snapshot for the claimed feature (no model, no
# writes beyond this file). Leaves it gitignored/untracked — the next drive stop refreshes it.
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] (if feature) ./scripts/lk consort-next --feature <F> --json > .consort/next.json"
elif [ -n "${FEATURE_ID:-}" ]; then
  step "Step 7h – Seed .consort/next.json (resumable state for the dashboard / start)"
  if ./scripts/lk consort-next --feature "$FEATURE_ID" --json > .consort/next.json 2>/dev/null \
       && [ -s .consort/next.json ]; then
    ok "7h: wrote .consort/next.json for $FEATURE_ID"
  else
    rm -f .consort/next.json
    warn "7h: could not generate next.json (non-fatal; /consort:start resolves the feature from .consort/features/)"
  fi
fi

# ---------------------------------------------------------------------------- Step 7i: pre-sync env
# Prepare the project so the FIRST build-lane turn runs clean: create the Python
# venv (so `alembic` resolves without a mid-turn `uv sync`) and install client
# deps. The build lane's migrate primitives already fall back to `uv run alembic`
# on a never-synced project, and run-tests.sh self-heals client deps — so this is
# belt-and-suspenders: it spares the driver's first migration + first client test
# the sync cost mid-turn, and lets a bare `alembic`/`vitest` run outside those
# wrappers still find its bin. Non-fatal throughout: a failure here never aborts
# rehydration (the wrappers sync on first use).
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] (if pyproject) uv sync --extra dev ; (if client) npm ci --include=dev"
else
  step "Step 7i – Pre-sync project environment (venv + client deps)"
  if [ -f pyproject.toml ] && command -v uv >/dev/null 2>&1; then
    if uv sync --extra dev >/dev/null 2>&1; then
      ok "7i: python venv synced (.venv with dev extras)"
    else
      warn "7i: 'uv sync --extra dev' failed (non-fatal; 'uv run' / run-tests.sh sync on first use)"
    fi
  fi
  if [ -f client/package.json ]; then
    if [ -f scripts/scrub-npm-lock.sh ]; then
      # shellcheck source=/dev/null
      . scripts/scrub-npm-lock.sh 2>/dev/null || true
      if command -v scrub_npm_proxy_lock >/dev/null 2>&1; then
        scrub_npm_proxy_lock client/package-lock.json 2>/dev/null || true
      fi
    fi
    if ( cd client && if [ -f package-lock.json ]; then npm ci --include=dev; else npm install --include=dev; fi ) >/dev/null 2>&1; then
      ok "7i: client deps installed"
    else
      warn "7i: client dep install failed (non-fatal; run-tests.sh installs them on first use)"
    fi
  fi
fi

# ---------------------------------------------------------------------------- Step 7z: trust the workspace
# Headless role agents (claude -p, spawned by `--gates proxy` drives) DROP the project's
# .claude/settings.json allowlist on an UNTRUSTED workspace ("Ignoring N permissions.allow entries …
# this workspace has not been trusted") and fall back to defaults — a Bash/Write tool call can then
# gate with no approver and hang ~600s → the build stalls into HIL. A freshly stood-up project was
# never trusted interactively, so set the flag HERE, at stand-up, as the human who just ran setup.sh.
# (Setting it from INSIDE an agent is blocked as self-modification of the trust guard; a bootstrap the
# human runs is the sanctioned path.) Idempotent + additive — leaves all other ~/.claude.json keys intact.
step "Step 7z – Trust the workspace (headless-agent prerequisite)"
if [ "$DRY_RUN" = 1 ]; then
  log "[dry-run] set projects['$REPO_ROOT'].hasTrustDialogAccepted = true in ~/.claude.json"
else
  CLAUDE_JSON="$HOME/.claude.json" TRUST_ROOT="$REPO_ROOT" python3 -I - <<'PY' && ok "workspace trusted: $REPO_ROOT" || warn "could not set workspace trust; accept the Claude trust dialog once in the project"
import json, os
path = os.environ["CLAUDE_JSON"]; root = os.environ["TRUST_ROOT"]
try:
    with open(path) as f: cfg = json.load(f)
except (FileNotFoundError, ValueError):
    cfg = {}
cfg.setdefault("projects", {}).setdefault(root, {})["hasTrustDialogAccepted"] = True
with open(path, "w") as f: json.dump(cfg, f, indent=2)
PY
fi

# ---------------------------------------------------------------------------- Step 8: verify
step "Step 8 – Verify"
run_sh "git remote -v || true"
[ -f .env ] && run_sh "grep -E '^(DATABRICKS_HOST|DATABRICKS_CONFIG_PROFILE|LAKEBASE_PROJECT_ID|LAKEBASE_HOST|LAKEBASE_BRANCH_ID)' .env || true"
run_sh "./scripts/lk lakebase-doctor 2>/dev/null | grep -iE 'databricks-auth|config-profile|lakebase-project' || true"
run_sh "./scripts/lk lakebase-branch list --instance '$NEW_NAME' 2>/dev/null || true"
run_sh "./scripts/lk lakebase-scm-state 2>/dev/null || true"

# Leave the repo on the feature branch – that's where the build lane runs – no matter
# what branch was current when the script was launched.
if [ "$DRY_RUN" != 1 ] && [ "$(git branch --show-current)" != "$FEATURE_BRANCH" ]; then
  git checkout "$FEATURE_BRANCH"
fi
ok "on branch $(git branch --show-current 2>/dev/null || echo "$FEATURE_BRANCH")"

cat <<EOF

$C_GREEN Setup complete.$C_OFF  Project '$NEW_NAME' on $HOST. On branch $FEATURE_BRANCH, in $REPO_ROOT.

Checks (verify above):
  • lakebase-doctor: Authenticated to $HOST, CLI profile pinned: $PROFILE
  • lakebase-branch list: production / staging / $FEATURE_BRANCH all READY

${C_BLUE}Next:${C_OFF}
  claude
  then /consort:start           picks up at the build lane and prompts you to build F1
EOF

# The directory was renamed out from under your shell, so your shell's working dir is now
# stale (old name). A script can't change its parent shell's directory – so when we're on a
# terminal, re-exec a fresh login shell IN the new directory, which lands you there
# automatically (type 'exit' to return to your original shell). Otherwise, print the cd.
if [ "$DRY_RUN" != 1 ] && [ "$RENAMED" = 1 ]; then
  if [ -t 0 ] && [ -t 1 ]; then
    printf '\n%s•%s refreshing your shell in %s …\n' "$C_DIM" "$C_OFF" "$REPO_ROOT"
    cd "$REPO_ROOT"
    exec "$SHELL" -l
  else
    printf '\n%s!%s your shell is still in the old directory name – run: cd "%s"\n' "$C_YELLOW" "$C_OFF" "$REPO_ROOT" >&2
  fi
fi
