# The workflow and gates

Consort is a loop of small increments. Each increment moves through a spec-first design lane
and a test-driven build lane, then deploys and promotes. Every phase boundary is a
human-approval gate that fails closed.

## Design lane (spec-first)

Intent becomes a frozen specification before any code is written.

1. The **Spec Author** turns a feature request into a structured, testable specification:
   stories, each with acceptance criteria written so a test can demonstrate them.
2. The **Architect Reviewer** adds the layering lens, the non-functional requirements, and the
   persistence invariants the build must respect.
3. The **DBA** produces the physical schema and a per-story migration plan.
4. The **Test Strategist** derives the ordered master test list from the acceptance criteria.
5. For user-facing work, the **UX Designer** establishes the design system and information
   architecture.

The spec and its test list then freeze at a **hashed gate**: the target cannot move mid-build.
Spec-first means the spec is drafted, reviewed, and frozen before any build cycle runs; the
spec, the architecture, and the database all evolve increment over increment, never silently
within one.

## Build lane (test-driven)

The build runs red-green-refactor against a copy-on-write branch of real data.

1. **RED**: the Navigator writes a failing test drawn from the frozen test list.
2. **GREEN**: the Driver writes the least code that honestly passes, run against a live Lakebase
   branch, not a mock.
3. **REFACTOR**: the Driver cleans up with the tests still green.

Tests are **immutable within a unit of work**: the build cannot edit a test to force a pass. A
failed verify routes to a bounded repair that likewise never touches the tests. "Green" is a
real test runner passing against a live database branch.

## Deploy and promote (deterministic)

The orchestrator, not an agent, deploys and verifies the increment, then drives the pull
request, CI, merge, and the migration to the parent tier. You approve the deploy and promote
gates.

## The gates

Gates fail closed; nothing advances past one without your approval:

- **Design gate**: approve the frozen spec (stories and acceptance criteria, the ordered test
  list, the DBA's schema plan, and the UX assets for user-facing work).
- **Deploy gate**: approve the working-software release of the increment.
- **Promote gate**: approve the migration of the increment to the parent tier.

Consort orients a first-time user at each new gate type with one plain line (what happened,
what this gate decides, what the choices do), then stays terse on later gates of the same type.

## The paired-branch substrate

Every git branch is paired with its own Lakebase branch, created in about a second as a
governed, copy-on-write copy. That is what makes test-driven development against real data
practical: experiments are cheap, schema diffs are parent-aware, and each branch has its own
real database. A green result is a real run against that branch, thrown away when the work is done.
