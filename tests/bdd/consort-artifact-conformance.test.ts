// Layer 2 (conformance): "did this artifact adhere to the format
// expected?" Layer 1 (existence) is the human-proxy no-fabrication fix;
// Layer 3 (signoff) is approveGate. This is the missing middle: a gate must
// not approve an artifact that exists but does not conform to its declared
// format. JSON artifacts validate against their schema; narrative MD
// artifacts must carry an H1 title plus their declared required sections.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  checkArtifactConformance,
  hasDeclaredFormat,
  ARTIFACT_FORMATS,
  scanFeatureConformance,
  checkLayeringDeclared,
  checkFitnessCoverage,
  checkFitnessClauseCoverage,
  checkFitnessSingularCoverage,
  checkNfrClauseScope,
  checkPlatformNfrDefended,
  checkE2ECoverage,
  checkJsdomBrowserAssertion,
  checkMockPrescription,
  checkPersistenceCoverage,
  checkMigrationReversibleShape,
  checkTransactionalShape,
  checkStoryPersistenceCoverage,
  describesAtomicityRollback,
  describesMigrationRoundTrip,
  checkSchemaChangeOrphan,
  checkMigrationTestSchemaChangeTag,
  checkSchemaChangeCoverage,
  checkApiContractConsistency,
  checkRequestFieldReconciliation,
  checkInvariantCoverageDistinct,
  invariantRealizingStory,
  checkSchemaChangeStoryRealizes,
  checkStoryIndependence,
  checkAcIndependence,
  checkServiceBackedDeclaration,
} from "../../consort/orchestrator/validators/conformance/artifact-conformance";
import { renderTestListMarkdown } from "../../consort/test-list/test-list";
import { normalizeStoryJson } from "../../consort/intake/spec-sync";

describe("checkServiceBackedDeclaration: evidence-bound service_backed (no silent under-declaration)", () => {
  const arch = (over: Record<string, unknown> = {}) => JSON.stringify({ feature_id: "F1", nfrs: [], ...over });

  it("ok when service_backed:true shows persistence evidence AND declares invariants (a real DB feature)", () => {
    expect(
      checkServiceBackedDeclaration(
        arch({ service_backed: true, persistence_invariants: [{ id: "PI1-x", type: "unique", brief: "x" }] }),
        { acLayers: ["Infra"], nfrsText: ["schema migration"] },
      ),
    ).toEqual({ ok: true });
  });

  // A service does not always mean a database: service_backed:true with NO
  // persistence evidence and NO invariants is a legitimate non-persisting
  // service (compute/proxy/aggregator). Layering enforcement still applies; the
  // DB gates (checkDbDesign / checkPersistenceCoverage) exempt it.
  it("ok for a non-persisting service: service_backed:true, no persistence evidence, no invariants", () => {
    expect(
      checkServiceBackedDeclaration(arch({ service_backed: true }), { acLayers: ["API"], nfrsText: ["respond fast"] }),
    ).toEqual({ ok: true });
  });

  // The safety net moves here: service_backed:true that SHOWS persistence
  // evidence (an Infra AC or a storage/migration NFR) MUST declare invariants,
  // so a feature that really persists cannot escape DB testing by leaving
  // persistence_invariants empty.
  it("FLAGS service_backed:true that shows persistence evidence but declares NO invariants", () => {
    const r = checkServiceBackedDeclaration(arch({ service_backed: true }), { acLayers: ["Infra"], nfrsText: ["schema migration"] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/persistence evidence.*persistence_invariants|declare .*persistence_invariants/i);
  });

  it("ok for a genuinely trivial feature: not service_backed + NO persistence evidence", () => {
    expect(checkServiceBackedDeclaration(arch({ service_backed: false }), { acLayers: ["API"], nfrsText: ["respond fast"] })).toEqual({ ok: true });
  });

  it("FLAGS not-service_backed while an AC is tagged layer:Infra (a data-store contract)", () => {
    const r = checkServiceBackedDeclaration(arch({ service_backed: false }), { acLayers: ["API", "Infra"], nfrsText: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/not service_backed but shows persistence evidence.*Infra/i);
  });

  it("FLAGS not-service_backed while an NFR references persistence (migration/schema/stored/table)", () => {
    const r = checkServiceBackedDeclaration(arch({ service_backed: false }), {
      acLayers: ["API", "E2E"],
      nfrsText: ["Existing bugs and their data survive every schema migration", "a status is never stored when invalid", "New tables are additive"],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/NFR references persistence/i);
  });

  it("treats ABSENT service_backed as not-true (omission is not an escape hatch)", () => {
    const r = checkServiceBackedDeclaration(arch(), { acLayers: ["Infra"], nfrsText: [] });
    expect(r.ok).toBe(false);
  });

  it("returns a violation for invalid JSON", () => {
    expect(checkServiceBackedDeclaration("not json", {}).ok).toBe(false);
  });
});

describe("checkAcIndependence: a later AC must not be a subset of an earlier one (within a story)", () => {
  const ac = (id: string, indep?: unknown): { name: string; content: string } => ({
    name: id,
    content: JSON.stringify({ id, layer: "API", given: "g", when: "w", then: "t", status: "draft", ...(indep !== undefined ? { independence: indep } : {}) }),
  });

  it("no-op for a single-AC story", () => {
    expect(checkAcIndependence([ac("AC1-create-form")]).ok).toBe(true);
  });

  it("exempts the first AC; passes when later ACs record independence", () => {
    const r = checkAcIndependence([
      ac("AC1-create-form"),
      ac("AC2-submitted-bug-is-recorded", { distinct_from_prior: true, rationale: "persists a row; AC1 only renders the form" }),
    ]);
    expect(r.ok).toBe(true);
  });

  it("BLOCKS a later AC missing the determination", () => {
    const r = checkAcIndependence([ac("AC1-create-form"), ac("AC2-recorded")]);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.violations.join(" ")).toMatch(/AC2-recorded.*missing independence/i);
  });

  it("BLOCKS the AC3-subset-of-AC2 case (distinct_from_prior:false)", () => {
    const r = checkAcIndependence([
      ac("AC1-create-form"),
      ac("AC2-submitted-bug-is-recorded", { distinct_from_prior: true, rationale: "persists the bug" }),
      ac("AC3-confirmation-shown", { distinct_from_prior: false, rationale: "AC2's redirect already renders the confirmation" }),
    ]);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.violations.join(" ")).toMatch(/AC3-confirmation-shown.*distinct_from_prior is not true/i);
  });

  it("lowest AC-number is 'first' regardless of array order", () => {
    const r = checkAcIndependence([
      ac("AC2-recorded", { distinct_from_prior: true, rationale: "persists" }),
      ac("AC1-create-form"),
    ]);
    expect(r.ok).toBe(true);
  });
});

describe("checkStoryIndependence: a later story must not be a subset of an earlier one", () => {
  const story = (id: string, indep?: unknown): { name: string; content: string } => ({
    name: id,
    content: JSON.stringify({ id, asA: "u", iWantTo: "x", soThat: "y", ...(indep !== undefined ? { independence: indep } : {}) }),
  });

  it("no-op for a single-story feature (nothing to be independent OF)", () => {
    expect(checkStoryIndependence([story("S1-submit")]).ok).toBe(true);
  });

  it("exempts the first story; requires the determination on later stories", () => {
    const r = checkStoryIndependence([
      story("S1-submit"), // first: no independence needed
      story("S2-retrieve", { distinct_from_prior: true, rationale: "lists bugs by status, a view S1 never builds" }),
    ]);
    expect(r.ok).toBe(true);
  });

  it("BLOCKS a later story missing the independence determination", () => {
    const r = checkStoryIndependence([story("S1-submit"), story("S2-retrieve")]);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.violations.join(" ")).toMatch(/S2-retrieve.*missing independence/i);
  });

  it("BLOCKS a later story that declares distinct_from_prior:false (subset of an earlier one)", () => {
    const r = checkStoryIndependence([
      story("S1-submit"),
      story("S2-view", { distinct_from_prior: false, rationale: "renders the detail page" }),
    ]);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.violations.join(" ")).toMatch(/distinct_from_prior is not true/i);
  });

  it("BLOCKS a later story with an empty rationale", () => {
    const r = checkStoryIndependence([
      story("S1-submit"),
      story("S2-x", { distinct_from_prior: true, rationale: "  " }),
    ]);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.violations.join(" ")).toMatch(/rationale is empty/i);
  });

  it("uses the lowest S-number as 'first' regardless of array order", () => {
    const r = checkStoryIndependence([
      story("S2-retrieve", { distinct_from_prior: true, rationale: "distinct view" }),
      story("S1-submit"), // first by number, exempt even though listed second
    ]);
    expect(r.ok).toBe(true);
  });

  // Story-SCOPED variant: at story S's own per-story spec gate, validate ONLY S
  // (its independence vs its priors), NOT the whole set. A later, not-yet-designed
  // sibling stub without independence must NOT fault an earlier story's gate.
  describe("targetStory scoping (per-story spec gate)", () => {
    const all = [
      story("S1-submit"),
      story("S2-retrieve"), // stub, no independence yet
      story("S3-search"), // stub, no independence yet
    ];

    it("passes at S1's gate even though S2/S3 stubs lack independence (S1 is first, exempt)", () => {
      expect(checkStoryIndependence(all, "S1-submit")).toEqual({ ok: true });
    });

    it("FAILS at S2's gate because S2 itself lacks independence", () => {
      const r = checkStoryIndependence(all, "S2-retrieve");
      expect(r.ok).toBe(false);
      expect(r.ok ? "" : r.violations.join(" ")).toMatch(/S2-retrieve.*missing independence/i);
    });

    it("does NOT report S3 at S2's gate (only the target story is judged)", () => {
      const r = checkStoryIndependence(all, "S2-retrieve");
      expect(r.ok ? "" : r.violations.join(" ")).not.toMatch(/S3-search/);
    });

    it("passes at S2's gate once S2 records a valid independence determination", () => {
      const withIndep = [
        story("S1-submit"),
        story("S2-retrieve", { distinct_from_prior: true, rationale: "lists by status, a view S1 never builds" }),
        story("S3-search"),
      ];
      expect(checkStoryIndependence(withIndep, "S2-retrieve")).toEqual({ ok: true });
    });

    it("is a no-op when the target story is not present in the set", () => {
      expect(checkStoryIndependence(all, "S9-nonexistent")).toEqual({ ok: true });
    });
  });
});

