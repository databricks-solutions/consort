# Compatibility policy

This policy describes how Consort versions, what consumers can rely on across releases, and how
a scaffolded project pins and upgrades the kit it runs.

## Versioning

Consort follows Semantic Versioning. It is pre-1.0 today, so the public surface is still
stabilizing: a minor bump can carry a behavioral change. Breaking changes are called out in the
release notes and the changelog. Once the surface stabilizes at 1.0, breaking changes are
confined to major bumps.

The release artifact is the npm package. `dist/` is built at publish and shipped in the tarball;
it is not committed to the git repository.

## Deterministic kit pinning

A scaffolded project records the exact kit release it was created with in `.lakebase/kit-ref`
(for example `v0.4.59`), an immutable tag. The project's `./scripts/lk` shim always resolves that
same version from a version-keyed cache, so a project never silently drifts onto a moving branch.
Upgrading the kit a project runs is an explicit step, never something a background tip move does
to the project mid-work.

The Claude Code plugin resolves the kit from the npm package at the plugin's own version, so the
plugin bootstrap and a scaffolded project share one version-keyed cache slot.

## Upgrading a scaffolded project

When a new kit version ships, a project opts in to it:

- `/consort:start` surfaces a notice when the project is behind (throttled, silent when current,
  never blocking).
- `./scripts/lk --warm` pulls the newest kit the project's phases run against.
- `./scripts/lk lakebase-update-agents` and `lakebase-update-commands` refresh the scaffolded
  role definitions and workflow commands (project creation only seeds these; a role-prompt fix
  does not reach an existing project until you refresh).

## Migration and schema compatibility

Shipped migrations are immutable: a migration that has been released is never edited in place. A
schema change lands as a new migration, and the parent-tier promotion applies it forward. This
keeps a deployed database and the project's migration history consistent across increments.

## Deprecation

A deprecated flag, CLI, or config field is kept working for at least one minor release after the
deprecation is announced in the release notes, and is removed no earlier than the next release
after that. Removals are listed in the changelog.
