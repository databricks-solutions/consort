// prior-story-deprecation: evolutionary design for a downstream finding. When the Navigator assesses a GREEN
// failure as a SPEC-DEFECT whose wrong tests belong to OTHER, already-ACCEPTED stories (the Action Tracker
// F2/S2 case: S1's T23 relied on people nothing creates), accepted work is never unwound. Instead:
//
//   1. the prior tests are flagged SUPERSEDED for the current AC, so the existing green-superseded route lets
//      the Driver retire or rewrite exactly those tests (never product code, never the accepted story);
//   2. each prior item's `notes` records the deprecation (by which story, why), so the ledger shows it;
//   3. the finding is appended to planning/carry-forward.md, which the next propose reads to fold it into the
//      next relevant feature or a hardening feature.
//
// A spec-defect whose wrong tests are the CURRENT story's own (or not attributable) keeps the reopen route.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { acsDir, featureTestListJson, pipelineJson } from "../config/consort-paths.js";
import { writeSupersededTests } from "./supersession.js";

export interface PriorStoryTests {
  /** The prior tests' files (scenario_file), as flagged for supersession. */
  tests: string[];
  /** Their master test-list item ids. */
  itemIds: string[];
  /** The accepted stories that own them. */
  stories: string[];
}

/** The carry-forward log the next propose reads (sprint-agnostic, planning-scoped). */
export function carryForwardMd(consortDir: string): string {
  return join(consortDir, "planning", "carry-forward.md");
}

function storyOfAc(consortDir: string, feature: string, ac: string, stories: string[]): string | undefined {
  return stories.find((s) => existsSync(join(acsDir(consortDir, feature, s), `${ac}.json`)));
}

/** The prior, already-accepted stories' tests the finding names (by scenario-file basename in `text`), or
 *  null when nothing attributable is named, or when ANY named test is the current story's or a not-yet-
 *  accepted story's (that is an in-flight defect: the reopen route owns it). */
export function priorAcceptedStoryTests(
  consortDir: string,
  feature: string,
  currentStory: string,
  text: string,
): PriorStoryTests | null {
  let items: Array<{ id?: string; ac_id?: string; scenario_file?: string }>;
  let pipeline: { stories?: Record<string, { status?: string }> };
  try {
    items = (JSON.parse(readFileSync(featureTestListJson(consortDir, feature), "utf8")) as { items?: typeof items }).items ?? [];
    pipeline = JSON.parse(readFileSync(pipelineJson(consortDir, feature), "utf8"));
  } catch {
    return null;
  }
  const stories = Object.keys(pipeline.stories ?? {});
  const named = items.filter((it) => {
    const f = it.scenario_file ?? "";
    const base = f.split("/").pop() ?? "";
    return base.length > 0 && text.includes(base);
  });
  if (named.length === 0) return null;
  const owners = new Set<string>();
  for (const it of named) {
    const owner = it.ac_id ? storyOfAc(consortDir, feature, it.ac_id, stories) : undefined;
    if (!owner || owner === currentStory || pipeline.stories?.[owner]?.status !== "done") return null;
    owners.add(owner);
  }
  return {
    tests: [...new Set(named.map((it) => it.scenario_file as string))],
    itemIds: named.map((it) => it.id ?? "?"),
    stories: [...owners],
  };
}

/** Deprecate the prior tests in favour of the current story and carry the finding forward. */
export function deprecatePriorStoryTests(
  consortDir: string,
  feature: string,
  story: string,
  ac: string,
  prior: PriorStoryTests,
  finding: string,
  now: () => Date = () => new Date(),
): void {
  const at = now().toISOString();
  writeSupersededTests(consortDir, feature, story, ac, {
    tests: prior.tests,
    reason:
      `DEPRECATED by ${story}: these tests belong to accepted ${prior.stories.join(", ")} and are wrong (${finding}). ` +
      `Retire each (delete it, or rewrite it to own its state); do NOT change product code or the accepted story's ` +
      `other tests. The finding is carried forward to the next relevant feature or a hardening feature.`,
  });
  // Ledger: note the deprecation on each prior item (status is left as accepted work recorded it).
  const tlPath = featureTestListJson(consortDir, feature);
  try {
    const tl = JSON.parse(readFileSync(tlPath, "utf8")) as { items?: Array<{ id?: string; notes?: string }> };
    for (const it of tl.items ?? []) {
      if (it.id && prior.itemIds.includes(it.id)) {
        const note = `DEPRECATED ${at} by ${story}: ${finding}`;
        it.notes = it.notes ? `${it.notes} | ${note}` : note;
      }
    }
    writeFileSync(tlPath, JSON.stringify(tl, null, 2) + "\n");
  } catch {
    /* a missing/malformed master is reported by its own conformance check */
  }
  const cf = carryForwardMd(consortDir);
  mkdirSync(dirname(cf), { recursive: true });
  if (!existsSync(cf)) {
    writeFileSync(
      cf,
      "# Carry-forward findings\n\nDownstream findings against ACCEPTED work. Each is folded into the next relevant feature, or a hardening feature.\n",
    );
  }
  appendFileSync(
    cf,
    `\n## ${feature}: ${prior.itemIds.join(", ")} (from ${prior.stories.join(", ")}), found in ${story} on ${at.slice(0, 10)}\n\n` +
      `- Deprecated tests: ${prior.tests.join(", ")}\n- Finding: ${finding}\n`,
  );
}