describe("checkArtifactConformance: JSON artifacts (schema-validated)", () => {
  it("passes a fully-formed feature-spec.json", () => {
    const feature = JSON.stringify({
      id: "F1-initial-domain",
      name: "Initial Domain",
      status: "draft",
      tdd_mode: "N=1",
    });
    const r = checkArtifactConformance("feature-spec.json", feature);
    expect(r.ok).toBe(true);
  });

  it("fails feature-spec.json missing required fields, naming the violations", () => {
    // `{}` was the placeholder content older tests used; it is NOT conformant.
    const r = checkArtifactConformance("feature-spec.json", "{}");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/id|name|status|tdd_mode/);
  });

  it("fails feature-spec.json that is not valid JSON", () => {
    const r = checkArtifactConformance("feature-spec.json", "{ not json");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/json/i);
  });

  it("validates test-list.json against its schema", () => {
    const good = JSON.stringify({
      feature_id: "F1-initial-domain",
      items: [{ id: "T1", description: "files a bug", ac_id: "AC1", status: "pending" }],
    });
    expect(checkArtifactConformance("test-list.json", good).ok).toBe(true);
    // empty items array violates minItems:1
    const bad = JSON.stringify({ feature_id: "F1-initial-domain", items: [] });
    expect(checkArtifactConformance("test-list.json", bad).ok).toBe(false);
  });

  it("validates ac.json: a layer-less AC conforms (layer is the architect's field, not required at spec time)", () => {
    // The spec-author writes ACs WITHOUT `layer` (spec-author.md forbids it,
    // "Architect's, next phase"); the schema must not require what the author
    // is told not to write. A bad enum value, when present, still fails.
    const specAuthored = JSON.stringify({
      id: "AC1-record-stock",
      given: "an operator on the record-stock form",
      when: "they submit a valid SKU and quantity",
      then: "the stock record is persisted",
      status: "draft",
    });
    expect(checkArtifactConformance("ac.json", specAuthored).ok).toBe(true);
    // Missing a truly-required field (then) still fails.
    const missingThen = JSON.stringify({ id: "AC1-x", given: "g", when: "w", status: "draft" });
    expect(checkArtifactConformance("ac.json", missingThen).ok).toBe(false);
    // A present-but-invalid layer enum still fails (architect must use API|E2E|Infra).
    const badLayer = JSON.stringify({ id: "AC1-x", layer: "UI", given: "g", when: "w", then: "t", status: "draft" });
    expect(checkArtifactConformance("ac.json", badLayer).ok).toBe(false);
  });

  it("validates architecture.json (NFRs live here; service_backed is required)", () => {
    const arch = JSON.stringify({
      feature_id: "F1-initial-domain",
      service_backed: false,
      nfrs: [{ category: "security", requirement: "all writes authn'd", hil_status: "accepted" }],
    });
    expect(checkArtifactConformance("architecture.json", arch).ok).toBe(true);
    // empty nfrs array is valid (a feature may have none)
    expect(checkArtifactConformance("architecture.json", JSON.stringify({ feature_id: "F1", service_backed: false, nfrs: [] })).ok).toBe(true);
    // missing nfrs fails
    expect(checkArtifactConformance("architecture.json", JSON.stringify({ feature_id: "F1", service_backed: false })).ok).toBe(false);
    // missing service_backed now fails (no silent omission of the layering-enforcement flag)
    expect(checkArtifactConformance("architecture.json", JSON.stringify({ feature_id: "F1", nfrs: [] })).ok).toBe(false);
  });

  it("accepts the RICH nfr shape the architect prompt teaches (id/brief/brief_ref/fitness_function, free category)", () => {
    // architect-reviewer.md mandates a fitness_function per architectural constraint
    // ("every constraint names the fitness function that defends it"), uses `brief`
    // + `brief_ref`, and real NFR categories (durability/correctness/testability/...).
    // The schema had drifted LEAN (category enum, `requirement`, no id/brief/fitness),
    // so the canonical stockflow reference did NOT conform to its own schema. The
    // schema is reconciled to the shape the prompt + reference + runtime rubric use.
    const rich = JSON.stringify({
      feature_id: "F1-stock-visibility",
      service_backed: true,
      layers: [{ role: "service", module: "app/services" }],
      nfrs: [{
        id: "NFR-F1-durability-migrations",
        category: "durability",
        applies_to: "F1-stock-visibility",
        brief: "Existing rows survive every additive migration; created_at immutable.",
        brief_ref: "R1",
        fitness_function: "Real-branch integration test: apply the revision over seeded rows, assert survival, down reverses cleanly.",
        hil_status: "accepted",
      }],
    });
    expect(checkArtifactConformance("architecture.json", rich).ok).toBe(true);
  });

  it("still accepts the LEAN nfr shape (category/requirement) for back-compat", () => {
    const lean = JSON.stringify({
      feature_id: "F1", service_backed: false,
      nfrs: [{ category: "security", requirement: "all writes authn'd", hil_status: "accepted" }],
    });
    expect(checkArtifactConformance("architecture.json", lean).ok).toBe(true);
  });

  it("rejects an nfr carrying NEITHER brief NOR requirement (must state the requirement somehow)", () => {
    const empty = JSON.stringify({
      feature_id: "F1", service_backed: false,
      nfrs: [{ category: "security", hil_status: "accepted" }],
    });
    expect(checkArtifactConformance("architecture.json", empty).ok).toBe(false);
  });

  // (The "canonical stockflow reference architecture.json conforms to its own schema" guard
  //  moved to consort-examples with the corpus it validates.)

  it("accepts architecture.json with service_backed + layers; rejects a bad layer role", () => {
    const layered = JSON.stringify({
      feature_id: "F1-initial-domain",
      nfrs: [],
      service_backed: true,
      layers: [
        { role: "boundary", module: "app/routes", may_import: ["service"] },
        { role: "service", module: "app/services", may_import: ["repository"] },
        { role: "repository", module: "app/repositories", may_import: ["models"] },
        { role: "models", module: "app/models/" },
      ],
    });
    expect(checkArtifactConformance("architecture.json", layered).ok).toBe(true);
    const badRole = JSON.stringify({
      feature_id: "F1-initial-domain",
      nfrs: [],
      service_backed: true,
      layers: [{ role: "controller", module: "app/routes" }],
    });
    expect(checkArtifactConformance("architecture.json", badRole).ok).toBe(false);
  });

  it("accepts a test-list item with kind behavior|fitness|client (+ invariant_id); rejects a bad kind", () => {
    const withKind = JSON.stringify({
      feature_id: "F1-initial-domain",
      items: [
        { id: "T1", description: "files a bug", ac_id: "AC1", status: "pending", kind: "behavior" },
        { id: "T2", description: "layering contract", ac_id: "AC1", status: "pending", kind: "fitness" },
        { id: "T3", description: "unique constraint realized against the branch DB", ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI1-sku-unique" },
        { id: "T4", description: "the empty form renders its fields (client component)", ac_id: "AC1", status: "pending", kind: "client", scenario_file: "client/tests/pages/CreateForm.test.tsx" },
      ],
    });
    expect(checkArtifactConformance("test-list.json", withKind).ok).toBe(true);
    const badKind = JSON.stringify({
      feature_id: "F1-initial-domain",
      items: [{ id: "T1", description: "x", ac_id: "AC1", status: "pending", kind: "bogus" }],
    });
    expect(checkArtifactConformance("test-list.json", badKind).ok).toBe(false);
  });

  it("rejects nfrs on the spec-gated feature-spec.json (moved to architecture.json)", () => {
    const withNfrs = JSON.stringify({
      id: "F1-initial-domain",
      name: "Initial Domain",
      status: "draft",
      tdd_mode: "N=1",
      nfrs: [{ category: "security", requirement: "x" }],
    });
    // additionalProperties:false now rejects nfrs on feature-spec.json, enforcing the boundary.
    expect(checkArtifactConformance("feature-spec.json", withNfrs).ok).toBe(false);
  });

  it("validates plan.json against the new plan schema", () => {
    const plan = JSON.stringify({
      feature_id: "F1-initial-domain",
      story_id: "S1-submit",
      N: 1,
      mode: "N=1",
      strategies: [{ name: "single", rationale: "iterate" }],
      budget: { concurrent_branches: 1, wall_clock_minutes: 180, agent_pairs: 1 },
      rationale: "one gap",
    });
    expect(checkArtifactConformance("plan.json", plan).ok).toBe(true);
    expect(checkArtifactConformance("plan.json", "{}").ok).toBe(false);
  });
});

