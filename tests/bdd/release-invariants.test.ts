// Release invariants, enforced so a release cannot ship inconsistent.
//
// 1. Every version point matches package.json (scripts/sync-version.mjs keeps them in
//    lockstep via the npm `version` lifecycle; this fails the build if one drifts).
// 2. CHANGELOG.md carries an entry for the current version, so release notes are a
//    required step, not an afterthought.
//
// (plugin.test.ts and start-kit-pin.test.ts also guard subsets of #1; this is the
// single consolidated release guard that additionally covers the Copilot manifest,
// the notices header, and the CHANGELOG.)

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
const esc = version.replace(/\./g, "\\.");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const jsonVersion = (rel: string) => JSON.parse(read(rel)).version as string;

describe("release invariants: every version point matches package.json", () => {
  it(".claude-plugin/plugin.json", () => {
    expect(jsonVersion(".claude-plugin/plugin.json")).toBe(version);
  });
  it(".cursor-plugin/plugin.json", () => {
    expect(jsonVersion(".cursor-plugin/plugin.json")).toBe(version);
  });
  it("Copilot consort-copilot/plugin.json", () => {
    expect(jsonVersion("integrations/copilot/consort-copilot/plugin.json")).toBe(version);
  });
  it("commands/start.md KIT_REF stamp", () => {
    const m = read("commands/start.md").match(/\{KIT_REF:-v(\d+\.\d+\.\d+)\}/);
    expect(m?.[1]).toBe(version);
  });
  it("THIRD-PARTY-NOTICES.md header", () => {
    const m = read("THIRD-PARTY-NOTICES.md").match(/@databricks-solutions\/consort v(\d+\.\d+\.\d+)/);
    expect(m?.[1]).toBe(version);
  });
});

describe("release invariants: CHANGELOG has release notes for this version", () => {
  it(`CHANGELOG.md has a "## [${version}]" entry`, () => {
    expect(read("CHANGELOG.md")).toMatch(new RegExp(`^## \\[${esc}\\]`, "m"));
  });
});
