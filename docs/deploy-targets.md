# Deploy targets

Consort scaffolds a standalone transactional application (a client and a backend on Lakebase).
The deploy step is a **typed, pluggable target** declared in the project's `deploy-targets.yaml`,
not a single hardcoded destination.

- A `local` working-software target ships today. It is what the deploy gate exercises: the
  increment runs as real working software against its Lakebase branch so you can accept it.
- Other host types are a declared extension point. The target type is pluggable by design, so
  Consort does not bind you to a specific host.

Consort does not itself produce a Databricks App; it scaffolds a standalone app and deploys the
`local` target today. Wiring additional host targets is an extension point, not current behavior.

The language and migration toolchain are likewise your choice (for example the migration runner),
declared per project. Consort assumes Postgres because the verification model, an ephemeral
copy-on-write branch you can test against and throw away, is what Lakebase Postgres provides.

See [Positioning](positioning.md) for the fuller FAQ on fit and boundaries.
