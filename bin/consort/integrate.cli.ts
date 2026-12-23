#!/usr/bin/env node
// consort-integrate: the rebase-and-revise step for a COMPLETED feature (consort/deploy/integrate-parent.ts).
// Squash-rebases the feature branch onto its parent tier, re-points the feature's unshipped migrations
// onto the parent's head, and re-forks the feature's Lakebase branch from the parent, so the feature
// deploy that follows verifies the integrated code on the integrated schema. Real conflicts are left
// for the Navigator (assess-rebase) and the Driver (revise-rebase); the finalize flags record their turns.
//
//   consort-integrate --feature <F> [--project-dir <d>] [--tdd-dir <d>]      # run / finish the step
//   consort-integrate --feature <F> --mark-assessed                           # after the Navigator turn
//   consort-integrate --feature <F> --mark-revised                            # after the Driver turn
//
// Exit 0 on success (including "conflicts routed"); 2 on a usage or substrate error.

import { resolveConsortDir } from "../../consort/config/consort-paths.js";
import { integrateParent, markRebaseAssessed, markRebaseRevised } from "../../consort/deploy/integrate-parent.js";

interface Args {
  projectDir: string;
  consortDir?: string;
  feature?: string;
  markAssessed: boolean;
  markRevised: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { projectDir: process.cwd(), markAssessed: false, markRevised: false };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--project-dir": out.projectDir = argv[++i]; break;
      case "--tdd-dir": case "--consort-dir": out.consortDir = argv[++i]; break;
      case "--feature": out.feature = argv[++i]; break;
      case "--mark-assessed": out.markAssessed = true; break;
      case "--mark-revised": out.markRevised = true; break;
      case "-h": case "--help":
        process.stdout.write("consort-integrate --feature <F> [--mark-assessed | --mark-revised] [--project-dir <d>] [--tdd-dir <d>]\n");
        process.exit(0);
    }
  }
  return out;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.feature) {
    process.stderr.write("consort-integrate: --feature is required.\n");
    return 2;
  }
  const consortDir = args.consortDir ?? resolveConsortDir(args.projectDir);
  try {
    if (args.markAssessed) {
      const m = markRebaseAssessed(consortDir, args.feature);
      process.stdout.write(
        (m.directives ?? []).length > 0
          ? `consort-integrate: assess-rebase recorded ${m.directives?.length} directive(s); the Driver revises next.\n`
          : `consort-integrate: assess-rebase wrote no directives; raising the rebase conflict to a human.\n`,
      );
      return 0;
    }
    if (args.markRevised) {
      markRebaseRevised(consortDir, args.feature);
      process.stdout.write("consort-integrate: revise-rebase recorded; the integrate step finishes the rebase next.\n");
      return 0;
    }
    const r = await integrateParent({ projectDir: args.projectDir, consortDir, featureId: args.feature });
    process.stdout.write(`consort-integrate: ${r.message}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`consort-integrate: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

main().then((c) => process.exit(c));
