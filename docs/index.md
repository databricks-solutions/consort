# Consort

Consort keeps AI-written code clean and correct: spec-first and test-driven, driven by
a deterministic state machine with human-approval gates and immutable tests. Engineering
discipline is no longer left to chance at the whim of a model. Every green is a real test
run on a live branch of a real Lakebase database, enforced by contract, not suggestions.

Consort takes its name from music. A *consort* is an ensemble that plays in concert: each
musician holds one part, and a conductor keeps them in time. Consort applies that to
building software. A set of agents each take on one familiar role from the software
lifecycle (a spec author, an architect, a DBA, a test strategist, a UX designer, and a
navigator/driver pair at the keyboard), while the product owner is the human's own seat,
a deterministic conductor keeps them in sequence, and the human approves every gate. No
agent plays another's part.

## What Consort builds

Consort builds **transactional application backends** (an API, and optionally a web UI)
on [Lakebase](https://www.databricks.com/product/lakebase), Databricks' serverless,
Postgres-compatible OLTP database that branches in about a second. Every git branch is
paired with its own Lakebase branch, so each has a real, isolated database and the schema
evolves in lockstep with the code.

It is for building app backends on Postgres. It is not a data-engineering tool: no ETL or
ELT, no analytics, BI, or dashboards, no Lakeflow, Jobs, or notebooks, no Spark or
warehouse compute, and no work against the Delta Lakehouse. See [Positioning](positioning.md)
for how Consort compares to adjacent surfaces and other spec-first tools.

## Why Consort

AI agents write code fast, but you cannot assume the code is correct or maintainable over
the long haul. On their own they can mark a task done with no test behind it, drift off
the request, weaken a test to reach green, tangle the layers, or lose the plan across a
context reset. The database is the hardest part to get right: it is the one dependency you
cannot cheaply branch, so it gets faked with mocks that fall out of sync, or shared across
a staging box the tests quietly diverge from.

Lakebase removes that constraint. A database branch is a real, governed, copy-on-write copy
created in about a second, so the work runs against real data instead of a mock. Consort
builds on that to make an agent's "done" checkable. Every increment is:

- **Verified against real data**: "green" means a real test runner passed against a live
  database branch, not an agent's say-so.
- **Independently reviewed**: the agent that writes the code is never the one that judges it.
- **Spec-first and immutable**: intent is frozen at a hashed gate, and within a unit of work
  the tests cannot be edited to force a pass.
- **Deterministically driven**: the control loop is codified, so it cannot drift, skip a
  step, or get lost after a long session.
- **Human-gated**: the gates fail closed, and nothing advances past one without your approval.

## Next

- [Getting started](getting-started.md): install and run your first project.
- [How it works](how-it-works.md): the ensemble and the loop.
- [The workflow and gates](workflow.md): the spec-first design lane and test-driven build lane.
