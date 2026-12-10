# How it works

## The ensemble

Each agent owns one concern and communicates only through the artifacts it produces and the
ones it consumes, in the order a lifecycle would run them. No shared memory, one job each:
the spec the Spec Author produces is what the Architect Reviewer reads, whose contract the
DBA and Test Strategist build on in turn.

| Agent | Lifecycle role | Owns |
|---|---|---|
| **Product Owner** | Product | the backlog and each story's acceptance criteria |
| **Spec Author** | Analysis | the structured, testable specification |
| **Architect Reviewer** | Architecture | the layering lens, NFRs, and the persistence invariants |
| **DBA** | Data | the physical schema and the per-story migration plan |
| **Test Strategist** | Test design | the ordered master test list drawn from the ACs |
| **UX Designer** | Experience | the interface design, for user-facing work |
| **Navigator** | Test + review | the failing test (RED), and review of the code that answers it |
| **Driver** | Implementation | the minimal honest code (GREEN), then the refactor |

The product owner is the human's own seat (you, or a Human Proxy standing in headless). A
deterministic conductor (`consort-drive`) keeps the roles in sequence; it is not an LLM agent.

## The loop

Consort runs as a loop of small increments, `/plan -> /design -> /build -> /deploy`, and you
decide every gate:

- **Design (spec-first).** Intent becomes a specification and the list of tests that will
  demonstrate it, then freezes at a hashed gate so the target cannot move mid-build. The Spec
  Author, Architect Reviewer, DBA, and Test Strategist each add their part (plus the UX
  Designer for user-facing work).
- **Build (test-driven).** The Navigator writes a failing test; the Driver makes it pass with
  the least code that honestly passes, then refactors, each cycle against a copy-on-write
  branch of real data. A failed verify routes to a bounded repair that never touches the tests.
- **Deploy and promote (deterministic).** The orchestrator, not an agent, deploys and verifies
  the increment and drives the PR, CI, merge, and parent-tier migration. You approve the deploy
  and promote gates.

Routing between phases is a program, not a model's choice, so the loop cannot drift, be argued
out of a step, or be lost across a context reset.

## What makes Consort different

Other spec-first frameworks ask the agent to comply: a strong spec then a trusted build, or a
firm test-first rule the model is told to honor. Under pressure to go green, an agent can set
either aside. Consort puts the controls in a deterministic state machine the agent runs inside
but cannot edit: routing is code, human-approval gates fail closed, tests are immutable within
a unit of work, and green means a real run against a real database. Engineering discipline is
enforced by contract, not suggestions.

## Runs in your editor

Consort is terminal-first but detects and launches into any VS Code-compatible IDE. On start it
offers to open your project and its Consort extension there, or to keep driving from the
terminal. The extension is a live viewer that keeps you in lockstep with what Consort is
building: the paired branches, the current phase and gates, and each role's progress, turn by
turn, with each artifact surfaced as it lands.
