#!/usr/bin/env bash
#
# resolve-consort-root.sh , print the Consort KIT ROOT: the directory that
# contains dist/bin/consort/*.cli.js (and dist/dashboard, dist/bin/lakebase/...).
#
# WHY this exists: the Claude plugin installs from the git repo (a marketplace
# checkout of a tagged ref). That checkout is SOURCE ONLY , dist/ is NOT committed
# to git; it ships in the npm tarball, which is the release artifact. So the
# plugin bootstrap in commands/start.md cannot read dist/ out of its own checkout.
# This resolver bridges the gap with the SAME version-keyed cache the scaffolded
# project's ./scripts/lk shim uses, so the plugin bootstrap and a project share one
# cache slot. Resolution order mirrors the Copilot coordinator's Setup
# (LAKEBASE_KIT_DIR dev override -> installed kit -> npm) and lk's resolve_pkg
# cache convention (keep the two in step: ~/.cache/consort/v<version>/).
#
# Prints the resolved root on stdout; all progress/errors go to stderr. Exits
# non-zero (with a message) if it cannot resolve a complete kit.
set -eu

pkg="@databricks-solutions/consort"

die() { echo "consort: $*" >&2; exit 1; }

# 1. Dev override: a built checkout pointed at explicitly.
if [ -n "${LAKEBASE_KIT_DIR:-}" ] && [ -d "${LAKEBASE_KIT_DIR}/dist/bin" ]; then
  printf '%s\n' "$LAKEBASE_KIT_DIR"; exit 0
fi

# Find the plugin checkout (source only; it always has .claude-plugin/plugin.json).
# Prefer a dir the caller (start.md / bootstrap.sh) already located, then
# $CLAUDE_PLUGIN_ROOT, then the NEWEST cached install that CARRIES THIS RESOLVER ,
# so an older pre-resolver install (which still has .claude-plugin/plugin.json) can
# never shadow a newer one and make us resolve the wrong version.
plugin="${CONSORT_PLUGIN_DIR:-${CLAUDE_PLUGIN_ROOT:-}}"
if [ -z "$plugin" ] || [ ! -f "$plugin/.claude-plugin/plugin.json" ]; then
  plugin="$(ls -d "$HOME/.claude/plugins/cache/databricks-solutions/consort"/*/ 2>/dev/null \
    | sort -rV \
    | while IFS= read -r d; do
        d="${d%/}"
        [ -f "$d/scripts/resolve-consort-root.sh" ] && [ -f "$d/.claude-plugin/plugin.json" ] && { printf '%s\n' "$d"; break; }
      done)"
fi

# 2. Back-compat / dev build: the plugin checkout itself carries a built dist
#    (an older release that still committed dist/, or a locally-built checkout).
if [ -n "${plugin:-}" ] && [ -d "$plugin/dist/bin" ]; then
  printf '%s\n' "$plugin"; exit 0
fi

# 3. Resolve the published package at the plugin's OWN version into the shared
#    version-keyed cache (same slot lk uses, so a scaffolded project reuses it).
ver=""
if [ -n "${plugin:-}" ] && [ -f "$plugin/.claude-plugin/plugin.json" ]; then
  ver="$(node -p "require('$plugin/.claude-plugin/plugin.json').version" 2>/dev/null || true)"
fi
[ -n "$ver" ] || die "cannot determine the plugin version (no .claude-plugin/plugin.json found); set LAKEBASE_KIT_DIR to a built kit checkout."

ref="v${ver}"                                                   # cache slot form (matches lk)
cache_root="${XDG_CACHE_HOME:-$HOME/.cache}/consort"
cache="${cache_root}/${ref}"
pkg_dir="${cache}/node_modules/${pkg}"

if [ ! -d "${pkg_dir}/dist/bin" ]; then
  mkdir -p "$cache_root"
  tmp="$(mktemp -d "${cache_root}/.tmp.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  echo "consort: installing the kit (${pkg}@${ver}) , one-time per version, cached and reused across projects…" >&2
  # Registry tarball ships a prebuilt dist/, so --omit=dev (no build toolchain) is
  # correct and fast; --no-audit --no-fund drop registry round-trips.
  if ! npm install --no-save --prefer-online --omit=dev --no-audit --no-fund \
        --prefix "$tmp" "${pkg}@${ver}" >&2; then
    die "kit install failed (${pkg}@${ver}). Is the version published to npm, and is the network reachable?"
  fi
  [ -d "${tmp}/node_modules/${pkg}/dist/bin" ] || die "kit install of ${pkg}@${ver} produced no dist/bin."
  # Promote atomically into the version-keyed slot (lose a race gracefully: if
  # another process already populated it, use theirs).
  rm -rf "$cache" 2>/dev/null || true
  if ! mv "$tmp" "$cache" 2>/dev/null; then
    [ -d "${pkg_dir}/dist/bin" ] || die "could not finalize kit cache at ${cache}."
  fi
  trap - EXIT
fi

[ -d "${pkg_dir}/dist/bin" ] || die "resolved kit at ${pkg_dir} has no dist/bin."
printf '%s\n' "$pkg_dir"