describe("checkArtifactConformance: architecture.md (Architect Reviewer contract)", () => {
  // architect-reviewer.md section 6 names three sections; the user extends the
  // required set with the two the HITL adjudicates at Gate 2 (Decisions +
  // Sign-off). All five are hard-blocked.
  const FULL_ARCH = [
    "# F1 - Initial Domain: Architecture",
    "## Architectural Concerns Mapping",
    "| concern | owner |",
    "## Pattern proposals",
    "Repository per aggregate.",
    "## Risks",
    "Status enum may need to move.",
    "## Gate 1 Decisions required",
    "Q1 status transitions.",
    "## Sign-off",
    "architect@example.com",
    "",
  ].join("\n");

  it("passes architecture.md carrying all five required sections", () => {
    expect(checkArtifactConformance("architecture.md", FULL_ARCH).ok).toBe(true);
  });

  it("hard-blocks architecture.md missing the Risks section", () => {
    const md = FULL_ARCH.replace("## Risks\nStatus enum may need to move.\n", "");
    const r = checkArtifactConformance("architecture.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/risk/i);
  });

  it("hard-blocks architecture.md missing Sign-off", () => {
    const md = FULL_ARCH.replace("## Sign-off\narchitect@example.com\n", "");
    const r = checkArtifactConformance("architecture.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/sign-off/i);
  });

  it("hard-blocks architecture.md that has no H1 title", () => {
    const md = FULL_ARCH.replace("# F1 - Initial Domain: Architecture\n", "");
    const r = checkArtifactConformance("architecture.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/h1|title/i);
  });
});

describe("checkArtifactConformance: feature-spec.md (Discovery draft-spec contract)", () => {
  // The PO/Discovery draft-spec narrative. Required: Summary, Stories,
  // Out of scope, Open questions (the boundary questions that seed Gate 1).
  const FULL_FEATURE = [
    "# v1: Initial Domain",
    "## Summary",
    "A bug tracker.",
    "## Stories",
    "S1 file a bug.",
    "## Out of scope",
    "Auth.",
    "## Open questions",
    "Q1 status graph?",
    "",
  ].join("\n");

  it("passes feature-spec.md carrying all four required sections", () => {
    expect(checkArtifactConformance("feature-spec.md", FULL_FEATURE).ok).toBe(true);
  });

  it("hard-blocks feature-spec.md missing Open questions", () => {
    const md = FULL_FEATURE.replace("## Open questions\nQ1 status graph?\n", "");
    const r = checkArtifactConformance("feature-spec.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/open|question/i);
  });

  it("hard-blocks feature-spec.md with no H1 title", () => {
    const r = checkArtifactConformance("feature-spec.md", "just prose, no heading\n");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/h1|title/i);
  });
});

describe("checkArtifactConformance: product-overview.md (Product Owner project-level overview)", () => {
  // The Product Owner's project-level overview (replaces the old spec.md).
  // Loose contract: H1 + non-empty body, no named sections.
  it("passes product-overview.md with an H1 and a body", () => {
    expect(checkArtifactConformance("product-overview.md", "# Overview\n\nThe system overall.\n").ok).toBe(true);
  });

  it("hard-blocks an empty-bodied product-overview.md (title only)", () => {
    const r = checkArtifactConformance("product-overview.md", "# Title\n");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/body|empty/i);
  });
});

describe("checkArtifactConformance: feature-request.md (Feature Requester original ask)", () => {
  // The Feature Requester's original ask; the Spec Author's INPUT (never
  // overwritten). Loose contract: H1 + non-empty body, no named sections.
  it("passes feature-request.md with an H1 and a body", () => {
    expect(checkArtifactConformance("feature-request.md", "# Track bugs\n\nUsers need to file bugs.\n").ok).toBe(true);
  });

  it("hard-blocks an empty-bodied feature-request.md (title only)", () => {
    const r = checkArtifactConformance("feature-request.md", "# Title\n");
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/body|empty/i);
  });
});

describe("checkArtifactConformance: test-list.md (Beck list, rendered from JSON)", () => {
  // Generated from test-list.json: H1 + "Ordered for:" rationale + every
  // test item traces to an AC + a Deferred section. An orphan item (no AC)
  // hard-blocks.
  const GOOD_LIST = [
    "# Test list: F1 Initial Domain",
    "Ordered for: design-momentum",
    "",
    "- [ ] T1: rejects an empty title  (AC1.4)",
    "- [x] T2: files a bug and returns its id  (AC1.1)",
    "",
    "## Deferred / skipped",
    "- (none)",
    "",
  ].join("\n");

  it("passes a rendered, AC-traceable list", () => {
    expect(checkArtifactConformance("test-list.md", GOOD_LIST).ok).toBe(true);
  });

  it("hard-blocks a test item with no AC reference (orphan)", () => {
    const md = GOOD_LIST.replace("- [ ] T1: rejects an empty title  (AC1.4)", "- [ ] T1: rejects an empty title");
    const r = checkArtifactConformance("test-list.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/ac|orphan/i);
  });

  it("hard-blocks a list missing the Ordered for rationale", () => {
    const md = GOOD_LIST.replace("Ordered for: design-momentum\n", "");
    const r = checkArtifactConformance("test-list.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/ordered for/i);
  });

  it("hard-blocks a list missing the Deferred section", () => {
    const md = GOOD_LIST.replace("## Deferred / skipped\n- (none)\n", "");
    const r = checkArtifactConformance("test-list.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/deferred/i);
  });
});

describe("checkArtifactConformance: UX Designer artifacts (UI projects)", () => {
  const GOOD_GUIDE_JSON = JSON.stringify({
    typography: { font_family: "DM Sans", scale: { "text-base": "15px" } },
    colors: { brand: { "brand-red": "#FF3621" } },
    spacing: { "space-4": "16px" },
  });
  const GOOD_GUIDE_MD = [
    "# Style Guide",
    "## Design Philosophy",
    "Clarity over decoration.",
    "## UI Framework and Templating",
    "Jinja, testable, stable selectors.",
    "## Typography",
    "DM Sans.",
    "## Color Palette",
    "Navy + warm neutrals.",
    "## Spacing",
    "8px grid.",
    "## Components",
    "Buttons, cards.",
    "## User Feedback Principles",
    "No silent failures.",
    "",
  ].join("\n");
  const GOOD_IA = [
    "# Information Architecture",
    "## Screens",
    "MyAssets, AssetForm.",
    "## Navigation",
    "Navbar links.",
    "## User flows",
    "Submit an asset.",
    "",
  ].join("\n");

  it("requires a References section in the HIL design-brief.md", () => {
    const good = "# Design Brief\n\n## References\n- Partner Demo Catalog: brand + color\n- partners.databricks.com: layout + tone\n";
    expect(checkArtifactConformance("design-brief.md", good).ok).toBe(true);
    const bad = "# Design Brief\n\nMake it look nice.\n";
    const r = checkArtifactConformance("design-brief.md", bad);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/reference/i);
  });

  it("validates a well-formed design-guide.json", () => {
    expect(checkArtifactConformance("design-guide.json", GOOD_GUIDE_JSON).ok).toBe(true);
    expect(checkArtifactConformance("design-guide.json", "{}").ok).toBe(false);
  });

  it("accepts the optional motion token group + app_name, still rejects an unknown top-level key", () => {
    const base = JSON.parse(GOOD_GUIDE_JSON) as Record<string, unknown>;
    const withExtras = { ...base, motion: { "transition-base": "0.2s" }, app_name: "StockFlow" };
    expect(checkArtifactConformance("design-guide.json", JSON.stringify(withExtras)).ok).toBe(true);
    // additionalProperties:false still holds — an unknown top-level key fails.
    const withUnknown = { ...base, not_a_real_group: { x: "y" } };
    expect(checkArtifactConformance("design-guide.json", JSON.stringify(withUnknown)).ok).toBe(false);
  });

  it("passes a section-complete design-guide.md", () => {
    expect(checkArtifactConformance("design-guide.md", GOOD_GUIDE_MD).ok).toBe(true);
  });

  it("hard-blocks design-guide.md missing the Components section", () => {
    const md = GOOD_GUIDE_MD.replace("## Components\nButtons, cards.\n", "");
    const r = checkArtifactConformance("design-guide.md", md);
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.join(" ")).toMatch(/components/i);
  });

  it("passes a section-complete ia.md and blocks one missing Navigation", () => {
    expect(checkArtifactConformance("ia.md", GOOD_IA).ok).toBe(true);
    const md = GOOD_IA.replace("## Navigation\nNavbar links.\n", "");
    expect(checkArtifactConformance("ia.md", md).ok).toBe(false);
  });

  it("the shipped default design guide conforms to the design-guide.md contract", () => {
    const p = join(__dirname, "../../skills/consort/references/default-design-guide.md");
    expect(checkArtifactConformance("design-guide.md", readFileSync(p, "utf8")).ok).toBe(true);
  });
});

describe("checkArtifactConformance: artifacts with no declared format", () => {
  it("passes a promote_ref (string, no format)", () => {
    expect(hasDeclaredFormat("promote_ref")).toBe(false);
    expect(checkArtifactConformance("promote_ref", "exp-1:br-bug-pg").ok).toBe(true);
  });

  it("passes an unknown artifact name unchanged", () => {
    expect(checkArtifactConformance("notes.txt", "anything").ok).toBe(true);
  });

  it("renderTestListMarkdown produces a list that is conformant by construction", () => {
    const md = renderTestListMarkdown({
      feature_id: "F1-initial-domain",
      ordered_for: "design-momentum",
      items: [
        { id: "T1", description: "rejects empty title", ac_id: "AC1", status: "pending" },
        { id: "T2", description: "files a bug", ac_id: "AC2", status: "green" },
        { id: "T3", description: "deferred edge case", ac_id: "AC3", status: "skipped", notes: "later" },
      ],
    });
    expect(checkArtifactConformance("test-list.md", md).ok).toBe(true);
  });

  it("exports a format registry covering the gated artifacts", () => {
    expect(Object.keys(ARTIFACT_FORMATS)).toEqual(
      expect.arrayContaining([
        "feature-spec.json",
        "plan.json",
        "test-list.json",
        "test-list.md",
        "feature-request.md",
        "product-overview.md",
        "architecture.md",
        "feature-spec.md",
        "design-brief.md",
        "design-guide.json",
        "design-guide.md",
        "ia.md",
      ]),
    );
  });
});

describe("scanFeatureConformance: checks every artifact that exists on disk", () => {
  let tdd: string;
  let fdir: string;

  const FEATURE_JSON = JSON.stringify({
    id: "F1-initial-domain",
    name: "Initial Domain",
    status: "draft",
    tdd_mode: "N=1",
  });
  const FEATURE_MD = [
    "# v1: Initial Domain",
    "## Summary",
    "A bug tracker.",
    "## Stories",
    "S1 file a bug.",
    "## Out of scope",
    "Auth.",
    "## Open questions",
    "Q1?",
    "",
  ].join("\n");

  beforeEach(() => {
    tdd = mkdtempSync(join(tmpdir(), "tdd-scan-"));
    fdir = join(tdd, "features", "F1-initial-domain");
    mkdirSync(fdir, { recursive: true });
  });
  afterEach(() => rmSync(tdd, { recursive: true, force: true }));

  it("reports ok when the present artifacts all conform; ignores absent ones", () => {
    writeFileSync(join(fdir, "feature-spec.json"), FEATURE_JSON);
    writeFileSync(join(fdir, "feature-spec.md"), FEATURE_MD);
    const report = scanFeatureConformance(tdd, "F1-initial-domain");
    expect(report.ok).toBe(true);
    expect(report.entries.map((e) => e.artifact).sort()).toEqual(
      ["features/F1-initial-domain/feature-spec.json", "features/F1-initial-domain/feature-spec.md"].sort(),
    );
  });

  it("flags a non-conformant artifact and reports not-ok", () => {
    writeFileSync(join(fdir, "feature-spec.json"), "{}"); // schema-invalid
    writeFileSync(join(fdir, "feature-spec.md"), FEATURE_MD);
    const report = scanFeatureConformance(tdd, "F1-initial-domain");
    expect(report.ok).toBe(false);
    const bad = report.entries.find((e) => e.artifact.endsWith("feature-spec.json"));
    expect(bad?.ok).toBe(false);
    expect(bad?.violations.join(" ")).toMatch(/id|name|status|tdd_mode/);
  });

  // HEAL-THEN-CHECK (the gate-conformance CLI runs normalizeStoryJson before scanning): a
  // {id}-only story.json stub whose narrative lives in story.md must PASS after the heal,
  // WITHOUT hand-editing – but a stub whose story.md ALSO lacks the narrative must still FAIL.
  const storyStub = (fid: string, sid: string, md: string): void => {
    const sdir = join(fdir, "stories", sid);
    mkdirSync(sdir, { recursive: true });
    writeFileSync(join(sdir, "story.json"), JSON.stringify({ id: sid })); // minimal stub, no narrative
    writeFileSync(join(sdir, "story.md"), md);
  };
  const badStoryJson = (): boolean =>
    !scanFeatureConformance(tdd, "F1-initial-domain").entries.find((e) => e.artifact.endsWith("story.json"))!.ok;

  it("story.json stub whose story.md carries the narrative: FAILS the raw scan, PASSES after normalizeStoryJson heal", () => {
    writeFileSync(join(fdir, "feature-spec.json"), FEATURE_JSON);
    writeFileSync(join(fdir, "feature-spec.md"), FEATURE_MD);
    storyStub("F1-initial-domain", "S1-file-a-bug", "# S1: File a bug\nAs a user\nI want to file a bug\nSo that it gets tracked\n");
    // Raw scan (no heal): the {id}-only story.json is missing asA/iWantTo/soThat.
    expect(badStoryJson()).toBe(true);
    // Heal from story.md, then scan again: now conformant – no hand-editing.
    const changed = normalizeStoryJson(tdd, "F1-initial-domain");
    expect(changed).toContain("S1-file-a-bug");
    expect(scanFeatureConformance(tdd, "F1-initial-domain").ok).toBe(true);
  });

  it("story.json stub whose story.md ALSO lacks a parseable narrative: STILL fails after the heal (real gap surfaces)", () => {
    writeFileSync(join(fdir, "feature-spec.json"), FEATURE_JSON);
    writeFileSync(join(fdir, "feature-spec.md"), FEATURE_MD);
    storyStub("F1-initial-domain", "S1-file-a-bug", "# S1: File a bug\n\nJust a title, no As-a/I-want/So-that lines.\n");
    normalizeStoryJson(tdd, "F1-initial-domain"); // nothing to backfill – story.md has no narrative
    expect(badStoryJson()).toBe(true);
  });

  // REGRESSION (F2 PI1-adjust-updates-in-place deploy halt): the full scan must thread db-design into
  // checkPersistenceCoverage so an INHERITED schema-constraint invariant (declared on a table this feature
  // does NOT migrate – no schema_change for it) is EXEMPT, exactly as the gate-guard's persistenceCoverageReason
  // already does. Before the fix the scan called checkPersistenceCoverage WITHOUT db-design → demand-all →
  // the inherited PI false-flagged → design passed (guard exempts) but deploy's full scan failed.
  const persistEntry = () =>
    scanFeatureConformance(tdd, "F1-initial-domain").entries.find((e) =>
      e.artifact.endsWith("(persistence-invariant coverage)"),
    )!;
  const writeServiceFeature = (arch: object, db: object, items: object[]): void => {
    writeFileSync(join(fdir, "feature-spec.json"), FEATURE_JSON);
    writeFileSync(join(fdir, "feature-spec.md"), FEATURE_MD);
    writeFileSync(join(fdir, "architecture.json"), JSON.stringify(arch));
    writeFileSync(join(fdir, "db-design.json"), JSON.stringify(db));
    writeFileSync(join(fdir, "test-list.json"), JSON.stringify({ feature_id: "F1-initial-domain", items }));
  };
  // This feature OWNS `audits` (it creates it) and INHERITS `stock_records` (no schema_change touches it).
  const ARCH = {
    feature_id: "F1-initial-domain",
    service_backed: true,
    layers: [
      { role: "boundary", module: "app/routes" },
      { role: "service", module: "app/services" },
      { role: "repository", module: "app/repositories" },
    ],
    persistence_invariants: [
      { id: "PI1-inherited", type: "unique", table: "stock_records" }, // inherited: F2's PI1 class
      { id: "PI2-own", type: "not_null", table: "audits" }, // this feature creates `audits`
    ],
  };
  const DB = { schema_changes: [{ story_id: "S1-audit", kind: "create_table", table: "audits" }] };

  it("EXEMPTS an inherited schema-constraint invariant when db-design is present (the deploy-gate fix)", () => {
    // Covers only the OWN invariant; the INHERITED PI1 has no covering item — yet must NOT be demanded.
    writeServiceFeature(ARCH, DB, [
      { id: "T1", description: "audits NOT NULL holds", ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI2-own" },
    ]);
    expect(persistEntry().ok).toBe(true);
  });

  it("STILL demands an OWN invariant this feature realizes (the exemption is scoped to inherited only)", () => {
    // Nothing covers PI2-own, whose table `audits` THIS feature migrates → it is realized here → demanded.
    writeServiceFeature(ARCH, DB, [
      { id: "T1", description: "unrelated behavior", ac_id: "AC1", status: "pending", kind: "fitness" },
    ]);
    const e = persistEntry();
    expect(e.ok).toBe(false);
    expect(e.violations.join(" ")).toContain("PI2-own");
    expect(e.violations.join(" ")).not.toContain("PI1-inherited");
  });
});

describe("checkLayeringDeclared (Gate 2: a service-backed feature must declare its layers)", () => {
  const arch = (o: object) => JSON.stringify({ feature_id: "F1-x", nfrs: [], ...o });
  it("passes a service-backed feature with boundary+service+repository", () => {
    const r = checkLayeringDeclared(
      arch({
        service_backed: true,
        layers: [
          { role: "boundary", module: "app/routes" },
          { role: "service", module: "app/services" },
          { role: "repository", module: "app/repositories" },
        ],
      }),
    );
    expect(r.ok).toBe(true);
  });
  it("FAILS a service-backed feature missing the repository layer", () => {
    const r = checkLayeringDeclared(
      arch({ service_backed: true, layers: [{ role: "boundary", module: "app/main.py" }] }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/repository|service/);
  });
  it("EXEMPTS a non-service-backed feature (YAGNI), even with no layers", () => {
    expect(checkLayeringDeclared(arch({ service_backed: false })).ok).toBe(true);
    expect(checkLayeringDeclared(arch({})).ok).toBe(true); // service_backed omitted
  });
});

describe("checkFitnessCoverage (Gate 3: a layered feature must have a fitness test)", () => {
  const arch = JSON.stringify({ feature_id: "F1-x", nfrs: [], service_backed: true, layers: [{ role: "service", module: "app/services" }] });
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F1-x", items });
  it("passes when the test-list has a kind:fitness item", () => {
    const r = checkFitnessCoverage(
      tl([
        { id: "T1", description: "x", ac_id: "AC1", status: "pending", kind: "behavior" },
        { id: "T2", description: "layering", ac_id: "AC1", status: "pending", kind: "fitness" },
      ]),
      arch,
    );
    expect(r.ok).toBe(true);
  });
  it("FAILS a service-backed feature whose test-list has only behavior items", () => {
    const r = checkFitnessCoverage(tl([{ id: "T1", description: "x", ac_id: "AC1", status: "pending" }]), arch);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/fitness/);
  });
  it("EXEMPTS a non-service-backed feature with no fitness item", () => {
    const trivial = JSON.stringify({ feature_id: "F1-x", nfrs: [] });
    expect(checkFitnessCoverage(tl([{ id: "T1", description: "x", ac_id: "AC1", status: "pending" }]), trivial).ok).toBe(true);
  });
});

describe("checkPersistenceCoverage (Gate 3: DB coverage tied to the schema's declared invariants)", () => {
  const arch = (invariants: object[]) =>
    JSON.stringify({ feature_id: "F1-x", nfrs: [], service_backed: true, layers: [{ role: "repository", module: "app/repositories" }], persistence_invariants: invariants });
  const inv = [
    { id: "PI1-sku-location-unique", type: "unique", table: "stock", brief: "duplicate (sku, location) is rejected" },
    { id: "PI2-qty-nonneg", type: "check", table: "stock", brief: "quantity < 0 is rejected" },
  ];
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F1-x", items });
  it("passes when every declared invariant is covered by an item's invariant_id", () => {
    const r = checkPersistenceCoverage(
      tl([
        { id: "T1", description: "GET /api/stock returns records", ac_id: "AC1", status: "pending", kind: "behavior" },
        { id: "T2", description: "duplicate insert rejected against the branch", ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI1-sku-location-unique" },
        { id: "T3", description: "negative quantity rejected against the branch", ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI2-qty-nonneg" },
      ]),
      arch(inv),
    );
    expect(r.ok).toBe(true);
  });
  it("FAILS when a declared invariant has no covering item", () => {
    const r = checkPersistenceCoverage(
      tl([{ id: "T2", description: "dup rejected", ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI1-sku-location-unique" }]),
      arch(inv),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/PI2-qty-nonneg/);
  });
  it("EXEMPTS a service-backed feature that declares NO persistence_invariants (a non-persisting service: compute/proxy, no database)", () => {
    // A service does not always mean a database. With no declared invariants
    // there is nothing to cover, so persistence coverage is vacuously ok. The
    // safety net against UNDER-declaring a feature that really persists lives in
    // checkServiceBackedDeclaration (Infra AC / storage NFR forces invariants).
    const r = checkPersistenceCoverage(tl([{ id: "T1", description: "x", ac_id: "AC1", status: "pending", kind: "behavior" }]), arch([]));
    expect(r).toEqual({ ok: true });
  });
  it("EXEMPTS a non-service-backed feature", () => {
    const trivial = JSON.stringify({ feature_id: "F1-x", nfrs: [] });
    expect(checkPersistenceCoverage(tl([{ id: "T1", description: "x", ac_id: "AC1", status: "pending" }]), trivial).ok).toBe(true);
  });
});

describe("checkMigrationReversibleShape (Gate 3: a migration_reversible invariant must be covered by a ROUND-TRIP, not forward-only)", () => {
  const arch = (invariants: object[]) =>
    JSON.stringify({ feature_id: "F2-x", nfrs: [], service_backed: true, layers: [{ role: "repository", module: "app/repositories" }], persistence_invariants: invariants });
  const revInv = [{ id: "PI8-audit-migration-reversible", type: "migration_reversible", table: "stock_adjustments", brief: "the audit migration is reversible" }];
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F2-x", items });
  const item = (description: string) => ({ id: "T39", description, ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI8-audit-migration-reversible" });

  it("FAILS when a migration_reversible invariant is covered only by a FORWARD-ONLY item (the F2/S3 PI8-audit class)", () => {
    const r = checkMigrationReversibleShape(
      tl([item("Upgrading to the S3 migration leaves every pre-existing stock_records row with unchanged count and values")]),
      arch(revInv),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/PI8-audit-migration-reversible.*FORWARD-ONLY/);
  });
  it("passes when the covering item describes a downgrade→upgrade round-trip", () => {
    expect(
      checkMigrationReversibleShape(tl([item("downgrade to the migration's own down_revision, then upgrade head, assert the table is recreated")]), arch(revInv)).ok,
    ).toBe(true);
  });
  it("passes on the 'down->up' arrow shorthand (regression: a genuine round-trip must not false-flag as forward-only)", () => {
    expect(checkMigrationReversibleShape(tl([item("additive migration down->up preserves existing rows")]), arch(revInv)).ok).toBe(true);
    expect(describesMigrationRoundTrip("additive migration down->up preserves existing rows")).toBe(true);
    expect(describesMigrationRoundTrip("downgrade … then upgrade head, rows intact")).toBe(true);
    expect(describesMigrationRoundTrip("Upgrading to the S3 migration leaves rows unchanged")).toBe(false);
  });
  it("is vacuous when no declared invariant is migration_reversible", () => {
    expect(checkMigrationReversibleShape(tl([item("anything")]), arch([{ id: "PI1-unique", type: "unique", table: "x", brief: "u" }]))).toEqual({ ok: true });
  });
  it("defers an UNCOVERED reversible invariant to checkPersistenceCoverage (this check grades SHAPE, not presence)", () => {
    expect(
      checkMigrationReversibleShape(tl([{ id: "T1", description: "unrelated", ac_id: "AC1", status: "pending", kind: "behavior" }]), arch(revInv)),
    ).toEqual({ ok: true });
  });
});

describe("checkTransactionalShape (Gate 3: a transactional invariant must be covered by an ATOMICITY/ROLLBACK test, not a migration round-trip)", () => {
  const arch = (invariants: object[]) =>
    JSON.stringify({ feature_id: "F5-x", nfrs: [], service_backed: true, persistence_invariants: invariants });
  const txnInv = [{ id: "PI1-reconcile-atomic", type: "transactional", table: "stock_adjustments", brief: "row + audit land together or neither persists" }];
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F5-x", items });
  const item = (description: string) => ({ id: "T49", description, ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI1-reconcile-atomic" });

  it("FAILS when a transactional invariant is covered only by a MIGRATION ROUND-TRIP (the F5/PI1 false-green)", () => {
    const r = checkTransactionalShape(
      tl([item("additive migration down->up preserves existing stock_adjustments rows (PI1-reconcile-atomic migration-survival round-trip)")]),
      arch(txnInv),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/PI1-reconcile-atomic.*ATOMICITY\/ROLLBACK/);
  });
  it("passes when the covering item describes a forced-failure rollback (the F2 T19 shape)", () => {
    expect(
      checkTransactionalShape(tl([item("force the commit to fail mid-transaction and assert NEITHER the stock_records update NOR the audit row persists — both roll back")]), arch(txnInv)).ok,
    ).toBe(true);
  });
  it("describesAtomicityRollback: true for rollback/neither-persists/forced-failure wording, false for a migration round-trip", () => {
    expect(describesAtomicityRollback("assert neither write persists; both roll back")).toBe(true);
    expect(describesAtomicityRollback("patch commit to raise so the transaction fails")).toBe(true);
    expect(describesAtomicityRollback("if either write fails the row is not stored")).toBe(true);
    expect(describesAtomicityRollback("additive migration down->up preserves existing rows")).toBe(false);
    expect(describesAtomicityRollback("downgrade to down_revision then upgrade head, rows intact")).toBe(false);
  });

  it("describesAtomicityRollback: accepts the READ-ONLY flavor of a transactional invariant (F5 PI25-count-read-only)", () => {
    expect(describesAtomicityRollback("submitting a count runs in a read-only unit of work")).toBe(true);
    expect(describesAtomicityRollback("after a count the transaction writes nothing")).toBe(true);
    expect(describesAtomicityRollback("assert no stock_adjustments row is written by a count")).toBe(true);
    // Not over-broad: a mere incidental "unchanged" without a read-only / writes-nothing statement
    // must not satisfy a genuine atomicity invariant.
    expect(describesAtomicityRollback("the UI label is unchanged after a reload")).toBe(false);
  });
  it("is vacuous when no declared invariant is transactional, and defers an UNCOVERED one to checkPersistenceCoverage", () => {
    expect(checkTransactionalShape(tl([item("anything")]), arch([{ id: "PI2-unique", type: "unique", table: "x", brief: "u" }]))).toEqual({ ok: true });
    expect(checkTransactionalShape(tl([]), arch(txnInv))).toEqual({ ok: true }); // uncovered → coverage check's job
  });
});

describe("checkStoryPersistenceCoverage (pre-reflect, story-scoped: an invariant THIS story owns needs a correctly-shaped covering item)", () => {
  const arch = (invariants: object[]) =>
    JSON.stringify({ feature_id: "F2-x", nfrs: [], service_backed: true, persistence_invariants: invariants });
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F2-x", items });
  const uniqueInv = { id: "PI1-adjust-keeps-unique-pair", type: "unique", table: "stock_records", brief: "one row per pair after adjust" };
  const txnInv = { id: "PI2-adjust-transactional", type: "transactional", table: "stock_records", brief: "adjust commits atomically or rolls back" };

  it("FLAGS an owned invariant with NO covering item (the F2 PI1/PI2 case)", () => {
    const r = checkStoryPersistenceCoverage(
      tl([{ id: "T87", description: "after adjust, exactly one stock_records row exists for the pair", ac_id: "AC1", status: "pending", kind: "fitness" }]),
      arch([uniqueInv, txnInv]),
      ["PI1-adjust-keeps-unique-pair", "PI2-adjust-transactional"],
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join(" ")).toMatch(/PI1-adjust-keeps-unique-pair/);
      expect(r.violations.join(" ")).toMatch(/PI2-adjust-transactional/);
    }
  });

  it("PASSES when each owned invariant has a correctly-shaped covering item (PI1 tagged; PI2 an atomicity test)", () => {
    const r = checkStoryPersistenceCoverage(
      tl([
        { id: "T87", description: "after adjust, exactly one stock_records row exists for the pair", ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI1-adjust-keeps-unique-pair" },
        { id: "T88", description: "force the adjust transaction to fail mid-commit and assert NEITHER the stock_records update persists — it rolls back", ac_id: "AC1", status: "pending", kind: "fitness", invariant_id: "PI2-adjust-transactional" },
      ]),
      arch([uniqueInv, txnInv]),
      ["PI1-adjust-keeps-unique-pair", "PI2-adjust-transactional"],
    );
    expect(r).toEqual({ ok: true });
  });

  it("FLAGS a transactional invariant covered only by a WRONG-SHAPED (migration round-trip) item", () => {
    const r = checkStoryPersistenceCoverage(
      tl([{ id: "T90", description: "additive migration down->up preserves existing stock_records rows", ac_id: "AC2", status: "pending", kind: "fitness", invariant_id: "PI2-adjust-transactional" }]),
      arch([txnInv]),
      ["PI2-adjust-transactional"],
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join(" ")).toMatch(/PI2-adjust-transactional.*ATOMICITY\/ROLLBACK|atomicity\/rollback/i);
      expect(r.acIds).toContain("AC2");
    }
  });

  it("does NOT flag an invariant this story does NOT own (empty ownedInvariantIds is vacuous)", () => {
    expect(checkStoryPersistenceCoverage(tl([]), arch([uniqueInv, txnInv]), [])).toEqual({ ok: true });
  });
});

describe("checkSchemaChangeOrphan (F1 pre-reflect: a test may only assert a schema_change the DBA planned)", () => {
  const db = (changes: object[]) => JSON.stringify({ feature_id: "F1-x", tables: [], schema_changes: changes });
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F1-x", items });
  const ledger = [
    { id: "SC1-create-stock-records", story_id: "S1", kind: "create_table", table: "stock_records", detail: "create" },
  ];
  it("FLAGS a test referencing a schema_change_id the DBA never planned (the T31/T32 index-not-committed defect)", () => {
    const r = checkSchemaChangeOrphan(
      tl([
        { id: "T30", description: "list by location", ac_id: "AC1", status: "pending", kind: "behavior" },
        { id: "T31", description: "add-location-index migration reverses", ac_id: "AC1", status: "pending", kind: "fitness", schema_change_id: "SC4-add-location-sku-index" },
      ]),
      db(ledger),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join(" ")).toMatch(/T31/);
      expect(r.violations.join(" ")).toMatch(/SC4-add-location-sku-index/);
      expect(r.acIds).toContain("AC1"); // scoped to the AC for a targeted revise
    }
  });
  it("passes when every test's schema_change_id matches a planned ledger entry", () => {
    const r = checkSchemaChangeOrphan(
      tl([{ id: "T5", description: "create_table reverses", ac_id: "AC1", status: "pending", kind: "fitness", schema_change_id: "SC1-create-stock-records" }]),
      db(ledger),
    );
    expect(r).toEqual({ ok: true });
  });
  it("is VACUOUS on a legacy un-id'd ledger (back-compat: enforces only once the DBA emits schema_changes ids)", () => {
    const unidd = JSON.stringify({ feature_id: "F1-x", schema_changes: [{ story_id: "S1", kind: "add_index", table: "stock_records", detail: "idx" }] });
    const r = checkSchemaChangeOrphan(
      tl([{ id: "T31", description: "x", ac_id: "AC1", status: "pending", kind: "fitness", schema_change_id: "SC4-add-location-sku-index" }]),
      unidd,
    );
    expect(r).toEqual({ ok: true });
  });
  it("ignores tests with no schema_change_id, and is vacuous when db-design is absent", () => {
    expect(checkSchemaChangeOrphan(tl([{ id: "T1", description: "x", ac_id: "AC1", status: "pending", kind: "behavior" }]), db(ledger))).toEqual({ ok: true });
    expect(checkSchemaChangeOrphan(tl([{ id: "T1", description: "x", ac_id: "AC1", status: "pending", kind: "fitness", schema_change_id: "SC1-create-stock-records" }]), undefined)).toEqual({ ok: true });
  });
});

describe("checkMigrationTestSchemaChangeTag (a migration-reversibility test must tag its schema_change_id — the S2/T37 gap)", () => {
  const db = (changes: object[]) => JSON.stringify({ feature_id: "F1-x", tables: [], schema_changes: changes });
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F1-x", items });
  const ledger = [
    { id: "SC1-create-stock-records", story_id: "S1", kind: "create_table", table: "stock_records", detail: "create" },
    { id: "SC5-add-location-sku-index", story_id: "S2", kind: "add_index", table: "stock_records", detail: "index" },
  ];
  // The live S2 wording — a GERUND round-trip, which the exact-lemma detector would have missed.
  const reversibilityDesc =
    "Downgrading the add-index migration to its own down_revision then upgrading head recreates ix_stock_records_location_sku on stock_records";

  it("FLAGS a migration-reversibility test carrying NO schema_change_id (so checkSchemaChangeOrphan has nothing to reconcile)", () => {
    const r = checkMigrationTestSchemaChangeTag(
      tl([{ id: "T37", description: reversibilityDesc, ac_id: "AC1-table", status: "pending", kind: "fitness" }]),
      db(ledger),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join(" ")).toMatch(/T37/);
      expect(r.violations.join(" ")).toMatch(/schema_change_id/);
      expect(r.acIds).toContain("AC1-table"); // scoped for a targeted revise
    }
  });

  it("passes when the reversibility test tags a schema_change_id (orphan then reconciles it against the ledger)", () => {
    expect(
      checkMigrationTestSchemaChangeTag(
        tl([{ id: "T37", description: reversibilityDesc, ac_id: "AC1-table", status: "pending", kind: "fitness", schema_change_id: "SC5-add-location-sku-index" }]),
        db(ledger),
      ),
    ).toEqual({ ok: true });
  });

  it("ignores a NON-migration item (a plain list/behavior test is not a reversibility round-trip)", () => {
    expect(
      checkMigrationTestSchemaChangeTag(
        tl([{ id: "T30", description: "GET /api/stock/records lists rows by location", ac_id: "AC1-table", status: "pending", kind: "behavior" }]),
        db(ledger),
      ),
    ).toEqual({ ok: true });
  });

  it("is VACUOUS on a legacy un-id'd ledger (back-compat, matching checkSchemaChangeOrphan)", () => {
    const unidd = JSON.stringify({ feature_id: "F1-x", schema_changes: [{ story_id: "S2", kind: "add_index", table: "stock_records", detail: "idx" }] });
    expect(
      checkMigrationTestSchemaChangeTag(
        tl([{ id: "T37", description: reversibilityDesc, ac_id: "AC1-table", status: "pending", kind: "fitness" }]),
        unidd,
      ),
    ).toEqual({ ok: true });
  });
});

describe("checkSchemaChangeCoverage (F1 Gate 3: every test-worthy DBA schema_change is asserted)", () => {
  const db = (changes: object[]) => JSON.stringify({ feature_id: "F1-x", tables: [], schema_changes: changes });
  const tl = (items: object[]) => JSON.stringify({ feature_id: "F1-x", items });
  it("FLAGS a committed add_index with no covering test (closes the 'index ships untested' gap)", () => {
    const r = checkSchemaChangeCoverage(
      tl([{ id: "T5", description: "create reverses", ac_id: "AC1", status: "pending", kind: "fitness", schema_change_id: "SC1-create-stock-records" }]),
      db([
        { id: "SC1-create-stock-records", story_id: "S1", kind: "create_table", table: "stock_records", detail: "create" },
        { id: "SC4-add-location-sku-index", story_id: "S2", kind: "add_index", table: "stock_records", detail: "idx (location, sku)" },
      ]),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/SC4-add-location-sku-index/);
  });
  it("passes when every test-worthy change is covered", () => {
    const r = checkSchemaChangeCoverage(
      tl([
        { id: "T5", description: "create reverses", ac_id: "AC1", status: "pending", kind: "fitness", schema_change_id: "SC1-create-stock-records" },
        { id: "T6", description: "index exists + used", ac_id: "AC2", status: "pending", kind: "fitness", schema_change_id: "SC4-add-location-sku-index" },
      ]),
      db([
        { id: "SC1-create-stock-records", story_id: "S1", kind: "create_table", table: "stock_records", detail: "create" },
        { id: "SC4-add-location-sku-index", story_id: "S2", kind: "add_index", table: "stock_records", detail: "idx" },
      ]),
    );
    expect(r).toEqual({ ok: true });
  });
  it("does NOT require coverage for a non-test-worthy kind (add_column / alter_column ride the AC's own tests)", () => {
    const r = checkSchemaChangeCoverage(
      tl([{ id: "T1", description: "x", ac_id: "AC1", status: "pending", kind: "behavior" }]),
      db([{ id: "SC9-add-note-column", story_id: "S3", kind: "add_column", table: "stock_records", detail: "note" }]),
    );
    expect(r).toEqual({ ok: true });
  });
  it("is VACUOUS on a legacy un-id'd ledger", () => {
    const unidd = JSON.stringify({ feature_id: "F1-x", schema_changes: [{ story_id: "S1", kind: "add_index", table: "stock_records", detail: "idx" }] });
    expect(checkSchemaChangeCoverage(tl([]), unidd)).toEqual({ ok: true });
  });
});

describe("checkApiContractConsistency (F2: single-source each endpoint's response shape)", () => {
  const arch = (contracts: object[]) => JSON.stringify({ feature_id: "F1-x", service_backed: true, nfrs: [], api_contracts: contracts });
  const ac = (o: object) => JSON.stringify(o);
  const listSku = { id: "EP1-list-stock-by-sku", method: "GET", path: "/api/stock", query: ["sku"], shape: "list", item: "stock-record: {sku, location, par_level|null}" };
  it("passes when ACs reference a single-sourced contract (the fixed S3 par_level shape)", () => {
    const r = checkApiContractConsistency(
      arch([listSku]),
      [
        ac({ id: "AC1-lists-across-locations", api_contract_id: "EP1-list-stock-by-sku" }),
        ac({ id: "AC3-par-level-not-tracked", api_contract_id: "EP1-list-stock-by-sku" }),
        ac({ id: "AC4-empty-state", api_contract_id: "EP1-list-stock-by-sku" }),
      ],
    );
    expect(r).toEqual({ ok: true });
  });
  it("FLAGS the same endpoint declared with conflicting shapes (the S3 envelope-vs-bare-list contradiction, made impossible)", () => {
    const r = checkApiContractConsistency(
      arch([
        { id: "EP1-a", method: "GET", path: "/api/stock", query: ["sku"], shape: "list" },
        { id: "EP1-b", method: "GET", path: "/api/stock", query: ["sku"], shape: "object" },
      ]),
      [],
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/conflicting response shapes.*list vs object|list vs object/);
  });
  it("FLAGS an AC referencing an undeclared endpoint (and scopes to the AC)", () => {
    const r = checkApiContractConsistency(arch([listSku]), [ac({ id: "AC9-x", api_contract_id: "EP7-ghost" })]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join(" ")).toMatch(/EP7-ghost/);
      expect(r.acIds).toContain("AC9-x");
    }
  });
  it("ignores ACs with no api_contract_id, and is VACUOUS when no api_contracts are declared (back-compat)", () => {
    expect(checkApiContractConsistency(arch([listSku]), [ac({ id: "AC2-ui-only" })])).toEqual({ ok: true });
    expect(checkApiContractConsistency(JSON.stringify({ feature_id: "F1-x", nfrs: [] }), [ac({ id: "AC1", api_contract_id: "EP1-x" })])).toEqual({ ok: true });
  });
  it("does NOT flag two DISTINCT endpoints on the same path with the same shape, nor a different path", () => {
    const r = checkApiContractConsistency(
      arch([
        { id: "EP1-list-all", method: "GET", path: "/api/stock", shape: "list" },
        { id: "EP2-list-by-sku", method: "GET", path: "/api/stock", query: ["sku"], shape: "list" },
        { id: "EP3-get-one", method: "GET", path: "/api/skus/{sku}", shape: "object" },
      ]),
      [],
    );
    expect(r).toEqual({ ok: true });
  });
});

describe("checkRequestFieldReconciliation (cross-story: a later story makes a request field required on a shared endpoint)", () => {
  // The real F2 shape: EP4 is a PATCH written by S1 + S2; S3 makes `actor` required on it (S3 has no EP4 AC).
  const ORDER = ["S1-adjust-stock-inline", "S2-reject-negative-adjustment", "S3-audit-adjustment-history"];
  const ep4 = (requestFields: object[]) => ({
    id: "EP4-adjust-stock-record", method: "PATCH", path: "/api/stock-records/{sku}", shape: "object", request_fields: requestFields,
  });
  const arch = (contracts: object[]) => JSON.stringify({ feature_id: "F2-x", service_backed: true, nfrs: [], api_contracts: contracts });
  // S1 + S2 each write EP4; S3's AC targets EP5 (not EP4) — exactly the F2 topology.
  const writersS1S2 = [
    { story: "S1-adjust-stock-inline", acJson: JSON.stringify({ id: "AC1-inline-adjust-persists", api_contract_id: "EP4-adjust-stock-record" }) },
    { story: "S2-reject-negative-adjustment", acJson: JSON.stringify({ id: "AC1-negative-rejected-at-write", api_contract_id: "EP4-adjust-stock-record" }) },
    { story: "S3-audit-adjustment-history", acJson: JSON.stringify({ id: "AC1-recorded-with-actor", api_contract_id: "EP5-list-adjustment-history" }) },
  ];

  it("FLAGS prior writer stories S1+S2 when S3 makes `actor` required and neither is reconciled (the real defect)", () => {
    const r = checkRequestFieldReconciliation(
      arch([ep4([{ name: "actor", required: true, since_story: "S3-audit-adjustment-history" }])]),
      writersS1S2,
      ORDER,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join(" ")).toMatch(/S1-adjust-stock-inline/);
      expect(r.violations.join(" ")).toMatch(/S2-reject-negative-adjustment/);
      expect(r.violations.join(" ")).toMatch(/actor/);
      expect(r.acIds).toContain("AC1-inline-adjust-persists");
    }
  });

  it("PASSES when since_story is an EARLIER feature's story (the contract was carried forward; no writer here is prior)", () => {
    // Action Tracker F5: EP5 "description" since F2's S1-add-action; F5's own S3 writes EP5. The unknown since_story
    // read as +Infinity, so S3 counted as a prior writer and the deploy gate was rejected.
    const r = checkRequestFieldReconciliation(
      arch([ep4([{ name: "actor", required: true, since_story: "S1-add-action" }])]),
      writersS1S2,
      ORDER,
    );
    expect(r.ok).toBe(true);
  });

  it("PASSES once both prior writers are reconciled", () => {
    const r = checkRequestFieldReconciliation(
      arch([ep4([{ name: "actor", required: true, since_story: "S3-audit-adjustment-history", reconciled_stories: ["S1-adjust-stock-inline", "S2-reject-negative-adjustment"] }])]),
      writersS1S2, ORDER,
    );
    expect(r).toEqual({ ok: true });
  });

  it("does NOT flag the since_story itself (the introducer knows), nor a LATER writer", () => {
    // S1 introduces a required field; S2 writes EP4 AFTER S1, so it is not a prior writer → not flagged.
    const r = checkRequestFieldReconciliation(
      arch([ep4([{ name: "quantity", required: true, since_story: "S1-adjust-stock-inline" }])]),
      writersS1S2, ORDER,
    );
    expect(r).toEqual({ ok: true });
  });

  it("does NOT flag a GET endpoint with a required field (mutation-method scope kills the read false-positive)", () => {
    const getEp = { id: "EP5-list-adjustment-history", method: "GET", path: "/api/adjustments", shape: "list", request_fields: [{ name: "actor", required: true, since_story: "S3-audit-adjustment-history" }] };
    expect(checkRequestFieldReconciliation(arch([getEp]), writersS1S2, ORDER)).toEqual({ ok: true });
  });

  it("does NOT flag a required:false field", () => {
    expect(
      checkRequestFieldReconciliation(arch([ep4([{ name: "actor", required: false, since_story: "S3-audit-adjustment-history" }])]), writersS1S2, ORDER),
    ).toEqual({ ok: true });
  });

  it("FLAGS a required:true field that omits since_story (forces the machine-readable provenance)", () => {
    const r = checkRequestFieldReconciliation(arch([ep4([{ name: "actor", required: true }])]), writersS1S2, ORDER);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/since_story/);
  });

  it("is VACUOUS when no contract declares request_fields (back-compat)", () => {
    expect(checkRequestFieldReconciliation(arch([{ id: "EP4-adjust-stock-record", method: "PATCH", path: "/api/stock-records/{sku}", shape: "object" }]), writersS1S2, ORDER)).toEqual({ ok: true });
    expect(checkRequestFieldReconciliation(JSON.stringify({ feature_id: "F2-x" }), writersS1S2, ORDER)).toEqual({ ok: true });
  });
});

describe("checkInvariantCoverageDistinct (Gate 3: each invariant belongs to exactly one story)", () => {
  it("passes when each invariant is covered by exactly one story", () => {
    const r = checkInvariantCoverageDistinct([
      { story: "S1-view-stock-by-location", invariantIds: ["PI1-unique", "PI2-notnull"] },
      { story: "S2-view-sku-detail", invariantIds: [] },
      { story: "S3-file-stock", invariantIds: ["PI3-nonneg"] },
    ]);
    expect(r.ok).toBe(true);
  });

  it("FAILS when a later story re-tests an invariant an earlier story already covers", () => {
    const r = checkInvariantCoverageDistinct([
      { story: "S1-view-stock-by-location", invariantIds: ["PI1-unique"] },
      { story: "S2-view-sku-detail", invariantIds: ["PI1-unique"] },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      // Names the duplicate invariant, the offending later story, and the owner.
      expect(r.violations.join(" ")).toMatch(/PI1-unique/);
      expect(r.violations.join(" ")).toMatch(/S2-view-sku-detail re-tests/);
      expect(r.violations.join(" ")).toMatch(/already covered by S1-view-stock-by-location/);
    }
  });

  it("attributes ownership to the lowest S-number story regardless of input order", () => {
    const r = checkInvariantCoverageDistinct([
      { story: "S3-late", invariantIds: ["PI1-unique"] },
      { story: "S1-early", invariantIds: ["PI1-unique"] },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join(" ")).toMatch(/S3-late re-tests/);
      expect(r.violations.join(" ")).toMatch(/already covered by S1-early/);
    }
  });

  it("flags every duplicated invariant (the reflect critic only caught one; the gate catches all)", () => {
    const r = checkInvariantCoverageDistinct([
      { story: "S1-owns", invariantIds: ["PI1", "PI2", "PI3", "PI4"] },
      { story: "S2-dups", invariantIds: ["PI1", "PI2", "PI3", "PI4"] },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.length).toBe(4);
      for (const inv of ["PI1", "PI2", "PI3", "PI4"]) {
        expect(r.violations.join(" ")).toContain(inv);
      }
    }
  });

  it("is a no-op for a single story or a feature with no invariants", () => {
    expect(checkInvariantCoverageDistinct([{ story: "S1-only", invariantIds: ["PI1"] }]).ok).toBe(true);
    expect(
      checkInvariantCoverageDistinct([
        { story: "S1-a", invariantIds: [] },
        { story: "S2-b", invariantIds: [] },
      ]).ok,
    ).toBe(true);
  });

  it("does not flag a story re-listing the SAME invariant twice within itself (only cross-story)", () => {
    const r = checkInvariantCoverageDistinct([{ story: "S1-a", invariantIds: ["PI1", "PI1"] }]);
    expect(r.ok).toBe(true);
  });
});

describe("checkInvariantCoverageDistinct: REALIZATION ownership (db-design), not story order – the front-loaded-invariant defect", () => {
  // The stockflow-full F2 defect: a display-only read story (S1) ordered BEFORE the write story (S2)
  // that creates the table gets front-loaded with the write story's invariant (PI6). Earliest-S-number
  // ownership wrongly makes S1 the owner and dead-locks the reflect gate; realization ownership names
  // S2 (the realizer) and points the fix at moving the item, not keeping it on S1.
  const owner = new Map<string, string>([["PI6", "S2-adjust"]]); // PI6's table is created by S2's migration

  it("flags a SINGLE display-only carrier (S1) holding a later write story's (S2) invariant, naming S2 as the realizer", () => {
    const r = checkInvariantCoverageDistinct(
      [
        { story: "S1-display", invariantIds: ["PI6"] }, // mis-anchored – S1 does not migrate PI6's table
        { story: "S2-adjust", invariantIds: [] },
      ],
      owner,
    );
    expect(r.ok).toBe(false);
    expect((r.ok ? "" : r.violations.join(" "))).toContain("S1-display");
    expect((r.ok ? "" : r.violations.join(" "))).toContain("S2-adjust"); // the realizer is named as the destination
    expect((r.ok ? "" : r.violations.join(" "))).toContain("PI6");
  });

  it("PASSES when the invariant lives on its realizing story (S2 owns PI6, S1 owns none)", () => {
    const r = checkInvariantCoverageDistinct(
      [
        { story: "S1-display", invariantIds: [] },
        { story: "S2-adjust", invariantIds: ["PI6"] },
      ],
      owner,
    );
    expect(r.ok).toBe(true);
  });

  it("without an owner map, falls back to earliest-S-number ownership (unchanged legacy behavior)", () => {
    const r = checkInvariantCoverageDistinct([
      { story: "S1-a", invariantIds: ["PI1"] },
      { story: "S2-b", invariantIds: ["PI1"] },
    ]);
    expect(r.ok).toBe(false);
    expect((r.ok ? "" : r.violations.join(" "))).toContain("S2-b re-tests"); // later story flagged, earliest owns
  });
});

describe("invariantRealizingStory: invariant -> the story whose migration realizes its table", () => {
  const arch = JSON.stringify({
    feature_id: "F2",
    persistence_invariants: [
      { id: "PI1", type: "unique", brief: "stock unique", table: "stock" },
      { id: "PI6", type: "reversible", brief: "adjustment migration reversible", table: "stock_adjustment" },
    ],
  });
  const db = JSON.stringify({
    feature_id: "F2",
    tables: [{ name: "stock", columns: [{ name: "id", type: "uuid" }] }],
    schema_changes: [
      { story_id: "S2-adjust", kind: "create_table", table: "stock_adjustment", detail: "new table" },
      { story_id: "S1-display", kind: "add_index", table: "stock", detail: "read index" },
    ],
    realizes_invariants: ["PI1", "PI6"],
  });

  it("an explicit schema_changes realizes_invariants[] link wins over the table's creator (a later story's alter)", () => {
    const a = JSON.stringify({
      feature_id: "F1",
      persistence_invariants: [
        { id: "PI4-create-reversible", type: "migration_reversible", brief: "create round-trips", table: "meetings" },
        { id: "PI5-date-nullable", type: "migration_reversible", brief: "S2 alter round-trips", table: "meetings" },
      ],
    });
    const d = JSON.stringify({
      feature_id: "F1",
      tables: [{ name: "meetings", columns: [{ name: "id", type: "uuid" }] }],
      schema_changes: [
        { id: "SC1-create", story_id: "S1-create", kind: "create_table", table: "meetings", detail: "create" },
        { id: "SC2-relax", story_id: "S2-list", kind: "alter_column", table: "meetings", detail: "drop not null", realizes_invariants: ["PI5-date-nullable"] },
      ],
      realizes_invariants: ["PI4-create-reversible", "PI5-date-nullable"],
    });
    const m = invariantRealizingStory(a, d);
    expect(m.get("PI5-date-nullable")).toBe("S2-list");
    expect(m.get("PI4-create-reversible")).toBe("S1-create"); // unlinked: the table rule (creator)
  });

  it("maps PI6 to S2 (its table's create_table story), not S1 which only reads stock", () => {
    const m = invariantRealizingStory(arch, db);
    expect(m.get("PI6")).toBe("S2-adjust");
    expect(m.get("PI1")).toBe("S1-display"); // the only schema_change on `stock` is S1's add_index
  });

  it("returns an empty map when architecture or db-design is absent/unparseable (checker falls back)", () => {
    expect(invariantRealizingStory(undefined, db).size).toBe(0);
    expect(invariantRealizingStory(arch, undefined).size).toBe(0);
    expect(invariantRealizingStory("{bad", db).size).toBe(0);
  });
});

describe("checkSchemaChangeStoryRealizes: a create_table must not land on a UI/E2E shell story", () => {
  const layers = (m: Record<string, string[]>): Map<string, string[]> => new Map(Object.entries(m));

  it("flags a create_table attributed to a pure-shell story (all E2E ACs) – the reflect-loop root cause", () => {
    const changes = [
      { story_id: "S1-scaffold-app-shell", kind: "create_table", table: "stock_levels" },
      { story_id: "S1-scaffold-app-shell", kind: "create_table", table: "stock_adjustments" },
    ];
    const r = checkSchemaChangeStoryRealizes(
      changes,
      layers({ "S1-scaffold-app-shell": ["E2E", "E2E", "E2E", "E2E"], "S2-record-adjustment": ["API", "E2E"] }),
    );
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("unreachable");
    expect(r.violations.length).toBe(2); // one per mis-attributed table
    expect(r.violations.join("\n")).toContain("stock_levels");
    expect(r.violations.join("\n")).toContain("S1-scaffold-app-shell");
  });

  it("passes when the create_table is attributed to a persisting story (has an API or Infra AC)", () => {
    const changes = [{ story_id: "S2-record-adjustment", kind: "create_table", table: "stock_levels" }];
    expect(checkSchemaChangeStoryRealizes(changes, layers({ "S2-record-adjustment": ["API", "E2E"] })).ok).toBe(true);
    expect(checkSchemaChangeStoryRealizes(changes, layers({ "S2-record-adjustment": ["Infra"] })).ok).toBe(true);
  });

  it("only checks create_table, skips unknown stories, and is a no-op with nothing to create", () => {
    // An add_column on a shell story is not this defect (the table was created by its realizing story).
    expect(
      checkSchemaChangeStoryRealizes(
        [{ story_id: "S1-scaffold-app-shell", kind: "add_column", table: "stock_levels" }],
        layers({ "S1-scaffold-app-shell": ["E2E"] }),
      ).ok,
    ).toBe(true);
    // A story absent from the layer map is skipped (reported by the AC-conformance check), never flagged here.
    expect(
      checkSchemaChangeStoryRealizes([{ story_id: "S9-ghost", kind: "create_table", table: "t" }], layers({})).ok,
    ).toBe(true);
    expect(checkSchemaChangeStoryRealizes([], layers({})).ok).toBe(true);
  });
});

describe("checkE2ECoverage: an E2E-layer AC needs a REAL e2e test, not a mocked component test", () => {
  const tl = (items: Array<{ ac_id: string; kind: string; scenario_file?: string }>): string =>
    JSON.stringify({ items });

  it("passes when the E2E-layer AC has a real Playwright e2e (scenario_file under e2e/)", () => {
    const list = tl([
      { ac_id: "AC1-over-available-rejected", kind: "behavior", scenario_file: "tests/features/s3.feature" },
      { ac_id: "AC1-over-available-rejected", kind: "client", scenario_file: "client/tests/e2e/pick-errors.spec.ts" },
    ]);
    expect(checkE2ECoverage(list, ["AC1-over-available-rejected"]).ok).toBe(true);
  });

  it("HARD-BLOCKS when the E2E-layer AC is covered ONLY by a mocked component test (the S3 defect)", () => {
    const list = tl([
      { ac_id: "AC1-over-available-rejected", kind: "client", scenario_file: "client/tests/pages/OutboundPickPage.test.tsx" },
      { ac_id: "AC1-over-available-rejected", kind: "behavior", scenario_file: "tests/features/s3.feature" },
    ]);
    const r = checkE2ECoverage(list, ["AC1-over-available-rejected"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations[0]).toContain("AC1-over-available-rejected");
      expect(r.violations[0]).toContain("client/tests/e2e/");
    }
  });

  it("HARD-BLOCKS when an E2E-layer AC has no covering test at all", () => {
    const r = checkE2ECoverage(tl([]), ["AC2-unknown-sku-rejected"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0]).toContain("has no covering test");
  });

  it("is vacuously ok when there are no E2E-layer ACs (a backend-only or pure-presentation feature)", () => {
    const list = tl([{ ac_id: "AC1", kind: "client", scenario_file: "client/tests/pages/Home.test.tsx" }]);
    expect(checkE2ECoverage(list, []).ok).toBe(true);
  });

  it("reports invalid test-list JSON rather than throwing", () => {
    expect(checkE2ECoverage("{not json", ["AC1"]).ok).toBe(false);
  });
});

describe("checkJsdomBrowserAssertion: a real-browser assertion in the jsdom harness is born-vacuous", () => {
  const tl = (items: Array<{ id?: string; description: string; scenario_file?: string }>): string =>
    JSON.stringify({ items });

  it("HARD-BLOCKS a 'no full-page reload' assertion in a jsdom component test (the T19 defect)", () => {
    const list = tl([
      { id: "T19", description: "no full-page reload occurs during any transition", scenario_file: "client/tests/pages/App.routing.test.tsx" },
    ]);
    const r = checkJsdomBrowserAssertion(list);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations[0]).toContain("T19");
      expect(r.violations[0]).toContain("client/tests/e2e/");
    }
  });

  it("does NOT flag the SAME assertion when it lives in a Playwright e2e spec", () => {
    const list = tl([
      { id: "T19", description: "no full-page reload occurs during any transition", scenario_file: "client/tests/e2e/nfr-spa-routing.spec.ts" },
    ]);
    expect(checkJsdomBrowserAssertion(list).ok).toBe(true);
  });

  it("does NOT flag a legitimate jsdom component assertion (renders content, no browser-nav property)", () => {
    const list = tl([
      { id: "T4", description: "the SKU cell renders the filed quantity for the seeded row", scenario_file: "client/tests/pages/HomePage.test.tsx" },
    ]);
    expect(checkJsdomBrowserAssertion(list).ok).toBe(true);
  });

  it("flags page.url() / window.location assertions in a component test too", () => {
    const list = tl([
      { id: "T7", description: "asserts page.url() changes after clicking the nav link", scenario_file: "client/tests/pages/Nav.test.tsx" },
    ]);
    expect(checkJsdomBrowserAssertion(list).ok).toBe(false);
  });

  it("is vacuously ok with no items, and reports invalid JSON rather than throwing", () => {
    expect(checkJsdomBrowserAssertion(tl([])).ok).toBe(true);
    expect(checkJsdomBrowserAssertion("{not json").ok).toBe(false);
  });
});

describe("checkMockPrescription: a test-list description must not prescribe a mock/stub (no-mock at authoring)", () => {
  const tl = (items: Array<{ id?: string; description: string; kind?: string; ac_id?: string }>): string => JSON.stringify({ items });

  it("HARD-BLOCKS the T4 defect: a description prescribing a mocked/stubbed endpoint", () => {
    const list = tl([
      { id: "T4", ac_id: "AC1-x", kind: "component", description: "CountForm rendered alone with the EP11 response stubbed (fetch mocked at the /api/counts/variance pathname) shows system quantity 12" },
    ]);
    const r = checkMockPrescription(list);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations[0]).toContain("T4");
      expect(r.violations[0]).toContain("no-mock");
      expect(r.acIds).toContain("AC1-x");
    }
  });

  it("flags a bare 'mock'/'stub' prescription on any kind", () => {
    expect(checkMockPrescription(tl([{ id: "T1", description: "mocks the /api/stock fetch to return two rows", kind: "behavior" }])).ok).toBe(false);
    expect(checkMockPrescription(tl([{ id: "T2", description: "stubs the health endpoint response", kind: "client" }])).ok).toBe(false);
  });

  it("does NOT flag a NEGATED mention (the policy restated, not prescribed)", () => {
    expect(checkMockPrescription(tl([{ id: "T3", description: "renders the variance panel against the real backend, never a mock", kind: "component" }])).ok).toBe(true);
    expect(checkMockPrescription(tl([{ id: "T5", description: "the real /api/counts/variance call (not stubbed) returns system quantity 12", kind: "component" }])).ok).toBe(true);
  });

  it("does NOT flag a clean behavioral description", () => {
    expect(checkMockPrescription(tl([{ id: "T6", description: "submitting a valid count shows the stored system quantity 12 in the variance seam", kind: "component" }])).ok).toBe(true);
  });

  it("is vacuously ok with no items, and reports invalid JSON rather than throwing", () => {
    expect(checkMockPrescription(tl([])).ok).toBe(true);
    expect(checkMockPrescription("{not json").ok).toBe(false);
  });
});

describe("checkFitnessClauseCoverage: per-clause coverage for the ATOMIC fitness_functions array form (#4)", () => {
  const archAtomic = (clauses: string[]) =>
    JSON.stringify({
      feature_id: "F1-x",
      service_backed: true,
      nfrs: [{ id: "NFR-F1-spa", brief: "SPA boundary contract", fitness_functions: clauses }],
    });
  const tl = (items: Array<Record<string, unknown>>) => JSON.stringify({ items });

  it("passes when every atomic clause has a covering test tagged with the NFR id", () => {
    const arch = archAtomic(["client-side nav does no full-page reload", "the API boundary returns JSON, not HTML"]);
    const list = tl([
      { id: "T1", ac_id: "AC1", kind: "fitness", nfr_id: "NFR-F1-spa" },
      { id: "T2", ac_id: "AC1", kind: "fitness", nfr_id: "NFR-F1-spa" },
    ]);
    expect(checkFitnessClauseCoverage(list, arch).ok).toBe(true);
  });

  it("blocks when a two-clause NFR has only one covering test (the piecemeal gap, caught mechanically pre-reflect)", () => {
    const arch = archAtomic(["no full-page reload", "boundary returns JSON"]);
    const list = tl([{ id: "T1", ac_id: "AC1", kind: "fitness", nfr_id: "NFR-F1-spa" }]);
    const r = checkFitnessClauseCoverage(list, arch);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations.join("\n")).toMatch(/NFR-F1-spa declares 2 atomic fitness clause/);
      expect(r.violations.join("\n")).toMatch(/only 1 test-list item/);
    }
  });

  it("object-clause: credited by a test whose ac_id realizes it; a bare nfr_id mis-tag does NOT count", () => {
    const arch = JSON.stringify({
      feature_id: "F1-x", service_backed: true,
      nfrs: [{ id: "NFR2", brief: "b", fitness_functions: [
        { clause: "no negative", realized_by: ["AC1-file"] },
        { clause: "timestamp immutable", realized_by: ["AC3-upsert"] },
      ] }],
    });
    // A test tagged nfr_id=NFR2 but anchored to an UNRELATED AC (the T14 mis-tag) does
    // NOT credit either clause; realizing-AC tests are present for both, so it passes.
    const ok = tl([
      { id: "T1", ac_id: "AC1-file", kind: "fitness", nfr_id: "NFR2" },
      { id: "T2", ac_id: "AC3-upsert", kind: "fitness", nfr_id: "NFR2" },
      { id: "T14", ac_id: "AC-unrelated", kind: "fitness", nfr_id: "NFR2" },
    ]);
    expect(checkFitnessClauseCoverage(ok, arch).ok).toBe(true);
    // Drop the realizing test for clause 2; the mis-tag (T14) must NOT cover it.
    const bad = tl([
      { id: "T1", ac_id: "AC1-file", kind: "fitness", nfr_id: "NFR2" },
      { id: "T3", ac_id: "AC3-upsert", kind: "behavior" }, // realizing AC present (demanded) but no nfr_id-tagged fitness
      { id: "T14", ac_id: "AC-unrelated", kind: "fitness", nfr_id: "NFR2" },
    ]);
    expect(checkFitnessClauseCoverage(bad, arch).ok).toBe(false);
  });

  it("object-clause: NOT demanded when its realizing AC is absent from this test-list (the pick-in-S1 defer)", () => {
    const arch = JSON.stringify({
      feature_id: "F1-x", service_backed: true,
      nfrs: [{ id: "NFR2", brief: "b", fitness_functions: [
        { clause: "no negative", realized_by: ["AC1-file"] },
        { clause: "no pick overcommit", realized_by: ["AC-pick"] },
      ] }],
    });
    // S1's test-list has AC1-file but NOT AC-pick — clause 2 is not demanded here.
    const s1 = tl([{ id: "T1", ac_id: "AC1-file", kind: "fitness", nfr_id: "NFR2" }]);
    expect(checkFitnessClauseCoverage(s1, arch).ok).toBe(true);
  });

  it("is a NO-OP (back-compatible) for an NFR using the singular fitness_function", () => {
    const arch = JSON.stringify({
      feature_id: "F1-x",
      service_backed: true,
      nfrs: [{ id: "NFR-F1-x", brief: "b", fitness_function: "one prose test" }],
    });
    // no nfr_id tags anywhere, yet the singular form is never clause-checked
    expect(checkFitnessClauseCoverage(tl([{ id: "T1", ac_id: "AC1", kind: "fitness" }]), arch).ok).toBe(true);
  });

  it("ignores empty-string clauses when counting the requirement", () => {
    const arch = archAtomic(["real clause", "   ", ""]);
    const list = tl([{ id: "T1", ac_id: "AC1", kind: "fitness", nfr_id: "NFR-F1-spa" }]);
    expect(checkFitnessClauseCoverage(list, arch).ok).toBe(true); // only 1 real clause -> 1 test suffices
  });

  it("tolerates invalid architecture / test-list JSON without throwing", () => {
    expect(checkFitnessClauseCoverage("{}", "{not json").ok).toBe(true); // arch invalid -> vacuously ok
    expect(checkFitnessClauseCoverage("{not json", archAtomic(["a"])).ok).toBe(false); // atomic present, list invalid
  });

  it("EXCLUDES a tier:'platform' NFR from per-clause coverage (defended once, not per story)", () => {
    // A platform NFR carrying a fitness_functions array is defended at feature scope, not
    // clause-by-clause per story, so an empty test-list must NOT be flagged for it.
    const arch = JSON.stringify({
      feature_id: "F1-x",
      service_backed: true,
      nfrs: [{ id: "NFR-F1-obs", brief: "observability", tier: "platform", fitness_functions: ["logs a correlation id", "logs failures"] }],
    });
    expect(checkFitnessClauseCoverage(JSON.stringify({ items: [] }), arch).ok).toBe(true);
    // A product NFR with the same array still requires per-clause coverage (regression).
    expect(checkFitnessClauseCoverage(JSON.stringify({ items: [] }), archAtomic(["a", "b"])).ok).toBe(false);
  });
});

describe("story-scoped NFR fitness-coverage (onlyStory): the pre-reflect per-story safety filter", () => {
  // The pre-reflect per-story suite passes onlyStory so a FEATURE-level or SIBLING-story NFR
  // (uncoverable from this story's list before its story is designed) is NEVER false-flagged;
  // those stay the feature-wide test_list gate. Unset onlyStory keeps the original behavior.
  const arch = JSON.stringify({
    service_backed: true,
    nfrs: [
      { id: "NFR-S1", tier: "product", applies_to: "S1", fitness_function: "rejects negative qty" },
      { id: "NFR-S2", tier: "product", applies_to: "S2", fitness_function: "no blank cells" },
      { id: "NFR-FEAT", tier: "product", applies_to: "F1", fitness_function: "migration survives" },
    ],
  });
  const emptyList = JSON.stringify({ items: [] });

  it("feature-wide (no onlyStory) flags every uncovered product singular NFR (unchanged)", () => {
    const r = checkFitnessSingularCoverage(emptyList, arch);
    const v = r.ok ? "" : r.violations.join(" ");
    expect(v).toMatch(/NFR-S1/);
    expect(v).toMatch(/NFR-S2/);
    expect(v).toMatch(/NFR-FEAT/);
  });

  it("onlyStory:S1 flags ONLY S1's uncovered NFR — never a sibling (S2) or feature-level NFR", () => {
    const r = checkFitnessSingularCoverage(emptyList, arch, { onlyStory: "S1" });
    expect(r.ok).toBe(false);
    const v = r.ok ? "" : r.violations.join(" ");
    expect(v).toMatch(/NFR-S1/);
    expect(v, "sibling S2 NFR must not flag pre-reflect").not.toMatch(/NFR-S2/);
    expect(v, "feature-level NFR must not flag pre-reflect").not.toMatch(/NFR-FEAT/);
  });

  it("onlyStory:S1 passes once S1's NFR has an nfr_id-tagged item", () => {
    const list = JSON.stringify({ items: [{ id: "T1", ac_id: "AC1", kind: "fitness", nfr_id: "NFR-S1" }] });
    expect(checkFitnessSingularCoverage(list, arch, { onlyStory: "S1" }).ok).toBe(true);
  });

  it("clause form (onlyStory) likewise scopes to this story's array-NFRs", () => {
    const archC = JSON.stringify({
      service_backed: true,
      nfrs: [
        { id: "NFR-S1a", tier: "product", applies_to: "S1", fitness_functions: ["c1", "c2"] },
        { id: "NFR-S2a", tier: "product", applies_to: "S2", fitness_functions: ["c3"] },
      ],
    });
    const r = checkFitnessClauseCoverage(JSON.stringify({ items: [] }), archC, { onlyStory: "S1" });
    expect(r.ok).toBe(false);
    const v = r.ok ? "" : r.violations.join(" ");
    expect(v).toMatch(/NFR-S1a/);
    expect(v, "sibling S2 array-NFR must not flag pre-reflect").not.toMatch(/NFR-S2a/);
  });
});

describe("checkNfrClauseScope: an object-clause whose realized_by AC is in no story is mis-scoped", () => {
  const arch = (clauses: unknown[]) =>
    JSON.stringify({ feature_id: "F1-x", service_backed: true, nfrs: [{ id: "NFR2", brief: "b", fitness_functions: clauses }] });

  it("flags a clause whose realized_by AC exists in no story (pick-overcommit with no pick AC)", () => {
    const r = checkNfrClauseScope(
      arch([{ clause: "no pick overcommit", realized_by: ["AC-pick"] }]),
      ["AC1-file", "AC3-upsert"], // the feature's ACs — no pick AC
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0]).toMatch(/AC-pick|no story/);
  });

  it("passes when the realized_by AC exists in some story", () => {
    expect(checkNfrClauseScope(arch([{ clause: "no negative", realized_by: ["AC1-file"] }]), ["AC1-file"]).ok).toBe(true);
  });

  it("ignores bare-string clauses (no anchor to scope-check)", () => {
    expect(checkNfrClauseScope(arch(["no negative", "returns JSON"]), []).ok).toBe(true);
  });

  it("tolerates invalid architecture JSON", () => {
    expect(checkNfrClauseScope("{not json", ["AC1"]).ok).toBe(true);
  });
});

