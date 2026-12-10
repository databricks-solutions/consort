# Getting started

Consort runs against a real Lakebase database (there is no mock mode), so a few tools and a
Lakebase-enabled Databricks workspace have to be in place first.

## Step 0: install Consort and set up your environment

One command detects what is missing, offers to install it, installs the Claude Code plugin,
and pre-downloads the Consort toolkit so your first project's setup does not stop for that
download:

```bash
bash <(curl -sL https://tinyurl.com/consort-bootstrap)
```

The doctor verifies the Databricks CLI (and that the workspace has **Lakebase enabled**),
plus Node 20+, Python 3.10+, JDK 17+, `gh`, and npm, each with a fix hint. `/consort:start`
and `lakebase-create-project` run the same doctor as a gate and refuse to provision until it
passes, so the check still happens even if you skip this step.

### Prerequisites

The bootstrap checks and installs these for you; they are listed here for reference.

- **Node.js 20+** and npm
- **Databricks CLI v1.0.0+**, authenticated to a workspace with Lakebase enabled
- **Python 3.10+** (for the alembic venv the live driver manages)
- **GitHub CLI (`gh`)** authenticated, for self-hosted-runner setup
- **JDK 17+** for the Flyway live path (the CLI itself is auto-downloaded)

## Step 1: start the workflow

In any session, run:

```
/consort:start
```

In a fresh folder, `/consort:start` walks you through creating a Lakebase-paired project: a
repo, a paired database, and the role agents and commands scaffolded into it. In a project
that already has a `.consort/` directory (Consort's spec-first, test-driven state), it resumes
wherever you left off.

## What to expect

Consort drives the loop `/plan -> /design -> /build -> /deploy` and stops at every gate for you:

- at the **design gate**, you review and approve the frozen spec: the stories and acceptance
  criteria, the ordered test list, and the DBA's schema plan;
- through the **build**, each cycle writes a failing test, makes it pass against a live
  database branch, then refactors;
- at the **deploy** and **promote** gates, you approve the release and the migration to the
  parent tier.

Nothing advances past a gate without you.

## Walk through a full first project

`examples/first-project/` in the repository is a step-by-step walkthrough of one session,
install to first shipped feature, using a sample inventory app (StockFlow). It ships
copy-ready seed files so you can launch your own project from the example instead of starting
from a blank page.

## Running on GitHub Copilot

Consort can drive its role turns through the GitHub Copilot CLI instead of Claude Code: the
same deterministic orchestrator, gates, and test-driven loop, with each role run as
`copilot -p`. The executor is chosen once, when the project is created
(`lakebase-create-project ... --executor copilot`). To route turns through Databricks with
Unity Gateway, install `ug` and launch either executor through it (`ug copilot` / `ug claude`).
See the repository README for the full Copilot install and run steps.
