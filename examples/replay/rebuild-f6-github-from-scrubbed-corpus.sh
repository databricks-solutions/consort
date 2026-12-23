#!/usr/bin/env bash
# ONE-OFF custom replay: rebuild feature-f6 git history + GitHub + Lakebase branch
# from the SCRUBBED run17 corpus, then STOP so live capture resumes at S2.
# Phase 1 = LOCAL + reversible (backup: feature-f6-PRE-restore-backup). Phase 2 =
# OUTWARD-FACING (push + Lakebase). --dry-run = Phase 1 only.
set -euo pipefail

PROJ="/Users/kevin.hartman/code/tdd-workflow-smoke/stockflow-instrumented-20260809-105157"
REC="/Users/kevin.hartman/code/databricks-solutions/consort/examples/replay/captures/stockflow-instrumented-20260809-105157"
STORY="S1-add-and-backfill-columns"
BUILD="${REC}/recorded-build/features/F6-split-tracking-code/stories/${STORY}/turns"
ANCHOR="d4f6f7d"
FEATURE="feature-f6-split-tracking-code"
EXP="experiment-${STORY}-exp1"
PROFILE="fevm-serverless-stable-ecparr"

DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1
log(){ printf '[rebuild-f6] %s\n' "$*" >&2; }

COMMIT_TURNS=(
  "002-driver" "004-driver" "007-driver"
  "009-driver-repair-AC2-backfill-parses-conforming-code"
  "012-driver" "014-driver" "017-driver" "019-driver" "022-driver"
)

EXCLUDES=(
  --exclude ".git" --exclude ".consort" --exclude ".consort.*"
  --exclude ".sftdd" --exclude ".tdd" --exclude ".lakebase"
  --exclude ".claude" --exclude ".github" --exclude "scripts"
  --exclude "node_modules" --exclude ".venv" --exclude "venv"
  --exclude "__pycache__" --exclude "*.pyc" --exclude ".pytest_cache"
  --exclude ".env" --exclude ".DS_Store" --exclude ".tmp"
)

cd "$PROJ"
log "Phase 1 (local): rebuild ${FEATURE} from scrubbed corpus, anchor=${ANCHOR}"
pgrep -f "drive.cli" >/dev/null && { echo "drive.cli running; abort" >&2; exit 1; }

git checkout -B "$EXP" "$ANCHOR" >/dev/null 2>&1
log "cut $EXP from $ANCHOR"

i=0
for t in "${COMMIT_TURNS[@]}"; do
  SNAP="${BUILD}/${t}/code"
  [[ -d "$SNAP" ]] || { echo "missing snapshot $SNAP" >&2; exit 1; }
  rsync -a --delete "${EXCLUDES[@]}" "$SNAP"/ "$PROJ"/ 2>/dev/null
  git add -A 2>/dev/null
  git reset -q -- .consort .consort.* .claude scripts .github 2>/dev/null || true
  git commit -q -m "green: replay ${t} (S1 build from scrubbed corpus)" 2>/dev/null || log "  (no delta at $t)"
  i=$((i+1))
done
log "replayed ${i} code turns onto $EXP"

FORK=$(grep -h '^down_revision' alembic/versions/*.py 2>/dev/null | sed 's/.*= *//' | sort | uniq -d | tr -d ' "' | grep -v '^None$' || true)
[[ -n "$FORK" ]] && { echo "MULTI-HEAD fork remains (down_revision=$FORK) — abort" >&2; exit 1; }
log "single alembic head confirmed ($(ls alembic/versions/*.py | wc -l | tr -d ' ') migrations)"

git checkout -B "$FEATURE" "$ANCHOR" >/dev/null 2>&1
git merge --no-ff -q "$EXP" -m "Merge branch '${EXP}' into ${FEATURE}" 2>/dev/null
log "merged $EXP -> $FEATURE (S1 accepted). Local rebuild complete:"
git log --oneline "$ANCHOR..$FEATURE" | sed 's/^/    /' >&2

if [[ "$DRY_RUN" == "1" ]]; then
  log "DRY-RUN: stopping before Phase 2. Nothing outward-facing done."
  exit 0
fi

export DATABRICKS_CONFIG_PROFILE="$PROFILE"
log "Phase 2: force-push ${FEATURE} + staging + main to GitHub"
git push --force-with-lease origin "$FEATURE" 2>&1 | sed 's/^/    /'
git push origin staging main 2>&1 | sed 's/^/    /' || true
log "STOP: git/GitHub rebuilt to S1-accepted end-state. Lakebase re-fork next. Ready to RESUME recording."