describe("checkPlatformNfrDefended: a platform NFR must name its defense (anti-silent-drop)", () => {
  const arch = (nfr: Record<string, unknown>) => JSON.stringify({ feature_id: "F1-x", nfrs: [nfr] });

  it("ok: platform NFR defended by a known deterministic gate", () => {
    expect(checkPlatformNfrDefended(arch({ id: "NFR-lay", brief: "layering", tier: "platform", defended_by_gate: "consort-layering-clean" })).ok).toBe(true);
    expect(checkPlatformNfrDefended(arch({ id: "NFR-cfg", brief: "config in env", tier: "platform", defended_by_gate: "config-in-env" })).ok).toBe(true);
  });

  it("ok: platform NFR defended by a single feature-level fitness_function", () => {
    expect(checkPlatformNfrDefended(arch({ id: "NFR-obs", brief: "observability", tier: "platform", fitness_function: "a request emits a structured log line with a correlation id" })).ok).toBe(true);
  });

  it("ok: product / untiered NFRs never reach the platform branch", () => {
    expect(checkPlatformNfrDefended(arch({ id: "NFR-x", brief: "exact decimal", tier: "product" })).ok).toBe(true);
    expect(checkPlatformNfrDefended(arch({ id: "NFR-y", brief: "exact decimal" })).ok).toBe(true); // untiered
  });

  it("FLAGS a platform NFR that names neither a gate nor a fitness function", () => {
    const r = checkPlatformNfrDefended(arch({ id: "NFR-obs", brief: "observability", tier: "platform" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/names no defense/);
  });

  it("FLAGS a platform NFR pointing at a gate not in the allowlist", () => {
    const r = checkPlatformNfrDefended(arch({ id: "NFR-obs", brief: "observability", tier: "platform", defended_by_gate: "made-up-gate" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.join(" ")).toMatch(/not a known deterministic gate/);
  });

  it("tolerates invalid architecture JSON without throwing", () => {
    expect(checkPlatformNfrDefended("{not json").ok).toBe(true);
  });
});
