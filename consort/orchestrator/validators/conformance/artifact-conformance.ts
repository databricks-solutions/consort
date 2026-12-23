// Layer 2 (conformance): "did this artifact adhere to the format
// expected?"
//
// The three layers a gate enforces on an artifact:
//   Layer 1 existence  - the artifact exists on disk (human-proxy no longer
//                        fabricates a placeholder for a missing file).
//   Layer 2 conformance- THIS module: the artifact that exists matches the
//                        format its producing role is documented to emit.
//   Layer 3 signoff    - approveGate records the HITL approval + hash.
//
// The format each artifact must satisfy is DERIVED FROM the role contracts in
// skills/consort/agents/*.md and references/spec-format.md, not
// invented here:
//   - JSON artifacts (feature/story/ac/test-list/plan/workflow-state) have
//     JSON Schemas in consort/config/schemas/ and are validated against them.
//   - architecture.md: the Architect Reviewer names its sections (Architectural
//     Concerns Mapping, Pattern proposals, Risks); extended with the two the
//     Architect Reviewer adjudicates at Gate 2 (Decisions, Sign-off).
//   - feature-spec.md: the Spec Author's draft-spec narrative (Summary, Stories,
//     Out of scope, Open questions that seed Gate 1).
//   - feature-request.md: the Feature Requester's original ask; the Spec Author's
//     INPUT (free-form narrative, H1 + non-empty body only). Never overwritten.
//   - test-list.md: a Beck-style ordered list rendered from test-list.json;
//     every item traces to a Spec Author-authored AC (an orphan item is a smell).
//   - product-overview.md: the Product Owner's project-level overview (replaces
//     the old spec.md); H1 + body only.
//
// Keying is by artifact FILENAME, not by gate: an artifact's format is
// intrinsic to the artifact, so this module never needs to know which gate is
// collecting it. Callers (human-proxy's resolver, the conformance CLI) map
// gate -> artifacts; this module maps artifact -> format.

import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, basename, dirname } from "path";
import { getValidator, formatSchemaErrors } from "../schema-loader.js";
import { featuresDir as featuresDirOf } from "../../../config/consort-paths.js";

export type ConformanceResult =
  | { ok: true }
  /** `acIds` (optional): the acceptance-criterion id(s) the violations concern, when the
   *  check can attribute them per-AC (the pre-reflect test-list authoring checks do).
   *  Lets the revise self-heal SCOPE the re-author to exactly those ACs — #4. */
  | { ok: false; violations: string[]; acIds?: string[] };

interface RequiredSection {
  /** Human label used in the violation message. */
  label: string;
  /** Lowercase substring sought (case-insensitively) in a heading line. */
  match: string;
}

type FormatSpec =
  | { kind: "json-schema"; schema: string }
  | { kind: "md-narrative" }
  | { kind: "md-sections"; sections: RequiredSection[] }
  | { kind: "test-list-md" };

/**
 * Artifact filename -> the format its producing role is documented to emit.
 * Filenames not present here have no declared format and pass unconditionally
 * (e.g. promote_ref, scratch notes).
 */
export const ARTIFACT_FORMATS: Record<string, FormatSpec> = {
  "feature-spec.json": { kind: "json-schema", schema: "feature.schema.json" },
  "story.json": { kind: "json-schema", schema: "story.schema.json" },
  "ac.json": { kind: "json-schema", schema: "ac.schema.json" },
  "test-list.json": { kind: "json-schema", schema: "test-list.schema.json" },
  // Architect Reviewer's t-shirt sizing (planning/estimates.json). Requires feature_id + size per entry;
  // the consumer (readEstimates) drops entries missing them, so an `id`-keyed file silently empties the backlog.
  "estimates.json": { kind: "json-schema", schema: "estimates.schema.json" },
  "plan.json": { kind: "json-schema", schema: "plan.schema.json" },
  "architecture.json": { kind: "json-schema", schema: "architecture.schema.json" },
  // DBA's physical schema (tables/DDL + per-story migration plan) that realizes
  // the architect's persistence_invariants.
  "db-design.json": { kind: "json-schema", schema: "db-design.schema.json" },
  "workflow-state.json": { kind: "json-schema", schema: "workflow-state.schema.json" },
  // Release Engineer's deploy-gate evidence (reachability + feature-verify).
  "deploy-evidence.json": { kind: "json-schema", schema: "deploy-evidence.schema.json" },
  // UX Designer (UI projects only): the machine-checkable design tokens.
  "design-guide.json": { kind: "json-schema", schema: "design-guide.schema.json" },

  // Architect Reviewer's section 6 + Gate 2 adjudication surface.
  "architecture.md": {
    kind: "md-sections",
    sections: [
      { label: "Architectural Concerns Mapping", match: "architectural concerns mapping" },
      { label: "Pattern proposals", match: "pattern proposal" },
      { label: "Risks", match: "risk" },
      { label: "Gate decisions", match: "decision" },
      { label: "Sign-off", match: "sign-off" },
    ],
  },

  // Spec Author's draft-spec narrative.
  "feature-spec.md": {
    kind: "md-sections",
    sections: [
      { label: "Summary", match: "summary" },
      { label: "Stories", match: "stories" },
      { label: "Out of scope", match: "out of scope" },
      { label: "Open questions", match: "open question" },
    ],
  },

  // Feature Requester's original ask: the Spec Author's INPUT. Free-form
  // narrative; only H1 + non-empty body required. Never overwritten.
  "feature-request.md": { kind: "md-narrative" },

  // Spec Author's sprint backlog proposal: the artifact the sprint PLAN gate
  // locks. Free-form narrative; H1 + non-empty body required.
  "feature-proposals.md": { kind: "md-narrative" },

  // Product Owner's project-level overview (replaces the old spec.md).
  "product-overview.md": { kind: "md-narrative" },

  // HIL non-functional-requirements brief (the Architect's intake). The HIL
  // states required NFRs (each with a stable R<n> id), preferences, and
  // out-of-bounds items. The Architect must carry every Required item into
  // architecture.json via a matching brief_ref (see checkNfrCoverage). Project
  // -level (.tdd/nfrs.md) or per-feature (.tdd/features/<F>/nfrs.md).
  "nfrs.md": {
    kind: "md-sections",
    sections: [
      { label: "Required", match: "required" },
      { label: "Preferences", match: "preference" },
      { label: "Out of bounds", match: "out of bounds" },
    ],
  },

  // HIL design brief (UI projects): the human's reference sites + what to take
  // from each. The design analogue of product-overview.md, the source the UX
  // Designer teases the design out of. A brief with no references is
  // meaningless, so a
  // References section is the one hard requirement.
  "design-brief.md": {
    kind: "md-sections",
    sections: [{ label: "References", match: "reference" }],
  },

  // UX Designer narrative artifacts (UI projects only). design-guide.md
  // sections are grounded in a real shipped guide (partner-asset-tracker
  // STYLE_GUIDE.md); design-guide.json carries the machine-checkable tokens.
  "design-guide.md": {
    kind: "md-sections",
    sections: [
      { label: "Design Philosophy", match: "philosophy" },
      { label: "UI Framework", match: "framework" },
      { label: "Typography", match: "typography" },
      { label: "Color Palette", match: "color" },
      { label: "Spacing", match: "spacing" },
      { label: "Components", match: "components" },
      { label: "User Feedback Principles", match: "feedback" },
    ],
  },
  "ia.md": {
    kind: "md-sections",
    sections: [
      { label: "Screens", match: "screens" },
      { label: "Navigation", match: "navigation" },
      { label: "User flows", match: "flow" },
    ],
  },

  // Beck-style ordered list rendered from test-list.json.
  "test-list.md": { kind: "test-list-md" },
};

/** True when the artifact name has a declared format this module enforces. */
export function hasDeclaredFormat(name: string): boolean {
  return name in ARTIFACT_FORMATS;
}

/**
 * Check a single artifact's content against its declared format. Artifacts
 * with no declared format pass. Returns the full list of violations so a
 * caller can surface every problem at once rather than one-at-a-time.
 */
export function checkArtifactConformance(name: string, content: string): ConformanceResult {
  const spec = ARTIFACT_FORMATS[name];
  if (spec === undefined) return { ok: true };

  switch (spec.kind) {
    case "json-schema":
      return checkJsonSchema(name, content, spec.schema);
    case "md-narrative":
      return finalize(checkMdNarrative(name, content));
    case "md-sections":
      return finalize(checkMdSections(name, content, spec.sections));
    case "test-list-md":
      return finalize(checkTestListMd(content));
  }
}

function finalize(violations: string[]): ConformanceResult {
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * Recursively drop object keys whose value is `null`. LLM roles reliably emit `"field": null` for an
 * absent OPTIONAL field (the DBA's `"default": null` on a no-default column is the canonical case) —
 * a benign shape the strict schemas (typed field + `additionalProperties:false`) reject, which bounced
 * the design lane on every retry even though the prompt + golden exemplar are correct. Normalizing a
 * null to ABSENT before validation is safe and universal: for an optional field `null`≡omitted (now
 * valid); for a required field it becomes "missing required" (still fails, same category — no masking);
 * an unknown null key is simply dropped (it carried no value). This immunizes EVERY role's conformance
 * against null-for-absent drift, not just the DBA. It affects validation only — the authored file on
 * disk is untouched. (No kit schema requires a nullable field, so stripping never removes a valid value.)
 */
function stripNullProps(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripNullProps);
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (v === null) continue;
      out[k] = stripNullProps(v);
    }
    return out;
  }
  return node;
}

function checkJsonSchema(name: string, content: string, schemaFile: string): ConformanceResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    return { ok: false, violations: [`${name} is not valid JSON: ${cause}`] };
  }
  const validate = getValidator(schemaFile);
  if (validate(stripNullProps(parsed))) return { ok: true };
  return { ok: false, violations: formatSchemaErrors(validate).map((e) => `${name} ${e}`) };
}

interface Heading {
  level: number;
  text: string;
}

const HEADING_RE = /^(#{1,6})\s+(.*\S)\s*$/;

function parseHeadings(content: string): Heading[] {
  const out: Heading[] = [];
  for (const line of content.split("\n")) {
    const m = HEADING_RE.exec(line);
    if (m) out.push({ level: m[1].length, text: m[2] });
  }
  return out;
}

function hasH1(headings: Heading[]): boolean {
  return headings.some((h) => h.level === 1);
}

/** Non-heading, non-blank content exists below the title. */
function hasBody(content: string): boolean {
  return content.split("\n").some((line) => {
    const t = line.trim();
    return t.length > 0 && !HEADING_RE.test(line);
  });
}

function checkMdNarrative(name: string, content: string): string[] {
  const violations: string[] = [];
  const headings = parseHeadings(content);
  if (!hasH1(headings)) violations.push(`${name} has no H1 title`);
  if (!hasBody(content)) violations.push(`${name} has an empty body (title only)`);
  return violations;
}

function checkMdSections(name: string, content: string, sections: RequiredSection[]): string[] {
  const violations: string[] = [];
  const headings = parseHeadings(content);
  if (!hasH1(headings)) violations.push(`${name} has no H1 title`);
  const headingText = headings.map((h) => h.text.toLowerCase());
  for (const section of sections) {
    if (!headingText.some((t) => t.includes(section.match))) {
      violations.push(`${name} missing required section: ${section.label}`);
    }
  }
  return violations;
}

// A rendered Beck list item, e.g. "- [ ] T1: rejects an empty title  (AC1.4)".
const TEST_ITEM_RE = /^\s*[-*]\s*\[[ xX]?\]\s*T\d/;
const AC_REF_RE = /\bAC\s*\d/i;

function checkTestListMd(content: string): string[] {
  const violations: string[] = [];
  const headings = parseHeadings(content);
  if (!hasH1(headings)) violations.push("test-list.md has no H1 title");
  if (!/ordered for\s*:/i.test(content)) {
    violations.push('test-list.md missing "Ordered for:" ordering rationale');
  }
  if (!headings.some((h) => h.text.toLowerCase().includes("deferred"))) {
    violations.push("test-list.md missing required section: Deferred / skipped");
  }
  for (const line of content.split("\n")) {
    if (TEST_ITEM_RE.test(line) && !AC_REF_RE.test(line)) {
      violations.push(`test-list.md has a test item with no AC reference (orphan): ${line.trim()}`);
    }
  }
  return violations;
}

// ─── NFR coverage (cross-artifact: nfrs.md Required ids vs architecture.json) ───

/** One list item under nfrs.md's `## Required` section. */
export interface RequiredNfr {
  /** The R<n> id, or null when the item has no parseable id. */
  id: string | null;
  /** The requirement text (id stripped). */
  text: string;
}

const REQUIRED_NFR_ITEM_RE = /^\s*[-*]\s+\*{0,2}(R\d+)\*{0,2}\s*[:.)-]?\s*(.*)$/;
const PLAIN_LIST_ITEM_RE = /^\s*[-*]\s+(.*\S)\s*$/;

/**
 * Extract the list items under nfrs.md's `## Required` section. Each Required
 * NFR should carry a stable `R<n>` id so the Architect can reference it from
 * architecture.json via brief_ref. Items without an id are returned with
 * id=null so the coverage check can flag them (untrackable).
 */
export function parseRequiredNfrs(nfrsMd: string): RequiredNfr[] {
  const lines = nfrsMd.split("\n");
  const out: RequiredNfr[] = [];
  let inRequired = false;
  // Indent of the last Required item, so a plain bullet indented DEEPER is read as a sub-point of
  // that item (R3's own clauses), not as a separate, id-less requirement.
  let itemIndent: number | null = null;
  const indentOf = (l: string): number => l.length - l.trimStart().length;
  for (const line of lines) {
    const h = HEADING_RE.exec(line);
    if (h) {
      // Enter on a heading whose text is exactly/starts-with "required";
      // any subsequent heading ends the section.
      inRequired = h[2].trim().toLowerCase().startsWith("required");
      itemIndent = null;
      continue;
    }
    if (!inRequired) continue;
    const withId = REQUIRED_NFR_ITEM_RE.exec(line);
    if (withId) {
      out.push({ id: withId[1], text: withId[2].trim() });
      itemIndent = indentOf(line);
      continue;
    }
    const plain = PLAIN_LIST_ITEM_RE.exec(line);
    if (!plain) continue;
    if (itemIndent !== null && indentOf(line) > itemIndent) continue;
    out.push({ id: null, text: plain[1].trim() });
    itemIndent = indentOf(line);
  }
  return out;
}

/**
 * Cross-artifact coverage check: every Required NFR in nfrs.md must be carried
 * into architecture.json via a matching `brief_ref` on one of its nfrs[]. A
 * Required item with no id (untrackable) or with no matching brief_ref is a
 * violation, so a non-covered HIL requirement HARD-BLOCKS the architecture gate
 * (the Human Proxy will not approve it). architecture.json that is absent or
 * invalid JSON is itself reported (the architect produced nothing to cover with).
 */
export function checkNfrCoverage(
  nfrsMd: string,
  architectureJson: string,
  /** PER-FEATURE RELEVANCE: brief ids a SIBLING feature in the same project
   *  already covers. A project-wide Required NFR need only be realized by the
   *  feature(s) that TOUCH it, so a feature that does not implement a concern is
   *  not forced to manufacture nominal coverage – it passes when a sibling covers
   *  it. Empty/omitted preserves the original single-feature strictness. */
  otherFeatureBriefRefs: ReadonlySet<string> = new Set(),
): ConformanceResult {
  const required = parseRequiredNfrs(nfrsMd);
  if (required.length === 0) return { ok: true }; // no Required NFRs to cover

  let parsed: { nfrs?: Array<{ brief_ref?: string }>; nfr_out_of_scope?: Array<{ ref?: string }> };
  try {
    parsed = JSON.parse(architectureJson);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    return { ok: false, violations: [`architecture.json is not valid JSON: ${cause}`] };
  }
  const briefRefs = new Set(
    (parsed.nfrs ?? []).map((n) => n.brief_ref).filter((r): r is string => typeof r === "string" && r.length > 0),
  );
  // This feature may EXPLICITLY scope a project NFR out (it touches no code the
  // NFR governs), an honest "not my concern, upheld elsewhere" declaration the
  // gate accepts rather than forcing nominal coverage.
  const scopedOut = new Set(
    (parsed.nfr_out_of_scope ?? []).map((s) => s.ref).filter((r): r is string => typeof r === "string" && r.length > 0),
  );

  const violations: string[] = [];
  for (const item of required) {
    if (item.id === null) {
      const preview = item.text.length > 50 ? `${item.text.slice(0, 50)}...` : item.text;
      violations.push(`nfrs.md Required item has no R<n> id (cannot be coverage-tracked): "${preview}"`);
      continue;
    }
    const covered = briefRefs.has(item.id) || otherFeatureBriefRefs.has(item.id) || scopedOut.has(item.id);
    if (!covered) {
      violations.push(
        `Required NFR ${item.id} from nfrs.md is not covered by this feature, any sibling feature, or an ` +
          `explicit nfr_out_of_scope declaration (no matching brief_ref)`,
      );
    }
  }
  return finalize(violations);
}

/** Collect the brief_refs covered by EVERY feature's architecture.json under the
 *  project (for the per-feature-relevance NFR check: a Required NFR satisfied by
 *  any one feature counts as covered project-wide). Best-effort: unreadable /
 *  invalid architecture.json files contribute nothing. */
export function projectBriefRefs(consortDir: string): Set<string> {
  const refs = new Set<string>();
  const fdir = featuresDirOf(consortDir);
  if (!existsSync(fdir)) return refs;
  for (const feature of readdirSync(fdir)) {
    const archPath = join(fdir, feature, "architecture.json");
    if (!existsSync(archPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(archPath, "utf8")) as { nfrs?: Array<{ brief_ref?: string }> };
      for (const n of parsed.nfrs ?? []) {
        if (typeof n.brief_ref === "string" && n.brief_ref.length > 0) refs.add(n.brief_ref);
      }
    } catch {
      /* best-effort: skip an unreadable/invalid feature architecture */
    }
  }
  return refs;
}

/**
 * Evidence-bound `service_backed` determination: the layering + fitness guards
 * all key off the architect's self-declared `service_backed` flag, so an architect
 * that omits it (or sets false) on a feature that demonstrably persists data
 * silently exempts the whole feature from layering enforcement – the defect that
 * let a data-persisting bug tracker ship with HTML in a fat controller. This
 * cross-checks the declaration against the architect's OWN structured evidence:
 * a feature that is not `service_backed: true` while it shows persistence
 * evidence (an `Infra`-layer AC, or an NFR about migrations/schema/storage) is a
 * contradiction and HARD-BLOCKS the gate. `service_backed: true` owns it (no
 * contradiction); a genuinely trivial feature with no such evidence is exempt.
 * Evidence is passed in (the gate gathers AC layers + NFR text) so the check
 * stays pure. Absent `service_backed` is treated as not-true (omission is not an
 * escape hatch).
 */
const PERSISTENCE_EVIDENCE_RE =
  /\b(migrat\w*|schema|persist\w*|stored|store|tables?|database|repositor\w*|\bORM\b)\b/i;

export function checkServiceBackedDeclaration(
  architectureJson: string,
  evidence: { acLayers?: string[]; nfrsText?: string[] },
): ConformanceResult {
  let parsed: { service_backed?: boolean; persistence_invariants?: Array<{ id?: string }> };
  try {
    parsed = JSON.parse(architectureJson);
  } catch (err) {
    return { ok: false, violations: [`architecture.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const infraAc = (evidence.acLayers ?? []).some((l) => l === "Infra");
  const persistNfr = (evidence.nfrsText ?? []).some((t) => PERSISTENCE_EVIDENCE_RE.test(t));
  const why = [
    infraAc ? "an AC is tagged layer:Infra (a data-store contract)" : "",
    persistNfr ? "an NFR references persistence (migration/schema/storage)" : "",
  ].filter(Boolean).join(" and ");

  if (parsed.service_backed === true) {
    // Declared service-backed; layering checks take over. But a service does NOT
    // always mean a database: persistence is tracked by persistence_invariants
    // (the source of truth for "has a DB"), not by service_backed. So the DB
    // gates (checkDbDesign / checkPersistenceCoverage) exempt a service that
    // declares none. The safety net against a feature that REALLY persists
    // slipping through with no invariants lives HERE: persistence evidence
    // (an Infra AC / a storage NFR) while persistence_invariants is empty is the
    // contradiction – force the invariants so the schema gets tested.
    if (!infraAc && !persistNfr) return { ok: true }; // a non-persisting service: fine
    const hasInvariants = (parsed.persistence_invariants ?? []).some((i) => i && typeof i.id === "string" && i.id.length > 0);
    if (hasInvariants) return { ok: true }; // a real DB feature, properly declared
    return {
      ok: false,
      violations: [
        `architecture.json is service_backed and shows persistence evidence (${why}) but declares NO persistence_invariants[]; ` +
          `a feature that persists data must name its DB-level guarantees (unique/FK/CHECK/NOT NULL/transactional/migration-reversible) ` +
          `so the schema gets a real-branch test, OR remove the misleading persistence signal if this service does not actually persist`,
      ],
    };
  }
  if (!infraAc && !persistNfr) return { ok: true }; // no persistence evidence; a trivial feature may omit/false
  return {
    ok: false,
    violations: [
      `architecture.json is not service_backed but shows persistence evidence (${why}); ` +
        `set service_backed:true + declare boundary/service/repository layers (a data-persisting feature MUST be layered), ` +
        `or remove the misleading signal if the feature is genuinely trivial`,
    ],
  };
}

/**
 * E2E-layer PRESENCE (closes the "a UI feature designed as all-backend" escape).
 * `checkE2ECoverage` only bites once an AC is tagged `layer:"E2E"`, so a design lane
 * that mis-classifies EVERY client-facing AC as `API`/`Infra` yields a feature with ZERO
 * E2E ACs and satisfies the coverage guard vacuously – exactly how the actor-less pick
 * form shipped (a whole feature of client behavior, not one E2E AC, so the client<->
 * server contract was never verified end to end, TWICE: the design lane flattened even a
 * rewritten "operator submits the form in the browser" premise into a backend
 * "the pick is saved" API AC). This cross-checks TWO signals that the feature is
 * client-facing against the AC-layer evidence:
 *   1. the architect's own structural declaration – a `boundary` layer with `renders_via`
 *      (`react`/`jinja2`) means the feature renders a UI; and
 *   2. the architect-INDEPENDENT project signal – the project is a React UI track
 *      (`uiReact`) AND the feature exposes an `API`-layer AC (an endpoint the SPA
 *      consumes). Signal 2 matters because the SAME mis-classification that drops the
 *      E2E tags can also drop `renders_via` (an architect that thinks the feature is
 *      backend declares a plain API boundary), so keying only on the architect's own
 *      declaration lets the failure dodge the net.
 * Given either signal, the feature MUST carry >=1 `layer:"E2E"` AC (a genuine client<->
 * server round-trip's only real verification is a Playwright e2e). Mirrors
 * `checkServiceBackedDeclaration` (a structural declaration cross-checked against
 * evidence, not prose the architect can silently override). Null when the feature is
 * not client-facing, or already has an E2E AC. The CALLER enforces this only once every
 * declared story is designed (a partially-designed feature may not have reached its
 * client-facing story yet), the same way the streaming design lane defers other
 * feature-wide checks.
 */
export function checkE2eLayerPresent(
  architectureJson: string,
  evidence: { acLayers?: string[]; uiReact?: boolean },
): ConformanceResult {
  let parsed: { layers?: Array<{ role?: string; renders_via?: unknown }> };
  try {
    parsed = JSON.parse(architectureJson);
  } catch (err) {
    return { ok: false, violations: [`architecture.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const acLayers = evidence.acLayers ?? [];
  const declaresRenderingBoundary = (parsed.layers ?? []).some(
    (l) => l.role === "boundary" && typeof l.renders_via === "string" && l.renders_via.length > 0,
  );
  // Signal 2: a React UI-track project's feature that exposes an endpoint the SPA calls.
  const reactFeatureWithApi = evidence.uiReact === true && acLayers.includes("API");
  const clientFacing = declaresRenderingBoundary || reactFeatureWithApi;
  if (!clientFacing) return { ok: true }; // an API/CLI/Infra feature renders no UI to verify end to end
  if (acLayers.includes("E2E")) return { ok: true };
  const why = declaresRenderingBoundary
    ? `declares a UI-rendering boundary (renders_via)`
    : `is a React UI-track project exposing an API-layer AC (an endpoint the client consumes)`;
  return {
    ok: false,
    violations: [
      `the feature ${why} but NO acceptance criterion is tagged layer:"E2E"; a feature that renders a UI has at least one ` +
        `client<->server contract (a form submit, an inline validation rejection, a success/empty state) whose ONLY real ` +
        `verification is a browser Playwright e2e against the live API – tag that AC layer:"E2E" (a narrower component test ` +
        `exercises one screen, not the full user journey the E2E layer verifies). NOTE: an outcome phrased as ` +
        `"record WHO performed the action" or "the pick is saved", when the operator enters their name on a form with no auth, IS ` +
        `a client form submission (layer:"E2E") – do not flatten it into a backend "API" AC. If the endpoint is genuinely not ` +
        `consumed by any client, reconsider – that is unusual for a UI-track feature.`,
    ],
  };
}

/**
 * Layering declared (FEIP layered-build enforcement): a feature the architect
 * marked `service_backed: true` MUST declare a boundary + service + repository in
 * `architecture.json.layers` (layered architecture: boundary -> service ->
 * repository -> ORM). A service-backed feature with no/partial layers HARD-BLOCKS
 * Gate 2, so the build cannot produce a fat controller unchecked. A feature that
 * is not service_backed is exempt (the YAGNI guard). Absent/invalid architecture
 * is reported elsewhere.
 */
export function checkLayeringDeclared(architectureJson: string): ConformanceResult {
  let parsed: { service_backed?: boolean; layers?: Array<{ role?: string }> };
  try {
    parsed = JSON.parse(architectureJson);
  } catch (err) {
    return { ok: false, violations: [`architecture.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (parsed.service_backed !== true) return { ok: true };
  const roles = new Set(
    (parsed.layers ?? []).map((l) => l.role).filter((r): r is string => typeof r === "string"),
  );
  const missing = ["boundary", "service", "repository"].filter((r) => !roles.has(r));
  if (missing.length) {
    return {
      ok: false,
      violations: [
        `service_backed feature must declare layers [${missing.join(", ")}] in architecture.json ` +
          `(layered architecture: boundary -> service -> repository -> ORM; the boundary never touches the DB session)`,
      ],
    };
  }
  return { ok: true };
}

/**
 * Fitness coverage (FEIP layered-build enforcement): a service-backed / layered
 * feature MUST have >=1 `kind:"fitness"` item in its test-list (the architectural
 * constraint gets a fitness test, per test-strategy.md), or Gate 3 HARD-BLOCKS.
 * Scoped to service_backed/layered features only (NFR coverage is already enforced
 * separately by checkNfrCoverage), so a trivial feature is exempt.
 */
export function checkFitnessCoverage(testListJson: string, architectureJson: string): ConformanceResult {
  let arch: { service_backed?: boolean; layers?: unknown[] };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  const declaresConstraint = arch.service_backed === true || (Array.isArray(arch.layers) && arch.layers.length > 0);
  if (!declaresConstraint) return { ok: true };
  let tl: { items?: Array<{ kind?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const hasFitness = (tl.items ?? []).some((i) => i.kind === "fitness");
  if (!hasFitness) {
    return {
      ok: false,
      violations: [
        `architecture is service-backed/layered but the test-list has no kind:"fitness" item ` +
          `(a service-backed feature needs a fitness test for its gate-uncovered constraints, e.g. a ` +
          `real-branch persistence-invariant test or config-in-env; the inward-deps/ORM-containment ` +
          `layering contract is defended by the consort-layering-clean gate, not a test item; see test-strategy.md)`,
      ],
    };
  }
  return { ok: true };
}

/**
 * E2E coverage (the client<->server CONTRACT): an AC whose acceptance is the CLIENT rendering an
 * outcome DERIVED FROM A REAL SERVER RESPONSE – a validation rejection shown inline, a success
 * confirmation, an error state from a failed request – is a client<->server contract, tagged
 * `layer:"E2E"`, and MUST be covered by a REAL end-to-end test: a Playwright spec (scenario_file
 * under an `e2e/` path, e.g. `client/tests/e2e/…`) that drives the deployed app against the live
 * API. A narrower component test is NOT sufficient for an E2E AC – it exercises one screen, not the
 * full user journey (component tests are real-DB too, so the bar is SCOPE, not mock-vs-real). The
 * recurring S2/S3 inline-error defect shows why the full journey matters: a component test that
 * covered only the form render missed that the real backend's `{detail: {quantity: …}}` envelope
 * rendered nothing end-to-end. Makes
 * test-strategy.md's long-standing E2E rule a DETERMINISTIC gate (it was prose the supervisor was
 * asked to "catch"). For each `layer:"E2E"` AC id, the assembled test-list must hold >=1 item whose
 * `scenario_file` is under an `e2e/` path. Empty `e2eAcIds` (no E2E-layer AC) is vacuously ok.
 */
export function checkE2ECoverage(testListJson: string, e2eAcIds: string[]): ConformanceResult {
  if (e2eAcIds.length === 0) return { ok: true };
  let tl: { items?: Array<{ ac_id?: string; kind?: string; scenario_file?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const items = tl.items ?? [];
  const isE2e = (sf?: string): boolean => typeof sf === "string" && /(^|\/)e2e\//.test(sf);
  const violations: string[] = [];
  for (const acId of e2eAcIds) {
    const forAc = items.filter((i) => i.ac_id === acId);
    if (forAc.some((i) => isE2e(i.scenario_file))) continue;
    const how = forAc.length
      ? `covered only by ${forAc.map((i) => i.scenario_file ?? `kind:${i.kind ?? "?"}`).join(", ")}`
      : "has no covering test";
    violations.push(
      `E2E-layer AC ${acId} ${how} – a narrower component test (one screen) is not the full user journey an E2E AC ` +
        `verifies; the bar is SCOPE, not mock-vs-real (component tests are real-DB too). Add a real browser Playwright ` +
        `e2e (scenario_file under client/tests/e2e/) that drives the deployed app against the live API`,
    );
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * A REAL-BROWSER navigation assertion must not live in the jsdom/Vitest COMPONENT
 * harness, where it is born-vacuous. A test item whose `scenario_file` is a component
 * test (`…/*.test.ts(x)`, NOT an `e2e/*.spec.ts`) but whose `description` asserts a
 * property that only a real browser exhibits — a full-page reload / hard navigation /
 * `page.url()` / `window.location` — cannot turn RED on a broken app: jsdom never
 * reloads or navigates for real, so the assertion trivially passes regardless of the
 * implementation (the stockflow-3-100 T19 defect: "no full-page reload occurs during
 * any transition" placed in `client/tests/pages/App.routing.test.tsx`). Such an item
 * belongs in a Playwright e2e spec. Deterministic from the test-list alone; the reflect
 * gate caught it as an LLM backstop — this flags it one step earlier, at authoring.
 */
export function checkJsdomBrowserAssertion(testListJson: string): ConformanceResult {
  let tl: { items?: Array<{ id?: string; description?: string; scenario_file?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  // A jsdom/Vitest component test: a `.test.ts(x)` scenario_file NOT under an e2e/ path
  // (Playwright specs are `.spec.ts` under e2e/ and run in a real browser).
  const isJsdomComponentTest = (sf?: string): boolean =>
    typeof sf === "string" && /\.test\.(ts|tsx)$/.test(sf) && !/(^|\/)e2e\//.test(sf);
  // Properties only a REAL browser exhibits (vacuous in jsdom). `reload` is the
  // strongest single signal — a component test asserting about reloads is confused by
  // definition. Kept tight (no bare "navigation", which matches a nav-menu render).
  const browserOnly =
    /full[-\s]?page\s+reload|\breload(s|ing|ed)?\b|without\s+(a\s+)?reload|page\.url\(|window\.location|hard\s+navigation|browser\s+(back|forward|history)/i;
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    if (isJsdomComponentTest(it.scenario_file) && browserOnly.test(it.description ?? "")) {
      violations.push(
        `test item ${it.id ?? "?"} asserts a REAL-BROWSER navigation property ("${(it.description ?? "").slice(0, 90)}…") ` +
          `but its scenario_file is the jsdom/Vitest component harness (${it.scenario_file}), where reloads/navigation never ` +
          `occur — so the assertion is vacuous and cannot turn RED on a broken app. Author it as a Playwright e2e spec ` +
          `(scenario_file under client/tests/e2e/…spec.ts) and assert navigation state via page.url() / rendered content in a real browser`,
      );
      if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * NO-MOCK at authoring. The strategist's own brief says "Mocks never for the database" and a `component`
 * test "lets its real /api calls hit the real backend — never a mock", yet a test-list DESCRIPTION can
 * still PRESCRIBE one (the live defect: T4 "CountForm rendered … (fetch mocked at /api/counts/variance …)").
 * The driver then either ships that mock, or the navigator's build-time component-test-mock smell strips
 * it — leaving the test-list DESCRIPTION STALE, still saying "mocked" for a test that was implemented
 * REAL. This flags the prescription at the test_list gate so the strategist re-authors a BEHAVIORAL,
 * real-backend description BEFORE any code is written — so description and implementation agree from the
 * start and never drift. Deterministic from the test-list alone; mirrors checkJsdomBrowserAssertion
 * (catches at authoring what the build-time smell / reflect lap caught later). A description that NEGATES
 * mocking ("never a mock", "no stub", "real, not mocked") is fine — only a PRESCRIPTION is a violation.
 */
export function checkMockPrescription(testListJson: string): ConformanceResult {
  let tl: { items?: Array<{ id?: string; description?: string; ac_id?: string; kind?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const prescribesMock = /\bmock(s|ed|ing)?\b|\bstub(s|bed|bing)?\b/i;
  // A negation within ~30 chars BEFORE the mock/stub word ("never a mock", "no stub", "real, not mocked").
  const negatesMock = /\b(no|not|never|without|real)\b[^.]{0,30}\b(mock|stub)/i;
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    const d = it.description ?? "";
    if (prescribesMock.test(d) && !negatesMock.test(d)) {
      violations.push(
        `test item ${it.id ?? "?"} PRESCRIBES a mock/stub in its description ("${d.slice(0, 90)}…") — the no-mock policy ` +
          `requires behavior/client/component tests to hit the REAL backend against the paired-branch DB. Re-author a ` +
          `BEHAVIORAL description (assert the observable outcome; the test's /api calls hit the real service), never a ` +
          `mocked/stubbed endpoint. (Only a pure client-unit test of the fetch wrapper itself may mock — that is NOT a test-list item.)`,
      );
      if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * DESCRIPTION-level whole-table-aggregate (the F6/S1 T12 class). The code-level
 * `whole-table-aggregate` detector (test-smell-clean.ts) catches `COUNT(*)` in a
 * scenario file at GREEN; this catches the SAME aggregate-isolation defect one step
 * earlier, in the test-list DESCRIPTION at design time, so it never costs an LLM
 * reflect lap. A test-list item whose description asserts an ABSOLUTE whole-table
 * count/total of rows (e.g. "returns exactly the count of rows with NULL
 * batch_number") with NO own-row scoping (seed/marker/unique key) and NO delta
 * (before/after subtraction) passes on the isolated experiment branch and fails once
 * other stories' rows share the DB. The fix (same as the code rule): scope BOTH the
 * seed and the assertion to the test's own rows, or assert a delta — never an
 * absolute whole-table total. A generic column filter (WHERE …NULL) does NOT exempt:
 * it is still whole-table, not scoped to the rows THIS test seeded.
 */
export function checkTestlistWholeTableAggregate(testListJson: string): ConformanceResult {
  let tl: { items?: Array<{ id?: string; description?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  // An absolute whole-table count/total assertion (kept tight: an explicit
  // "count/number/total of rows" or "COUNT(*)" — NOT a bare "N rows" render/empty-state).
  const wholeTableCount =
    /\bcount\s*\(\s*\*\s*\)|\b(?:count|number|total|tally)\s+of\s+(?:all\s+)?(?:the\s+)?rows\b|\brow\s+count\b|\btotal\s+(?:number\s+of\s+)?rows\b|\breturns?\s+(?:exactly\s+)?the\s+count\b/i;
  // Own-row scoping or a delta assertion exempts it (the aggregate-isolation escape).
  // NOTE: deliberately NOT exempting on a bare WHERE/filter — a column predicate is
  // still whole-table, not scoped to the rows THIS test seeded.
  const scopedOrDelta =
    /\bseed(?:s|ed|ing)?\b|\bdelta\b|\bbefore\b.*\bafter\b|\bafter\b.*\bbefore\b|count_before|count_after|probe_before|\bsubtract|\bminus\b|\bits own rows\b|\bthe (?:test'?s?|rows? it) (?:own|seed)|\bscoped to\b|\bmarker\b|\buuid\b|\bunique (?:sku|key)\b|\bper-test\b/i;
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    const desc = it.description ?? "";
    if (wholeTableCount.test(desc) && !scopedOrDelta.test(desc)) {
      violations.push(
        `test item ${it.id ?? "?"} asserts an ABSOLUTE whole-table aggregate ("${desc.slice(0, 90)}…") with no own-row ` +
          `scoping and no delta — it passes on the isolated experiment branch but FAILS once other stories' rows share the DB ` +
          `(the aggregate-isolation rule: own the state). Scope BOTH the seed AND the assertion to the test's own rows ` +
          `(filter by the test's SKUs / a marker column), or assert a DELTA (count_after - count_before == seeded), never an absolute whole-table total`,
      );
      if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/** Normalize an `/api/...` endpoint token to `{ path, keys }`, collapsing a concrete id segment (one
 *  containing a digit, or a `{placeholder}`) to `{param}` so `/api/skus/SKU-100` and `/api/skus/{sku}`
 *  compare equal, and reducing the query to its KEY set (values dropped). Lowercased. */
function normalizeEndpoint(tok: string): { path: string; keys: Set<string> } {
  const [rawPath, rawQuery = ""] = tok.toLowerCase().split("?");
  const path = rawPath
    .split("/")
    .map((s) => (s !== "" && (/\d/.test(s) || /^\{.*\}$/.test(s)) ? "{param}" : s))
    .join("/")
    .replace(/\/+$/, "");
  const keys = new Set<string>();
  for (const kv of rawQuery.split("&")) {
    const k = kv.split("=")[0]?.trim();
    if (k) keys.add(k);
  }
  return { path, keys };
}

const API_ENDPOINT_RE = /\/api\/[A-Za-z0-9_{}/-]+(?:\?[A-Za-z0-9_=&{}%<>-]*)?/g;

/** Every `/api/...` endpoint token in a blob of text (architecture.json / spec / ACs / a test
 *  description). Used by the caller to assemble the declared API surface for checkTestlistEndpointCoherence. */
export function extractApiEndpoints(text: string): string[] {
  return text.match(API_ENDPOINT_RE) ?? [];
}

/**
 * endpoint-coherence, at the test-LIST (design) layer — the pre-reflect complement to the LLM reflect
 * critic (Fix A). An architecture revise can MOVE a read to a dedicated endpoint (e.g. SKU-detail from
 * `GET /api/stock?sku=` to `GET /api/skus/{sku}`), but an architecture revise PRESERVES the test-list
 * (status/revise.ts), so a test that still asserts the OLD endpoint drifts. The deterministic gate was
 * designed to re-catch exactly this (see status/revise.ts), but had no endpoint check — so the drift
 * fell through to the LLM reflect (non-deterministic, and it then tripped the revise stall-guard).
 *
 * `declaredEndpoints` is every `/api/...` token the architecture/spec/ACs declare (the authoritative API
 * surface). CONSERVATIVE + FAIL-OPEN: flags a behavior/client test's asserted endpoint only when (a) its
 * PATH is not in the declared surface at all, or (b) a query KEY is undeclared for that path AND that
 * key names a resource with its OWN dedicated declared endpoint (`/api/<key>s/{param}`) — the "moved to a
 * dedicated endpoint" drift. A query key with no dedicated endpoint (page/limit/location/…) never flags,
 * and an empty declared surface (nothing to validate against) is vacuously OK — so a prose phrasing that
 * omits the literal token can never false-halt.
 */
export function checkTestlistEndpointCoherence(testListJson: string, declaredEndpoints: string[]): ConformanceResult {
  let tl: { items?: Array<{ id?: string; ac_id?: string; description?: string; kind?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  // Build the declared surface: paths, the query-keys declared per path, and the "dedicated resource"
  // segments (a segment immediately before a `{param}`, e.g. `skus` in `/api/skus/{param}`).
  const declaredPaths = new Set<string>();
  const keysByPath = new Map<string, Set<string>>();
  const resourceSegs = new Set<string>();
  for (const d of declaredEndpoints) {
    const { path, keys } = normalizeEndpoint(d);
    if (!path.startsWith("/api/")) continue;
    declaredPaths.add(path);
    const set = keysByPath.get(path) ?? new Set<string>();
    for (const k of keys) set.add(k);
    keysByPath.set(path, set);
    const segs = path.split("/");
    for (let i = 0; i < segs.length - 1; i++) if (segs[i + 1] === "{param}" && segs[i]) resourceSegs.add(segs[i]);
  }
  if (declaredPaths.size === 0) return { ok: true }; // nothing to validate against → fail-open

  const violations: string[] = [];
  const acIds = new Set<string>();
  const declaredList = [...declaredPaths].sort().join(", ");
  for (const it of tl.items ?? []) {
    if (it.kind !== "behavior" && it.kind !== "client" && it.kind !== "component") continue; // only API/UI tests assert endpoints (component tests hit /api too)
    const desc = it.description ?? "";
    for (const tok of desc.match(API_ENDPOINT_RE) ?? []) {
      const { path, keys } = normalizeEndpoint(tok);
      if (!declaredPaths.has(path)) {
        violations.push(
          `test item ${it.id ?? "?"} asserts endpoint "${tok}" whose path is not in the architecture's ` +
            `declared API surface (declared: ${declaredList}). Re-target it to a declared endpoint.`,
        );
        if (typeof it.ac_id === "string") acIds.add(it.ac_id);
        break;
      }
      const declaredKeys = keysByPath.get(path) ?? new Set<string>();
      const drift = [...keys].find((k) => !declaredKeys.has(k) && (resourceSegs.has(k) || resourceSegs.has(`${k}s`)));
      if (drift) {
        violations.push(
          `test item ${it.id ?? "?"} queries "${tok}", but "${drift}" has a dedicated endpoint ` +
            `(/api/${drift}s/{${drift}}) — the architecture declares ${path} without it. Re-target to the dedicated ${drift} endpoint.`,
        );
        if (typeof it.ac_id === "string") acIds.add(it.ac_id);
        break;
      }
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * fixed-key-e2e, at the test-LIST (design) layer — the pre-reflect complement to the code-layer
 * `fixed-key-e2e` smell in architecture/test-smell-clean.ts (which scans the authored Playwright
 * spec body). An E2E spec that CREATES a record keyed on a HARDCODED business key (SKU/code/name)
 * collides on the shared feature branch — a prior run or a sibling story already holds that key, so
 * the second run hits a unique-violation (or asserts a stale duplicate) and the row goes perma-red
 * on a correct app, costing a reflect/assess lap. Caught here it is a scoped test-list revise instead.
 *
 * Scoped to a `client`-kind item whose AC is `E2E` (the Playwright surface, via acLayerById — the
 * SAME lookup checkClientKindLayerCoherence uses). KEPT TIGHT (positive-signal, like the whole-table
 * check, NOT absence-based): flag only when the description describes a CREATE/write flow AND names a
 * hardcoded key literal (>=2 letters + >=2 digits, e.g. SKU-100 — so location codes A1/B2 and HTTP
 * statuses 200/404 do NOT trip it) or an explicit "fixed/shared/same key" phrase, AND carries no
 * per-run uniqueness escape (uuid/randomUUID/unique/fresh/per-run). Reflect stays the backstop for a
 * cross-item shared-key case no single description reveals. Fail-open: no E2E client items ⇒ vacuous.
 */
const E2E_WRITE_FLOW = /\b(?:re)?fil(?:e|es|ed|ing)\b|\bcreat\w*|\badd(?:s|ed|ing)?\b|\bsubmit\w*|\bregister\w*|\bsave[sd]?\b|\binsert\w*/i;
const HARDCODED_KEY =
  /\b[A-Z]{2,}[-_]?\d{2,}\b|\b(?:fixed|hard-?coded|shared|the same)\s+(?:business\s+)?(?:key|sku|code|identity|identifier)\b/i;
const PER_RUN_UNIQUE = /\bper-run\b|\bunique\b|\buuid\b|\brandomuuid\b|\bfresh\b|\bgenerated\b|\bper-test\b/i;

/**
 * ONE source of truth for the fixed-key-e2e heuristic: a test-list description is a fixed-key E2E
 * create flow when it describes a CREATE/write flow AND names a hardcoded key literal (or an explicit
 * fixed/shared-key phrase) AND carries no per-run uniqueness escape. Shared by the pre-reflect gate
 * (checkTestlistFixedKeyE2e) and the fan-out client analyst's in-turn self-check (validateTestlistItems)
 * so both apply the identical tight, positive-signal rule — fix the heuristic in one place.
 * NOTE: the CALLER scopes to a `client`-kind item whose AC is `E2E`; this predicate reads description only.
 */
export function isFixedKeyE2eCreateFlow(description: string): boolean {
  return E2E_WRITE_FLOW.test(description) && HARDCODED_KEY.test(description) && !PER_RUN_UNIQUE.test(description);
}

export function checkTestlistFixedKeyE2e(testListJson: string, acLayerById: Record<string, string>): ConformanceResult {
  let tl: { items?: Array<{ id?: string; kind?: string; ac_id?: string; description?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    if (it.kind !== "client" || typeof it.ac_id !== "string") continue;
    if (acLayerById[it.ac_id] !== "E2E") continue; // only the Playwright E2E surface
    const desc = it.description ?? "";
    if (isFixedKeyE2eCreateFlow(desc)) {
      violations.push(
        `test item ${it.id ?? "?"} is an E2E create flow keyed on a HARDCODED business key ("${desc.slice(0, 90)}…") with ` +
          `no per-run uniqueness — the e2e verify runs against the SHARED feature branch, so a prior run or sibling story ` +
          `already holds that key and the second run hits a unique-violation (or asserts a stale duplicate), going perma-red ` +
          `on a correct app. Derive a per-run-unique key (e.g. 'SKU-' + crypto.randomUUID().slice(0,8)) and use that SAME ` +
          `value in both the create fill and the assertion locator, so each run owns its own row`,
      );
      acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/** An E2E description that relies on SPECIFIC rows it did not create: an imported/seeded history, any
 *  "seeded <thing>" (a seeded meeting, owner, person...), a "stable seeded" key, "no rows created". A
 *  "seeded DB"/"seeded database" whole-list assertion over whatever rows the API returns is not this. */
const E2E_AMBIENT_SEED_RE =
  /\b(seed[- ]history|stable seeded|(?<!\b(?:no|without|not|never) )seeded (?!db\b|database\b|through\b|via\b|by the test\b)[a-z][\w-]*|imported (?:seed|history|meeting|action|record|row|owner|person|people)s?|no rows created)\b/i;

/**
 * E2E ambient-seed — a Playwright E2E item that depends on pre-existing seeded/imported rows (located by a
 * "stable seeded key", "no rows created") instead of creating the rows it asserts. The verify database is
 * built from migrations and holds no imported history, so the test passes or fails on whatever rows other
 * tests left behind and dead-ends at the feature deploy (the action-tracker F1/S3 T49/T63/T64 class, four
 * runs in a row). Routes to the test-strategist (test_list gate) before any build.
 */
export function checkTestlistE2eAmbientSeed(testListJson: string, acLayerById: Record<string, string>): ConformanceResult {
  let tl: { items?: Array<{ id?: string; kind?: string; ac_id?: string; description?: string; scenario_file?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    if (it.kind !== "client") continue;
    const desc = it.description ?? "";
    const isE2e =
      (typeof it.ac_id === "string" && acLayerById[it.ac_id] === "E2E") || /\/e2e\//.test(it.scenario_file ?? "") || /\bplaywright\b/i.test(desc);
    if (!isE2e || !E2E_AMBIENT_SEED_RE.test(desc)) continue;
    violations.push(
      `test item ${it.id ?? "?"} is an E2E test that depends on pre-existing seeded/imported rows ("${desc.slice(0, 90)}…"). The ` +
        `verify database is built from migrations and holds no imported history, so the test cannot own its state and fails ` +
        `on a correct app. Create the rows it asserts through the served app's /api with a per-run-unique key; if the feature ` +
        `has no create endpoint for that data, cover the populated state in a component test (rows supplied as props) or an ` +
        `API/pytest test that seeds its own rows, and keep the E2E to what the app can create (the architect marks such an ` +
        `E2E-layer AC --e2e-exempt "<no create path>" so the component tests cover it)`,
    );
    if (typeof it.ac_id === "string") acIds.add(it.ac_id);
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * scenario_file coherence — a test item whose DESCRIPTION names a spec/test file DIFFERENT from its own
 * `scenario_file` is self-inconsistent: the Navigator (which authors the file at `scenario_file`) can't
 * tell which the item means. A deterministic pre-reflect catch for an authoring slip the LLM reflect
 * otherwise flags as a `reflect-testlist-defect` (observed live: T28 description named
 * `.../home-stock-table.spec.ts` while its scenario_file was `.../stock-table-rows.spec.ts`). TIGHT: only
 * compares tokens of the SAME file suffix as `scenario_file` (so a description mentioning an unrelated
 * `app/routes/...` path never trips it), by BASENAME (path-prefix differences are not a defect). Routes
 * to the test-strategist (test_list gate) — the item's author. Fail-open: no scenario_file / no same-suffix
 * token in the description ⇒ vacuous.
 */
export function checkTestlistScenarioFileCoherence(testListJson: string): ConformanceResult {
  let tl: { items?: Array<{ id?: string; ac_id?: string; description?: string; scenario_file?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const base = (p: string): string => p.split("/").pop() ?? p;
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    const sf = typeof it.scenario_file === "string" ? it.scenario_file : "";
    const desc = it.description ?? "";
    if (!sf) continue;
    const suffix = sf.match(/\.(?:spec|test)\.tsx?$|\.py$/)?.[0]; // the scenario_file's test-file suffix
    if (!suffix) continue; // scenario_file isn't a recognized test file → nothing to compare
    const tokenRe = new RegExp(`[\\w./-]+${suffix.replace(/\./g, "\\.")}`, "g"); // same-suffix path tokens in the description
    for (const tok of desc.match(tokenRe) ?? []) {
      if (base(tok) !== base(sf)) {
        violations.push(
          `test item ${it.id ?? "?"} description names "${tok}" but its scenario_file is "${sf}" — the Navigator cannot ` +
            `tell which file to author. Align the description's named spec file to scenario_file (or drop the stray path).`,
        );
        if (typeof it.ac_id === "string") acIds.add(it.ac_id);
        break; // one violation per item
      }
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * Persistence coverage (robust DB testing, not an ORM re-test): a service-backed
 * feature's architecture MUST declare its `persistence_invariants[]` (the DB-level
 * guarantees the SCHEMA enforces – a unique key, an FK/cascade, a NOT NULL/CHECK, a
 * transactional-atomicity boundary, migration up-then-down reversibility), and the
 * test-list MUST cover EVERY declared invariant with >=1 item referencing its
 * `invariant_id`. This ties DB test coverage to the schema's own contract rather
 * than a blunt "one integration test" quota: it forces a test that verifies the
 * MIGRATION actually realized each invariant against the real branch (model-vs-DB
 * drift the ORM cannot catch) + the repository honors it, not the ORM's generic
 * CRUD. Scoped to service_backed features (a trivial feature is exempt). A
 * service-backed feature that declares NO invariants is itself a gap (it persists
 * data, so it has at least one). Gate 3 hard-blocks.
 */
export function checkPersistenceCoverage(testListJson: string, architectureJson: string, dbDesignJson?: string): ConformanceResult {
  let arch: { service_backed?: boolean; persistence_invariants?: Array<{ id?: string; type?: string }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  if (arch.service_backed !== true) return { ok: true };
  const invariants = (arch.persistence_invariants ?? []).filter((i): i is { id: string; type?: string } => !!i && typeof i.id === "string" && i.id.length > 0);
  // A service does not always mean a database. No declared invariants => a
  // non-persisting service with nothing to cover, so coverage is vacuously ok.
  // The guard that a feature which really persists MUST declare invariants lives
  // in checkServiceBackedDeclaration (persistence evidence forces them).
  if (invariants.length === 0) return { ok: true };
  let tl: { items?: Array<{ invariant_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const covered = new Set((tl.items ?? []).map((i) => i.invariant_id).filter((x): x is string => typeof x === "string" && x.length > 0));
  // EXEMPT inherited SCHEMA-CONSTRAINT invariants. When db-design is supplied, a non-`transactional`
  // invariant (unique/not_null/foreign_key/check/cascade/migration_reversible) whose TABLE this feature
  // does NOT migrate (it has no schema_change, so invariantRealizingStory has no entry for it) is a
  // PRE-EXISTING constraint enforced + tested by the feature that CREATED the table — never re-tested
  // here. Re-declaring it (the recurring F5 case: PI1 F1-unique, PI4/PI5 F2 audit constraints, briefs
  // admitting "pre-existing, no new migration") must NOT demand a cover this feature cannot meaningfully
  // author → otherwise the design-complete gate dead-locks to HIL. `transactional` invariants stay
  // demanded (they are BEHAVIOR this feature's code implements, even on an inherited table). Omitting
  // db-design keeps the prior behavior (demand all) so no caller regresses until it threads it through.
  const realizing = dbDesignJson ? invariantRealizingStory(architectureJson, dbDesignJson) : null;
  const demanded = invariants.filter((i) => realizing === null || i.type === "transactional" || realizing.has(i.id));
  const uncovered = demanded.map((i) => i.id).filter((id) => !covered.has(id));
  if (uncovered.length > 0) {
    return {
      ok: false,
      violations: [
        `persistence_invariant(s) with no covering test-list item (invariant_id): ${uncovered.join(", ")} ` +
          `(each declared invariant needs >=1 test that verifies the migration realized it against the real branch – ` +
          `NOT a test of the ORM's generic round-trip; see test-strategy.md)`,
      ],
    };
  }
  return { ok: true };
}

/**
 * DESIGN-TIME SHAPE gate for `migration_reversible` invariants — the complement to
 * checkPersistenceCoverage (which only proves a covering item EXISTS, not that it is the right
 * shape). For every architecture persistence_invariant of type `migration_reversible`, at least
 * one of its covering test-list items (matched by `invariant_id`) MUST read as a ROUND-TRIP
 * (`isMigrationReversibilityDescription` — mentions a downgrade in a reversibility context).
 *
 * Why this is needed as its own check: `checkTestlistMigrationRevision` only inspects items that
 * ALREADY mention a downgrade (its `isMigrationReversibilityDescription` prefilter), so a
 * FORWARD-ONLY item ("Upgrading to the migration leaves rows unchanged" — no downgrade) is not even
 * recognised as a migration test and sails through design; the forward-only shape is then caught only
 * by the BUILD-TIME honest-GREEN `reversible-invariant-round-trip` smell, after the fork, where the
 * autonomous loop escalates/re-authors instead of self-correcting. Keying off the invariant TYPE
 * (deterministic, from architecture) rather than a keyword the item might omit closes that hole: a
 * forward-only covering item now fails the test_list/reflect gate and routes back to the test-strategist
 * BEFORE the build. (This is the F2/S3 PI8-audit-migration-reversible / PI9 class.)
 */
export function checkMigrationReversibleShape(testListJson: string, architectureJson: string): ConformanceResult {
  let arch: { service_backed?: boolean; persistence_invariants?: Array<{ id?: string; type?: string }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  if (arch.service_backed !== true) return { ok: true };
  const reversible = (arch.persistence_invariants ?? []).filter(
    (i) => i && typeof i.id === "string" && i.id.length > 0 && i.type === "migration_reversible",
  );
  if (reversible.length === 0) return { ok: true };
  let tl: { items?: Array<{ id?: string; invariant_id?: string; description?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const items = tl.items ?? [];
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const inv of reversible) {
    const covering = items.filter((it) => it.invariant_id === inv.id);
    // Presence is checkPersistenceCoverage's job; this grades the SHAPE of whatever covers it. If
    // nothing covers it yet, let the coverage check report that instead of double-flagging.
    if (covering.length === 0) continue;
    if (covering.some((it) => describesMigrationRoundTrip(it.description ?? ""))) continue;
    const ids = covering.map((it) => it.id ?? "?").join(", ");
    violations.push(
      `migration_reversible invariant ${inv.id} is covered only by FORWARD-ONLY test-list item(s) [${ids}] — none ` +
        `describes a downgrade round-trip. A migration_reversible invariant MUST be verified by a ROUND-TRIP: downgrade to ` +
        `the migration-under-test's OWN down_revision, then upgrade head, and assert reversibility (own-table → schema ` +
        `recreated; pre-existing table → seed before, rows unchanged after). A forward-only "seed then upgrade head" test ` +
        `does not exercise reversibility and is unsatisfiable on an already-migrated branch. Re-author the covering item ` +
        `as an explicit round-trip (carry @pytest.mark.migration), OR retag ${inv.id} onto the round-trip item that ` +
        `performs it. See navigator.md (case A/B) / test-strategy.md.`,
    );
    for (const it of covering) if (typeof it.ac_id === "string") acIds.add(it.ac_id);
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * DESIGN-TIME SHAPE gate for `transactional` invariants — the atomicity complement to
 * checkMigrationReversibleShape. `checkPersistenceCoverage` only proves a covering item EXISTS (is
 * tagged); it cannot tell a RIGHT-shaped test from a wrong one. A `transactional` invariant ("in one
 * service-owned transaction both writes land; if either fails NEITHER persists") MUST be verified by
 * forcing a mid-transaction failure and asserting neither write persists (the F2 `T19
 * test_adjust_rolls_back_when_transaction_fails` shape) — NOT by a migration downgrade/upgrade
 * round-trip. Without this gate a `transactional` invariant can be "covered" by a migration-survival
 * round-trip (the F5/PI1 repair false-green: `coverInvariant`'s author-fallback authors a round-trip
 * for ANY type, and nothing checked the shape). Keying off the invariant TYPE (deterministic) closes
 * that hole: a non-atomicity covering item now fails the gate and routes back to re-author the right shape.
 */
export function checkTransactionalShape(testListJson: string, architectureJson: string): ConformanceResult {
  let arch: { service_backed?: boolean; persistence_invariants?: Array<{ id?: string; type?: string }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  if (arch.service_backed !== true) return { ok: true };
  const transactional = (arch.persistence_invariants ?? []).filter(
    (i) => i && typeof i.id === "string" && i.id.length > 0 && i.type === "transactional",
  );
  if (transactional.length === 0) return { ok: true };
  let tl: { items?: Array<{ id?: string; invariant_id?: string; description?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const items = tl.items ?? [];
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const inv of transactional) {
    const covering = items.filter((it) => it.invariant_id === inv.id);
    // Presence is checkPersistenceCoverage's job; this grades the SHAPE of whatever covers it.
    if (covering.length === 0) continue;
    if (covering.some((it) => describesAtomicityRollback(it.description ?? ""))) continue;
    const ids = covering.map((it) => it.id ?? "?").join(", ");
    violations.push(
      `transactional invariant ${inv.id} is covered only by item(s) [${ids}] that do NOT describe an ATOMICITY/ROLLBACK ` +
        `test — a transactional invariant MUST be verified by FORCING a mid-transaction failure and asserting NEITHER write ` +
        `persists (e.g. patch the commit/second write to raise, then assert the row-update AND the audit row both rolled ` +
        `back — the F2 T19 shape), NOT a migration downgrade/upgrade round-trip. Re-author the covering item as an ` +
        `atomicity test, OR retag ${inv.id} onto the item that performs it. See test-strategy.md / navigator.md.`,
    );
    for (const it of covering) if (typeof it.ac_id === "string") acIds.add(it.ac_id);
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * STORY-SCOPED persistence-invariant coverage — the pre-reflect complement to the feature-wide
 * checkPersistenceCoverage (which only runs at the design-complete / deploy / feature-complete gates,
 * where an uncovered invariant is caught LATE and hard-escalates with no self-heal). For each
 * persistence_invariant THIS story OWNS (its id in `ownedInvariantIds`, derived by the caller), this
 * story's test-list MUST carry >=1 covering item (invariant_id === the invariant's id) of the correct
 * SHAPE for its type (transactional => atomicity/rollback; migration_reversible => downgrade
 * round-trip; other types => presence is enough). An owned-but-uncovered or mis-shaped invariant is a
 * reflect-testlist-defect the deterministic testlist-gate routes to the test-strategist via the
 * existing revise-route — self-healed at THIS story's design, before any build, with NO LLM lap.
 *
 * Story-scoped (not feature-wide here) on purpose: the pre-reflect gate runs per story, so it may only
 * flag an invariant THIS story is responsible for — flagging a sibling story's invariant would loop a
 * story to a dead end it cannot fix. Ownership (invariantOwnerStories in testlist-conformance.ts) is a
 * schema-change anchor when the feature migrates the invariant's table, else a write-path anchor (the
 * story whose test-list most references the table) for a pre-existing/unmigrated table — the F2
 * stock_records PI1/PI2 case where invariantRealizingStory yields no owner. An invariant with no
 * derivable owner is left for the feature-wide design-complete backstop.
 */
export function checkStoryPersistenceCoverage(
  storyTestListJson: string,
  architectureJson: string,
  ownedInvariantIds: readonly string[],
): ConformanceResult {
  if (ownedInvariantIds.length === 0) return { ok: true };
  const owned = new Set(ownedInvariantIds);
  let arch: { service_backed?: boolean; persistence_invariants?: Array<{ id?: string; type?: string; table?: string }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  if (arch.service_backed !== true) return { ok: true };
  const invariants = (arch.persistence_invariants ?? []).filter(
    (i): i is { id: string; type?: string; table?: string } =>
      !!i && typeof i.id === "string" && i.id.length > 0 && owned.has(i.id),
  );
  if (invariants.length === 0) return { ok: true };
  let tl: { items?: Array<{ id?: string; invariant_id?: string; description?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(storyTestListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const items = tl.items ?? [];
  const violations: string[] = [];
  const acIds = new Set<string>();
  const shapeOk = (type: string | undefined, desc: string): boolean =>
    type === "transactional"
      ? describesAtomicityRollback(desc)
      : type === "migration_reversible"
        ? describesMigrationRoundTrip(desc)
        : true;
  for (const inv of invariants) {
    const covering = items.filter((it) => it.invariant_id === inv.id);
    if (covering.length === 0) {
      violations.push(
        `persistence_invariant ${inv.id}${inv.table ? ` (${inv.type ?? "?"} on ${inv.table})` : ""} is realized by this story but ` +
          `has NO covering test-list item (invariant_id) in this story's list. Add a covering test — or TAG the existing test ` +
          `that already verifies it — with invariant_id=${inv.id}` +
          (inv.type === "transactional"
            ? ` (a transactional invariant needs an atomicity/rollback test: force a mid-transaction failure, assert NEITHER write persists)`
            : inv.type === "migration_reversible"
              ? ` (a migration_reversible invariant needs a downgrade→upgrade round-trip)`
              : ``) +
          `. See test-strategy.md.`,
      );
      continue;
    }
    if (!covering.some((it) => shapeOk(inv.type, it.description ?? ""))) {
      const ids = covering.map((it) => it.id ?? "?").join(", ");
      violations.push(
        `persistence_invariant ${inv.id} (${inv.type ?? "?"}) is covered only by wrong-shaped item(s) [${ids}] for its type — ` +
          (inv.type === "transactional"
            ? `it needs an ATOMICITY/ROLLBACK test (force a mid-transaction failure, assert neither write persists), not a migration round-trip`
            : `it needs a downgrade→upgrade ROUND-TRIP`) +
          `. Re-author the covering item for the right shape (or retag ${inv.id} onto the item that performs it). See test-strategy.md.`,
      );
      for (const it of covering) if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * Deterministic per-CLAUSE fitness coverage for an NFR declared in the ATOMIC
 * `fitness_functions` array form. For each nfrs[] entry that carries a non-empty
 * `fitness_functions` array (and an `id`), the test-list must hold at least as many
 * `fitness` items tagged with that NFR's `id` (via `nfr_id`) as the array has
 * clauses — one test per atomic obligation. This is the structural teeth for #4:
 * it fires ONLY for NFRs on the array form (a compound singular `fitness_function`
 * is untouched, so it is fully back-compatible), and it needs NO natural-language
 * "is this compound?" heuristic - the architect declares the clauses as discrete
 * data and the count is mechanical. It stops a multi-part NFR being surfaced
 * ONE-uncovered-clause-per-lap by the reflect (the piecemeal thrash), because a
 * missing clause is a mechanical shortfall here, before the reflect ever runs.
 */
/** A fitness_functions entry: a bare string (prose; nfr_id-credited) or an object
 *  with an optional realizing-AC anchor (per-clause, ac-aware credited). */
type FitnessClause = string | { clause?: string; realized_by?: string[] };
/** The realizing-AC anchor of a clause, or [] for a bare string / no anchor. */
function clauseRealizedBy(c: FitnessClause): string[] {
  return typeof c === "object" && c !== null && Array.isArray(c.realized_by)
    ? c.realized_by.filter((a) => typeof a === "string" && a.length > 0)
    : [];
}

export function checkFitnessClauseCoverage(
  testListJson: string,
  architectureJson: string,
  opts: { onlyStory?: string } = {},
): ConformanceResult {
  let arch: { nfrs?: Array<{ id?: string; fitness_functions?: unknown; tier?: string; applies_to?: string }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  // Non-platform NFRs that use the atomic array form (a platform NFR is defended
  // once, excluded — the shipped tiering behavior, preserved). Story-scoped mode
  // (onlyStory set) keeps only this story's own NFRs so the pre-reflect per-story
  // suite never false-flags a feature-level or sibling-story NFR.
  const atomic = (arch.nfrs ?? [])
    .filter(
      (n) =>
        n &&
        typeof n.id === "string" &&
        n.id.length > 0 &&
        Array.isArray(n.fitness_functions) &&
        n.tier !== "platform" &&
        (opts.onlyStory === undefined || n.applies_to === opts.onlyStory),
    )
    .map((n) => ({
      id: n.id as string,
      clauses: (n.fitness_functions as FitnessClause[]).filter((c) => (typeof c === "string" ? c.trim().length > 0 : typeof c?.clause === "string")),
    }))
    .filter((n) => n.clauses.length > 0);
  if (atomic.length === 0) return { ok: true };
  let tl: { items?: Array<{ kind?: string; nfr_id?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const items = tl.items ?? [];
  const allAcIds = new Set(items.map((it) => it.ac_id).filter((a): a is string => typeof a === "string"));
  const violations: string[] = [];
  for (const nfr of atomic) {
    const nfrItems = items.filter((it) => it.nfr_id === nfr.id);
    // Object-clauses with a realizing-AC anchor: credited PER-CLAUSE by a test whose
    // ac_id realizes it (NOT a bare nfr_id match a mis-tag could satisfy). Demanded
    // only when a realizing AC is present in THIS test-list (else the story that owns
    // it is not being gated here — deferred; a truly-orphaned clause is checkNfrClauseScope's).
    const acClauses = nfr.clauses.filter((c) => clauseRealizedBy(c).length > 0);
    const anchoredAcs = new Set(acClauses.flatMap((c) => clauseRealizedBy(c)));
    for (const c of acClauses) {
      const rb = clauseRealizedBy(c);
      const demanded = rb.some((a) => allAcIds.has(a));
      if (!demanded) continue;
      const covered = nfrItems.some((it) => typeof it.ac_id === "string" && rb.includes(it.ac_id));
      if (!covered) {
        violations.push(
          `NFR ${nfr.id} clause "${(typeof c === "object" && c.clause) || ""}" is realized by AC(s) ${rb.join(", ")} present in this test-list ` +
            `but no fitness item tagged nfr_id:"${nfr.id}" anchors to a realizing AC — author one for it (a bare nfr_id tag on an unrelated AC does not count)`,
        );
      }
    }
    // Generic clauses (bare strings + objects with no anchor): credited by the count
    // of nfr_id items NOT consumed by an anchored clause (exactly today's behavior when
    // the NFR uses only bare-string clauses — no anchors, so every nfr_id item is generic).
    const genericNeed = nfr.clauses.length - acClauses.length;
    const genericHave = nfrItems.filter((it) => !(typeof it.ac_id === "string" && anchoredAcs.has(it.ac_id))).length;
    if (genericHave < genericNeed) {
      violations.push(
        `NFR ${nfr.id} declares ${genericNeed} atomic fitness clause(s) (fitness_functions) but only ${genericHave} test-list item(s) reference it via nfr_id ` +
          `(author one fitness test per clause, each tagged nfr_id:"${nfr.id}"; do not pack multiple clauses into one test)`,
      );
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * An object-form fitness clause whose `realized_by` names an AC that exists in NO
 * story of the feature is orphaned/mis-scoped: the operation the clause governs is
 * introduced by no AC, so the Test Strategist cannot cover it and (before this gate)
 * kept authoring an unsatisfiable test to discharge it (the F6-S1 / stockflow-3-100
 * pick-overcommit clause with no pick AC). Flag it to the architect/spec-author: add
 * the realizing AC, or defer the clause to the story that introduces the operation.
 * Bare-string clauses (no anchor) are never flagged. `knownAcIds` is every AC id
 * across the feature's stories.
 */
export function checkNfrClauseScope(architectureJson: string, knownAcIds: string[]): ConformanceResult {
  let arch: { nfrs?: Array<{ id?: string; fitness_functions?: unknown }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true };
  }
  const known = new Set(knownAcIds);
  const violations: string[] = [];
  for (const nfr of arch.nfrs ?? []) {
    if (!nfr || typeof nfr.id !== "string" || !Array.isArray(nfr.fitness_functions)) continue;
    for (const c of nfr.fitness_functions as FitnessClause[]) {
      const rb = clauseRealizedBy(c);
      if (rb.length === 0) continue; // bare string / no anchor — not scope-checked
      if (!rb.some((a) => known.has(a))) {
        violations.push(
          `NFR ${nfr.id} clause "${(typeof c === "object" && c.clause) || ""}" names realized_by AC(s) ${rb.join(", ")}, none of which exist in any story of this feature — ` +
            `the operation it governs is introduced by no AC. Add the realizing AC, or defer the clause to the story that introduces the operation (do not scope it to a story that lacks it)`,
        );
      }
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/** The deterministic gates a platform-tier NFR may name in `defended_by_gate` to
 *  discharge its obligation without a per-story fitness test. These are the
 *  substrate guarantees that already defend a cross-cutting concern ONCE (the
 *  layering/ORM-containment gate; the config-in-env check). Extend as more
 *  cross-cutting concerns gain a deterministic gate. */
export const PLATFORM_NFR_GATES: ReadonlySet<string> = new Set(["consort-layering-clean", "config-in-env"]);

/**
 * The anti-silent-drop teeth for NFR tiering. A `tier:"platform"` NFR is defended
 * ONCE (not per story), so it is exempt from the per-story fitness/rubric burden —
 * but it must still be defended, never dropped. It is valid only if it NAMES its
 * defense: either `defended_by_gate` in the known-gate allowlist, OR a non-empty
 * `fitness_function`/`fitness_functions` (a single feature-level obligation). A
 * platform NFR carrying neither is a violation (you cannot tier something to
 * platform to make it disappear). Product/untiered NFRs never reach this branch.
 */
export function checkPlatformNfrDefended(architectureJson: string, knownGates: ReadonlySet<string> = PLATFORM_NFR_GATES): ConformanceResult {
  let arch: { nfrs?: Array<{ id?: string; brief?: string; requirement?: string; tier?: string; defended_by_gate?: unknown; fitness_function?: unknown; fitness_functions?: unknown }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  const violations: string[] = [];
  for (const n of arch.nfrs ?? []) {
    if (!n || n.tier !== "platform") continue;
    const label = (typeof n.id === "string" && n.id) || (typeof n.brief === "string" && n.brief) || (typeof n.requirement === "string" && n.requirement) || "(unnamed NFR)";
    const gate = typeof n.defended_by_gate === "string" ? n.defended_by_gate.trim() : "";
    const hasSingular = typeof n.fitness_function === "string" && n.fitness_function.trim().length > 0;
    const hasArray = Array.isArray(n.fitness_functions) && (n.fitness_functions as unknown[]).some((c) => typeof c === "string" && c.trim().length > 0);
    if (gate && knownGates.has(gate)) continue; // defended by a known deterministic gate
    if (hasSingular || hasArray) continue; // defended by a feature-level fitness obligation
    if (gate && !knownGates.has(gate)) {
      violations.push(`platform NFR ${label} names defended_by_gate:"${gate}" which is not a known deterministic gate (known: ${[...knownGates].join(", ")}); name a real gate or give it a feature-level fitness_function`);
    } else {
      violations.push(`platform NFR ${label} names no defense: a tier:"platform" NFR must set defended_by_gate (one of: ${[...knownGates].join(", ")}) OR a feature-level fitness_function — it is defended once, but never dropped`);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * DB-design coverage (the DBA's cross-check, the physical counterpart to
 * checkPersistenceCoverage): a service_backed feature's DBA produces
 * db-design.json realizing the architect's contract. It must (1) exist + parse,
 * (2) declare >=1 table, and (3) list EVERY architecture.json
 * persistence_invariant id in `realizes_invariants[]` (the physical design that
 * enforces each declared guarantee). The architect still OWNS the invariants; the
 * DBA realizes them, so an uncovered invariant is an unrealized guarantee. A
 * not-service_backed feature is exempt (db-design may be empty/absent), the same
 * posture as persistence_invariants. The spec gate hard-blocks on a violation.
 */
export function checkDbDesign(dbDesignJson: string | undefined, architectureJson: string): ConformanceResult {
  let arch: {
    service_backed?: boolean;
    persistence_invariants?: Array<{ id?: string; type?: string; table?: string }>;
    access_patterns?: Array<{ id?: string }>;
  };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  if (arch.service_backed !== true) return { ok: true };
  const invariants = (arch.persistence_invariants ?? [])
    .filter((i) => i && typeof i.id === "string" && i.id.length > 0)
    .map((i) => i.id as string);
  // A service does not always mean a database. When the feature declares NO
  // persistence_invariants it is a non-persisting service (compute / proxy /
  // external-API aggregator): there is nothing to physically realize, so
  // db-design is optional (the DBA is skipped). persistence_invariants, not
  // service_backed, is the source of truth for "has a database". The safety net
  // against a truly-persisting feature under-declaring lives in
  // checkServiceBackedDeclaration (Infra AC / storage NFR forces invariants).
  if (invariants.length === 0) return { ok: true };
  if (dbDesignJson === undefined) {
    return {
      ok: false,
      violations: [
        `feature declares persistence_invariants but has no db-design.json (the DBA runs after the architect and before the ` +
          `test-strategist to realize the schema; declare >=1 table and realize every persistence_invariant; ` +
          `see db-design.schema.json + agents/dba.md)`,
      ],
    };
  }
  let db: {
    tables?: unknown[];
    schema_changes?: Array<{ story_id?: unknown; table?: unknown; realizes_invariants?: unknown }>;
    realizes_invariants?: string[];
    addresses_access_patterns?: string[];
  };
  try {
    db = JSON.parse(dbDesignJson);
  } catch (err) {
    return { ok: false, violations: [`db-design.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  if (!Array.isArray(db.tables) || db.tables.length === 0) {
    violations.push(
      `db-design.json declares no tables[] but the feature declares persistence_invariants (it persists data, so it has >=1 table; see agents/dba.md)`,
    );
  }
  const realized = new Set((db.realizes_invariants ?? []).filter((x): x is string => typeof x === "string" && x.length > 0));
  const uncovered = invariants.filter((id) => !realized.has(id));
  if (uncovered.length > 0) {
    violations.push(
      `persistence_invariant(s) not realized by db-design.json realizes_invariants[]: ${uncovered.join(", ")} ` +
        `(the DBA must physically realize every invariant the architect declared – a table/column/constraint/index – ` +
        `and list its id here; see agents/dba.md)`,
    );
  }
  // Per-invariant realizer link: a migration_reversible invariant on a table that MORE THAN ONE story
  // migrates is about ONE of those migrations, and the table rule (creator owns it) cannot tell which.
  // The DBA names it by listing the invariant in that schema change's realizes_invariants[]; without the
  // link a later story's alter is attributed to the creator story, so its covering test is graded and
  // distinctness-checked against the wrong story (the F1/S2 PI5-meeting-date-nullable-additive class).
  const linkedIds = new Set((db.schema_changes ?? []).flatMap((c) => (c ? schemaChangeInvariantIds(c) : [])));
  const storiesByTable = new Map<string, Set<string>>();
  for (const c of db.schema_changes ?? []) {
    if (!c || typeof c.table !== "string" || typeof c.story_id !== "string") continue;
    const set = storiesByTable.get(c.table) ?? new Set<string>();
    set.add(c.story_id);
    storiesByTable.set(c.table, set);
  }
  const unlinked = (arch.persistence_invariants ?? []).filter(
      (i) =>
        typeof i.id === "string" &&
        i.type === "migration_reversible" &&
        typeof i.table === "string" &&
        (storiesByTable.get(i.table)?.size ?? 0) > 1 &&
        !linkedIds.has(i.id),
    );
  for (const i of unlinked) {
    violations.push(
      `migration_reversible invariant ${i.id} is on table ${i.table}, which ${[...(storiesByTable.get(i.table!) ?? [])].join(" and ")} ` +
        `all migrate, but no schema_changes[] entry lists it in realizes_invariants[]. Add ${i.id} to the realizes_invariants[] ` +
        `of the schema change whose migration it is about, so the story that ships that migration owns its round-trip test ` +
        `(see agents/dba.md)`,
    );
  }
  // Access-pattern coverage: the architect's PERFORMANCE/access signal. A story that introduces a new
  // read/query shape (a filter/lookup/sort over existing or new tables) declares an access_pattern; the
  // DBA must ADDRESS each (an index/structure, or a deliberate no-index decision in db-design.md) and
  // list its id in addresses_access_patterns[]. An unaddressed pattern leaves dbaDesigned false → the DBA
  // RE-RUNS for the later read story (instead of being skipped once db-design.json exists), giving it the
  // chance to evolve the physical design. The gate requires the id be addressed, NOT that an index exist.
  const accessPatterns = (arch.access_patterns ?? [])
    .filter((p) => p && typeof p.id === "string" && p.id.length > 0)
    .map((p) => p.id as string);
  if (accessPatterns.length > 0) {
    const addressed = new Set((db.addresses_access_patterns ?? []).filter((x): x is string => typeof x === "string" && x.length > 0));
    const unaddressed = accessPatterns.filter((id) => !addressed.has(id));
    if (unaddressed.length > 0) {
      violations.push(
        `access_pattern(s) not addressed by db-design.json addresses_access_patterns[]: ${unaddressed.join(", ")} ` +
          `(the DBA must CONSIDER each query shape the architect flagged – add an index/structure on its columns or ` +
          `record a deliberate no-index decision in db-design.md – and list its id here; see agents/dba.md)`,
      );
    }
  }
  return violations.length > 0 ? { ok: false, violations } : { ok: true };
}

/**
 * Story independence (design-gate enforcement): in a feature with >1 story, every
 * story AFTER the first must record `independence.distinct_from_prior: true` with a
 * non-empty rationale on its story.json. A later story whose behavior an earlier
 * story already builds (S2 subset of S1) has no honest RED and stalls the build as
 * a cycle-stall; recording the determination forces the Spec Author to apply the
 * story-independence test and gives the HIL a reject surface. The first story (the
 * lowest S-number present) has no prior and is exempt. A single-story feature is a
 * no-op. Deterministic on PRESENCE; correctness of the rationale is the model's +
 * HIL's call.
 */
export function checkStoryIndependence(
  stories: Array<{ name: string; content: string }>,
  /**
   * When set, judge ONLY the story whose name (or S-id) matches, still using the
   * full set to know its priors (and thus whether it is the first). This is the
   * per-story spec-gate scope: at story S's own gate, a later, not-yet-designed
   * sibling stub that lacks independence must not fault S's gate. When omitted,
   * every non-first story is judged (the full-feature ship-gate scope).
   */
  targetStory?: string,
): ConformanceResult {
  const parsed: Array<{ name: string; id: string; num: number; indep: unknown }> = [];
  for (const s of stories) {
    let obj: { id?: unknown; independence?: unknown };
    try {
      obj = JSON.parse(s.content);
    } catch {
      continue; // malformed JSON is reported by the schema check elsewhere
    }
    const idForNum = typeof obj.id === "string" ? obj.id : s.name;
    const m = /^S(\d+)/.exec(idForNum);
    if (!m) continue;
    parsed.push({ name: s.name, id: idForNum, num: parseInt(m[1], 10), indep: obj.independence });
  }
  if (parsed.length < 2) return { ok: true }; // nothing to be independent OF
  const firstNum = Math.min(...parsed.map((p) => p.num));
  const violations: string[] = [];
  for (const p of parsed) {
    // Story-scoped: judge only the target story (matched by dir name or S-id),
    // still counting all siblings for first-ness. A non-matching target is a
    // no-op (nothing to judge at this story's gate).
    if (targetStory !== undefined && p.name !== targetStory && p.id !== targetStory) continue;
    if (p.num === firstNum) continue; // first story has no prior
    const i = p.indep as { distinct_from_prior?: unknown; rationale?: unknown } | undefined;
    if (!i || typeof i !== "object") {
      violations.push(
        `${p.name}: missing independence determination (every story after the first must record ` +
          `independence.distinct_from_prior + rationale; apply the story-independence test, or fold/re-scope it)`,
      );
    } else if (i.distinct_from_prior !== true) {
      violations.push(
        `${p.name}: independence.distinct_from_prior is not true (this story's behavior is a subset of an earlier ` +
          `story; fold it into that story or re-scope it to a distinct, independently-RED-able slice)`,
      );
    } else if (typeof i.rationale !== "string" || i.rationale.trim().length === 0) {
      violations.push(`${p.name}: independence.rationale is empty (state the distinct behavior this story adds beyond the prior stories)`);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * AC independence (design-gate enforcement), the per-story counterpart to
 * checkStoryIndependence: within ONE story, every AC after the first must record
 * `independence.distinct_from_prior: true` + a rationale on its ac.json. An AC
 * whose `then` an earlier AC's build already delivers (AC3 confirmation-shown
 * subset of AC2 submit-flow) is green-on-arrival and stalls the build as a
 * test-list-drift. The first AC (lowest AC-number present) has no prior and is
 * exempt; a single-AC story is a no-op. `acs` are the AC files of ONE story.
 */
export function checkAcIndependence(acs: Array<{ name: string; content: string }>): ConformanceResult {
  const parsed: Array<{ name: string; num: number; indep: unknown }> = [];
  for (const a of acs) {
    let obj: { id?: unknown; independence?: unknown };
    try {
      obj = JSON.parse(a.content);
    } catch {
      continue; // malformed JSON reported by the schema check elsewhere
    }
    const idForNum = typeof obj.id === "string" ? obj.id : a.name;
    const m = /^AC(\d+)/.exec(idForNum);
    if (!m) continue;
    parsed.push({ name: typeof obj.id === "string" ? obj.id : a.name, num: parseInt(m[1], 10), indep: obj.independence });
  }
  if (parsed.length < 2) return { ok: true };
  const firstNum = Math.min(...parsed.map((p) => p.num));
  const violations: string[] = [];
  for (const p of parsed) {
    if (p.num === firstNum) continue;
    const i = p.indep as { distinct_from_prior?: unknown; rationale?: unknown } | undefined;
    if (!i || typeof i !== "object") {
      violations.push(
        `${p.name}: missing independence determination (every AC after the first must record ` +
          `independence.distinct_from_prior + rationale; apply the AC-independence test, or fold/re-scope it)`,
      );
    } else if (i.distinct_from_prior !== true) {
      violations.push(
        `${p.name}: independence.distinct_from_prior is not true (this AC's outcome is already delivered by an ` +
          `earlier AC; fold it into that AC or re-scope it to a distinct, independently-RED-able outcome)`,
      );
    } else if (typeof i.rationale !== "string" || i.rationale.trim().length === 0) {
      violations.push(`${p.name}: independence.rationale is empty (state the distinct outcome this AC adds beyond the earlier ACs)`);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * Persistence-invariant coverage must be DISTINCT across stories (test_list-gate
 * enforcement, the cross-story counterpart to checkPersistenceCoverage). A
 * declared persistence_invariant is realized ONCE by the feature's schema (the
 * migration that creates the constraint) and belongs to a fitness test in
 * EXACTLY ONE story: the story whose migration realizes it (by convention the
 * earliest story that references it). A later story re-emitting a fitness item
 * for an invariant an earlier story already covers is a redundant re-test. It
 * duplicates the earlier story's DB assertion, invites drift (the two copies
 * diverge: one asserts the field-named validation message, the other only the
 * raw rejection, which then dead-locks the reflect gate), and is the persistence
 * face of the story-overlap (S2 subset of S1) that checkStoryIndependence guards
 * at the story level. The owner is the lowest-S-number story carrying the
 * invariant; later stories must DROP the duplicate fitness item, or, if their
 * migration adds a NEW invariant, cover that instead. `perStory` is each story's
 * id plus the invariant_ids its fitness items reference. Pure. A feature with one
 * story, or no repeated invariant, is a no-op.
 */
export function checkInvariantCoverageDistinct(
  perStory: Array<{ story: string; invariantIds: string[] }>,
  /** OPTIONAL invariant_id -> the story that REALIZES it (its table's create/alter migration),
   *  derived from db-design (invariantRealizingStory). When present, ownership is REALIZATION, not
   *  story order: a fitness item on a story that does NOT realize the invariant is the violation
   *  (even when that story sorts FIRST – the display-only-S1-front-loads-S2's-invariant defect), and
   *  the fix is to move it to the realizing story, not to keep it on the earliest. When absent, falls
   *  back to the earliest-S-number heuristic (a story-order proxy for "who realizes it"). */
  ownerByInvariant?: Map<string, string>,
): ConformanceResult {
  // Build the violation strings from the structured offenders (one rule, one source — see
  // invariantDistinctOffenders). Preserves the exact prior messages + order.
  const offenders = invariantDistinctOffenders(perStory, ownerByInvariant);
  if (offenders.length === 0) return { ok: true };
  const violations = offenders.map((o) =>
    o.realized
      ? `${o.story} carries persistence invariant ${o.invariant} but does NOT realize it – its table/migration ` +
        `is introduced by ${o.owner} (db-design schema_changes). Move the ${o.invariant} fitness item to ${o.owner}` +
        `${o.ownerCovers ? "" : " (which must add it)"}; a display/read-only story cannot test an invariant whose ` +
        `table it never creates. Anchor by the realizing story, not AC keyword proximity.`
      : `${o.story} re-tests persistence invariant ${o.invariant} already covered by ${o.owner}. ` +
        `A persistence invariant is realized once per feature and belongs to exactly one story's fitness tests; ` +
        `drop the duplicate fitness item(s) from ${o.story}. If ${o.story}'s migration adds a NEW ` +
        `invariant, cover that new invariant instead.`,
  );
  return { ok: false, violations };
}

/** A cross-story distinct-invariant VIOLATION, structured so BOTH the gate reason (checkInvariantCoverage
 *  Distinct) and the pre-reflect design-complete SELF-HEAL (testlist-conformance) read ONE rule: the
 *  `story` carries a fitness item for `invariant` but is NOT its `owner`, so it must DROP it (→ the
 *  revise-route reopens that story's test-strategist). `realized` = the owner is the db-design schema
 *  realizer (authoritative); false = the earliest-S-number fallback (no db-design anchor). `ownerCovers`
 *  = the owner already carries a covering item (else the owner must ADD one). */
export interface InvariantDistinctOffender {
  story: string;
  invariant: string;
  owner: string;
  realized: boolean;
  ownerCovers: boolean;
}

/** The DISTINCT-invariant rule, as structured offenders (the single source checkInvariantCoverageDistinct
 *  formats into prose). Each invariant belongs to exactly ONE story: its db-design schema realizer
 *  (`ownerByInvariant`) when known, else the earliest-S-number carrier. Any OTHER carrier is an offender
 *  that must drop its duplicate fitness item. Pure; order matches the reason strings. */
export function invariantDistinctOffenders(
  perStory: Array<{ story: string; invariantIds: string[] }>,
  ownerByInvariant?: Map<string, string>,
): InvariantDistinctOffender[] {
  // invariant_id -> the stories (with S-number) whose fitness items reference it.
  const carriers = new Map<string, Array<{ story: string; num: number }>>();
  for (const s of perStory) {
    const m = /^S(\d+)/.exec(s.story);
    const num = m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
    for (const inv of new Set(s.invariantIds)) {
      if (!inv) continue;
      const arr = carriers.get(inv) ?? [];
      arr.push({ story: s.story, num });
      carriers.set(inv, arr);
    }
  }
  const offenders: InvariantDistinctOffender[] = [];
  for (const [inv, stories] of carriers) {
    const realizer = ownerByInvariant?.get(inv);
    if (realizer && stories.some((s) => s.story !== realizer)) {
      // REALIZATION-based ownership: every carrier that is NOT the realizing story is mis-anchored —
      // its migration/table does not exist there. Fires even for a SINGLE carrier (a display-only story
      // holding a write-story's invariant), which the earliest-wins fallback silently accepted.
      const ownerCovers = stories.some((s) => s.story === realizer);
      for (const c of stories) {
        if (c.story === realizer) continue;
        offenders.push({ story: c.story, invariant: inv, owner: realizer, realized: true, ownerCovers });
      }
      continue;
    }
    if (stories.length < 2) continue;
    // Fallback (no db-design owner map): earliest-S-number heuristic — the lowest story owns it.
    const sorted = [...stories].sort((a, b) => a.num - b.num || a.story.localeCompare(b.story));
    const owner = sorted[0].story;
    for (const later of sorted.slice(1)) {
      offenders.push({ story: later.story, invariant: inv, owner, realized: false, ownerCovers: true });
    }
  }
  return offenders;
}

/**
 * Resolve invariant_id -> the story that REALIZES it, from architecture (invariant -> table) joined to
 * db-design schema_changes (story -> the table it creates/alters). An invariant belongs to the FIRST
 * story whose migration touches its table (create_table, else the earliest add_column/alter/constraint
 * on it). A schema change that LISTS the invariant in its `realizes_invariants[]` names the realizer
 * explicitly and wins over the table rule: a later story's additive migration on an earlier story's
 * table (a migration_reversible invariant about S2's alter_column on S1's table) is realized by S2, not
 * by the table's creator. This is the single source of ownership truth the coverage check, the analyst,
 * and the spec gate all key off – replacing "earliest story that happens to name it". Returns an empty map when the
 * inputs are absent/unparseable or no invariant has a resolvable table (the checker then falls back).
 */
export function invariantRealizingStory(
  architectureJson: string | undefined,
  dbDesignJson: string | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  if (!architectureJson || !dbDesignJson) return out;
  let arch: { persistence_invariants?: Array<{ id?: string; table?: string }> };
  let db: { schema_changes?: Array<{ story_id?: string; kind?: string; table?: string; realizes_invariants?: unknown }> };
  try {
    arch = JSON.parse(architectureJson);
    db = JSON.parse(dbDesignJson);
  } catch {
    return out;
  }
  const changes = (db.schema_changes ?? []).filter(
    (c): c is { story_id: string; kind: string; table: string; realizes_invariants?: unknown } =>
      !!c && typeof c.story_id === "string" && typeof c.kind === "string" && typeof c.table === "string",
  );
  const sNum = (s: string): number => {
    const m = /^S(\d+)/.exec(s);
    return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
  };
  // Per table: the realizing story = the create_table story if any, else the earliest story that alters it.
  const tableRealizer = new Map<string, string>();
  for (const table of new Set(changes.map((c) => c.table))) {
    const forTable = changes.filter((c) => c.table === table);
    const creator = forTable.find((c) => c.kind === "create_table");
    const realizer = creator
      ? creator.story_id
      : [...forTable].sort((a, b) => sNum(a.story_id) - sNum(b.story_id))[0]?.story_id;
    if (realizer) tableRealizer.set(table, realizer);
  }
  // Explicit links: invariant id -> the earliest story whose schema change lists it.
  const linked = new Map<string, string>();
  for (const c of [...changes].sort((a, b) => sNum(a.story_id) - sNum(b.story_id))) {
    for (const id of schemaChangeInvariantIds(c)) if (!linked.has(id)) linked.set(id, c.story_id);
  }
  for (const inv of arch.persistence_invariants ?? []) {
    if (!inv || typeof inv.id !== "string") continue;
    const realizer = linked.get(inv.id) ?? (typeof inv.table === "string" ? tableRealizer.get(inv.table) : undefined);
    if (realizer) out.set(inv.id, realizer);
  }
  return out;
}

/** The invariant ids a db-design schema change lists in `realizes_invariants[]` (empty when absent). */
function schemaChangeInvariantIds(change: { realizes_invariants?: unknown }): string[] {
  return Array.isArray(change.realizes_invariants)
    ? change.realizes_invariants.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
}

/**
 * Guard the ROOT cause of the persistence-invariant reflect loop: a db-design that attributes a
 * `create_table` to a story whose ACs are ALL non-persisting (a pure UI/E2E shell, no API/Infra
 * layer). Such a story cannot realize a table – it has no data-layer AC that needs one – so
 * `invariantRealizingStory` (which trusts db-design) resolves the invariant's owner to the shell
 * story, the fitness analyst dutifully anchors its PI tests there, and only the navigator reflect
 * gate (which reads the shell story's ACs) catches it – then bounces the whole design lane back to
 * the architect + test-strategist. Catching the mis-attribution HERE turns that round-trip into a
 * deterministic, correctly-routed db-design error (owner: DBA/architect) BEFORE the build lane.
 *
 * `schemaChanges` = db-design `schema_changes[]`; `storyLayers` = each story's AC `layer`s. A story
 * "can realize a table" iff it has >=1 AC whose layer is not E2E (i.e. an API or Infra boundary).
 * Only `create_table` is checked (the moment a table is introduced); a story unknown to
 * `storyLayers` is skipped (reported by the AC-conformance check). Pure. No create_table, or every
 * attribution valid => ok.
 */
export function checkSchemaChangeStoryRealizes(
  schemaChanges: Array<{ story_id?: string; kind?: string; table?: string }>,
  storyLayers: Map<string, string[]>,
): ConformanceResult {
  const canRealize = (story: string): boolean =>
    (storyLayers.get(story) ?? []).some((l) => l.toUpperCase() !== "E2E");
  const violations: string[] = [];
  const seen = new Set<string>();
  for (const c of schemaChanges) {
    if (!c || c.kind !== "create_table" || typeof c.story_id !== "string" || typeof c.table !== "string") continue;
    if (!storyLayers.has(c.story_id)) continue; // unknown story – reported by the AC-conformance check
    const key = `${c.story_id}::${c.table}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!canRealize(c.story_id)) {
      violations.push(
        `db-design attributes create_table ${c.table} to ${c.story_id}, whose ACs are all non-persisting ` +
          `(UI/E2E shell – no API/Infra layer). A scaffold/shell story cannot realize a table it has no data AC ` +
          `for. Attribute the create_table (and the invariants it realizes) to the story that first reads/writes ` +
          `${c.table}; a shell story gets no schema_changes. (This is the mis-anchoring the navigator reflect gate ` +
          `otherwise bounces back through the whole design lane.)`,
      );
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * Map a file path to the canonical artifact name the registry is keyed by.
 * Acceptance-criteria files are named <AC>.json/.md but share the "ac.json"
 * contract, so any *.json under an `acs/` directory normalizes to "ac.json".
 * Everything else uses its basename.
 */
export function canonicalArtifactName(path: string): string {
  const base = basename(path);
  if (basename(dirname(path)) === "acs" && base.endsWith(".json")) return "ac.json";
  return base;
}

export interface FeatureConformanceEntry {
  /** Path relative to consortDir, for display. */
  artifact: string;
  ok: boolean;
  violations: string[];
}

export interface FeatureConformanceReport {
  featureId: string;
  /** True when every checked artifact conforms. Missing artifacts are not failures. */
  ok: boolean;
  entries: FeatureConformanceEntry[];
}

/**
 * Scan a feature's on-disk artifacts and check each that EXISTS against its
 * declared format. Existence (Layer 1) is intentionally not enforced here: a
 * feature mid-design legitimately lacks plan.json / test-list.json. This
 * answers "do the artifacts that exist adhere to their format?". The standalone
 * counterpart to the gate-time check the human-proxy runs.
 */
export function scanFeatureConformance(consortDir: string, featureId: string): FeatureConformanceReport {
  const featuresDir = featuresDirOf(consortDir);
  const candidates = existsSync(featuresDir)
    ? readdirSync(featuresDir).filter((d) => d.startsWith(featureId))
    : [];
  if (candidates.length === 0) {
    throw new Error(`feature ${featureId} not found under ${featuresDir}`);
  }
  const featureDir = join(featuresDir, candidates[0]);

  const paths: string[] = [];
  const pushIfExists = (p: string): void => {
    if (existsSync(p)) paths.push(p);
  };

  // Top-level Product Owner project overview.
  pushIfExists(join(consortDir, "product-overview.md"));
  // HIL NFR brief: project-level + optional per-feature override.
  pushIfExists(join(consortDir, "nfrs.md"));
  // Project-level UX Designer artifacts (UI projects; absent otherwise).
  for (const name of ["design-brief.md", "design-guide.md", "design-guide.json", "ia.md"]) {
    pushIfExists(join(consortDir, "design", name));
  }
  // Feature-level artifacts.
  for (const name of ["feature-request.md", "feature-spec.json", "feature-spec.md", "nfrs.md", "architecture.md", "db-design.json", "plan.json", "test-list.json", "test-list.md"]) {
    pushIfExists(join(featureDir, name));
  }
  // Stories + their acceptance criteria.
  const storiesDir = join(featureDir, "stories");
  const storyJsons: Array<{ name: string; content: string }> = [];
  const acsByStory: Array<{ story: string; acs: Array<{ name: string; content: string }> }> = [];
  if (existsSync(storiesDir)) {
    for (const storyName of readdirSync(storiesDir)) {
      const storyDir = join(storiesDir, storyName);
      if (!statSync(storyDir).isDirectory()) continue;
      const storyJsonPath = join(storyDir, "story.json");
      pushIfExists(storyJsonPath);
      if (existsSync(storyJsonPath)) {
        try {
          storyJsons.push({ name: storyName, content: readFileSync(storyJsonPath, "utf8") });
        } catch { /* unreadable reported by schema check */ }
      }
      const acsDir = join(storyDir, "acs");
      if (existsSync(acsDir)) {
        const acs: Array<{ name: string; content: string }> = [];
        for (const acFile of readdirSync(acsDir).filter((f) => f.endsWith(".json"))) {
          const acPath = join(acsDir, acFile);
          paths.push(acPath);
          try {
            acs.push({ name: acFile.replace(/\.json$/, ""), content: readFileSync(acPath, "utf8") });
          } catch { /* unreadable reported by schema check */ }
        }
        if (acs.length > 0) acsByStory.push({ story: storyName, acs });
      }
    }
  }

  const entries: FeatureConformanceEntry[] = paths.map((p) => {
    const content = readFileSync(p, "utf8");
    const result = checkArtifactConformance(canonicalArtifactName(p), content);
    return {
      artifact: p.startsWith(consortDir) ? p.slice(consortDir.length).replace(/^\//, "") : p,
      ok: result.ok,
      violations: result.ok ? [] : result.violations,
    };
  });

  // Cross-artifact story independence: a feature with >1 story must record, on
  // every story after the first, that it delivers behavior an earlier story does
  // not (story-independence test). Prevents the S2-subset-of-S1 overlap that
  // surfaces mid-build as a born-green behavior cycle-stall.
  if (storyJsons.length >= 2) {
    const indep = checkStoryIndependence(storyJsons);
    entries.push({
      artifact: "stories/*/story.json (story independence)",
      ok: indep.ok,
      violations: indep.ok ? [] : indep.violations,
    });
  }

  // Cross-artifact AC independence (per story): within a story, every AC after
  // the first must record that its outcome is not already delivered by an earlier
  // AC. Prevents the AC3-subset-of-AC2 overlap that surfaces mid-build as a
  // test-list-drift / born-green behavior cycle-stall.
  for (const { story, acs } of acsByStory) {
    if (acs.length < 2) continue;
    const indep = checkAcIndependence(acs);
    entries.push({
      artifact: `stories/${story}/acs/*.json (AC independence)`,
      ok: indep.ok,
      violations: indep.ok ? [] : indep.violations,
    });
  }

  // Cross-artifact NFR coverage: once architecture.json exists, every Required
  // NFR in the HIL's nfrs.md (project-level + optional per-feature) must be
  // covered by a brief_ref. Skipped until architecture.json is produced (a
  // feature mid-design legitimately lacks it). Per-feature nfrs.md extends the
  // project one, so both are checked against this feature's architecture.json.
  const archPath = join(featureDir, "architecture.json");
  if (existsSync(archPath)) {
    const archContent = readFileSync(archPath, "utf8");
    // Per-feature relevance: a project Required NFR is covered when THIS feature,
    // OR any sibling feature, realizes it (or this feature scopes it out). Collect
    // sibling coverage once.
    const siblingRefs = projectBriefRefs(consortDir);
    for (const nfrsPath of [join(consortDir, "nfrs.md"), join(featureDir, "nfrs.md")]) {
      if (!existsSync(nfrsPath)) continue;
      const cov = checkNfrCoverage(readFileSync(nfrsPath, "utf8"), archContent, siblingRefs);
      const rel = nfrsPath.startsWith(consortDir) ? nfrsPath.slice(consortDir.length).replace(/^\//, "") : nfrsPath;
      entries.push({
        artifact: `${rel} -> architecture.json (NFR coverage)`,
        ok: cov.ok,
        violations: cov.ok ? [] : cov.violations,
      });
    }

    // Layered-build enforcement: a service_backed feature must declare its layers
    // (Gate 2), and its test-list must carry a fitness item (Gate 3). Both no-op
    // for a non-service-backed feature, so trivial features are exempt.
    const lay = checkLayeringDeclared(archContent);
    entries.push({
      artifact: "architecture.json (layering declared)",
      ok: lay.ok,
      violations: lay.ok ? [] : lay.violations,
    });

    // DB-design coverage: a service_backed feature's DBA produces db-design.json
    // realizing every architect-declared persistence_invariant with a physical
    // table/constraint. No-op for a non-service-backed feature.
    const dbDesignPath = join(featureDir, "db-design.json");
    const dbDesignContent = existsSync(dbDesignPath) ? readFileSync(dbDesignPath, "utf8") : undefined;
    const dbd = checkDbDesign(dbDesignContent, archContent);
    entries.push({
      artifact: "db-design.json -> architecture.json (invariant realization)",
      ok: dbd.ok,
      violations: dbd.ok ? [] : dbd.violations,
    });
    const testListPath = join(featureDir, "test-list.json");
    if (existsSync(testListPath)) {
      const testListContent = readFileSync(testListPath, "utf8");
      const fit = checkFitnessCoverage(testListContent, archContent);
      entries.push({
        artifact: "test-list.json -> architecture.json (fitness coverage)",
        ok: fit.ok,
        violations: fit.ok ? [] : fit.violations,
      });
      // Thread db-design (read above at dbDesignContent) so the exemption for INHERITED schema-constraint
      // invariants applies here too — otherwise this full scan demands-all and false-flags a PRE-EXISTING
      // constraint (e.g. F1's UNIQUE(sku,location) re-declared as PI1 by F2, whose table F2 never migrates),
      // which the gate-guard's persistenceCoverageReason already exempts → a design-passes / deploy-fails
      // inconsistency (the F2 PI1-adjust-updates-in-place deploy halt).
      const persist = checkPersistenceCoverage(testListContent, archContent, dbDesignContent);
      entries.push({
        artifact: "test-list.json -> architecture.json (persistence-invariant coverage)",
        ok: persist.ok,
        violations: persist.ok ? [] : persist.violations,
      });
      // SHAPE, not just presence: a migration_reversible invariant must be a round-trip, and a
      // transactional invariant an atomicity/rollback test (the F5/PI1 false-green — a transactional
      // PI "covered" by a migration-survival round-trip). Both run at the feature-complete backstop too.
      const revShape = checkMigrationReversibleShape(testListContent, archContent);
      entries.push({
        artifact: "test-list.json -> architecture.json (migration_reversible shape)",
        ok: revShape.ok,
        violations: revShape.ok ? [] : revShape.violations,
      });
      const txnShape = checkTransactionalShape(testListContent, archContent);
      entries.push({
        artifact: "test-list.json -> architecture.json (transactional atomicity shape)",
        ok: txnShape.ok,
        violations: txnShape.ok ? [] : txnShape.violations,
      });
    }
  }

  return { featureId, ok: entries.every((e) => e.ok), entries };
}

/**
 * Migration data-preservation class guard (design-lane early gate): a
 * preservation-class obligation is only meaningful against an ADDITIVE migration
 * on a PRE-EXISTING table (rows exist to preserve). Two violation arms, both
 * fully mechanical:
 *   (a) SELF-CONTRADICTION – an NFR whose own text declares the obligation
 *       unsatisfiable / to-be-skipped (the architect wrote a requirement and a
 *       "skip it" note at once; the strategist then cannot both cover it and
 *       satisfy the coverage gates, so a reflect + revise lap is forced).
 *   (b) UNSATISFIABLE-AS-WRITTEN – preservation-class text (rows/data survive,
 *       no loss, values intact) while the db-design is ALL initial create_table
 *       (no pre-existing rows exist) AND the text carries NO forward-only marker
 *       (`upgrade head`), which is what makes such a guard satisfiable today
 *       (seed after create, no-op forward pass) and meaningful once additive
 *       migrations land. A forward-only phrasing passes: it is the sanctioned
 *       form for exactly this situation.
 * Catching it HERE (the architecture gate) stops the contradiction one step
 * after authoring instead of at the reflect, one revise lap later.
 */
export function checkMigrationPreservationClass(architectureJson: string, dbDesignJson?: string): ConformanceResult {
  let arch: { nfrs?: Array<{ id?: string; tier?: string; statement?: string; brief?: string; fitness_function?: unknown; fitness_functions?: unknown }> };
  let db: { schema_changes?: Array<{ kind?: string }> } | undefined;
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  try {
    db = dbDesignJson ? JSON.parse(dbDesignJson) : undefined;
  } catch {
    db = undefined;
  }
  const changes = db?.schema_changes ?? [];
  if (changes.length === 0) return { ok: true }; // no db-design yet: class unknowable, defer
  const allInitialCreate = changes.every((c) => c && c.kind === "create_table");
  if (!allInitialCreate) return { ok: true }; // additive change present: preservation is legitimate

  const SELF_CONTRADICTION = /unsatisfiable|skip (it|this)|cannot be satisfied|do not cover/i;
  const PRESERVATION = /preserv|surviv|no loss|intact|existing (rows|data)/i;
  const FORWARD_ONLY = /upgrade head|forward (migration|pass|only)/i;
  const violations: string[] = [];
  for (const n of arch.nfrs ?? []) {
    if (!n || n.tier === "platform") continue;
    const label = (typeof n.id === "string" && n.id) || "(unnamed NFR)";
    const text = [n.statement, n.brief, ...(typeof n.fitness_function === "string" ? [n.fitness_function] : []), ...((Array.isArray(n.fitness_functions) ? n.fitness_functions : []) as unknown[]).filter((c): c is string => typeof c === "string")].filter((s): s is string => typeof s === "string").join(" ");
    if (!text) continue;
    if (SELF_CONTRADICTION.test(text)) {
      violations.push(
        `NFR ${label} declares an obligation its own text calls unsatisfiable / to-be-skipped – a self-contradiction the design lane cannot satisfy AND cannot ignore (the coverage gates demand the test; the architect's own note forbids it). Either remove/re-tier the NFR or reword it as a forward-only standing guard (seed after create, alembic upgrade head, assert intact).`,
      );
    } else if (PRESERVATION.test(text) && !FORWARD_ONLY.test(text)) {
      violations.push(
        `NFR ${label} promises data/row preservation across migrations, but every schema change in db-design.json is an initial create_table – there are no pre-existing rows to preserve, so the obligation is unsatisfiable as written. Reword it forward-only (seed after create, alembic upgrade head, assert intact) or move it to the additive story that alters the pre-existing table.`,
      );
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/**
 * Singular-form fitness coverage (the hole the array-form clause gate leaves):
 * `checkFitnessClauseCoverage` fires ONLY for NFRs on the atomic `fitness_functions`
 * ARRAY form, so an NFR on the legacy SINGULAR `fitness_function` form has no
 * per-NFR coverage requirement at all – a missing test escapes the deterministic
 * test_list gate and surfaces one lap later at the LLM reflect. This is the
 * singular counterpart: every product/untiered NFR with a non-empty singular
 * `fitness_function` (and no atomic array) needs at least ONE test-list item
 * referencing it via `nfr_id`. Platform NFRs are exempt (defended once, by their
 * gate or a feature-level obligation the platform check already enforces).
 */
export function checkFitnessSingularCoverage(
  testListJson: string,
  architectureJson: string,
  opts: { onlyStory?: string } = {},
): ConformanceResult {
  let arch: { nfrs?: Array<{ id?: string; tier?: string; applies_to?: string; fitness_function?: unknown; fitness_functions?: unknown }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  const singular = (arch.nfrs ?? [])
    .filter(
      (n) =>
        n &&
        typeof n.id === "string" &&
        n.id.length > 0 &&
        n.tier !== "platform" &&
        // Story-scoped mode (pre-reflect per-story suite): only this story's own NFRs. A
        // feature-level NFR (applies_to the feature) or a sibling story's is NOT covered
        // in this story's list, so it must NOT be flagged here — it stays the downstream
        // feature-wide gate's job. Unset onlyStory = the original feature-wide behaviour.
        (opts.onlyStory === undefined || n.applies_to === opts.onlyStory) &&
        typeof n.fitness_function === "string" &&
        (n.fitness_function as string).trim().length > 0 &&
        !(Array.isArray(n.fitness_functions) && (n.fitness_functions as unknown[]).some((c) => typeof c === "string" && (c as string).trim().length > 0)),
    )
    .map((n) => n.id as string);
  if (singular.length === 0) return { ok: true }; // no legacy singular-form NFRs
  let tl: { items?: Array<{ nfr_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const have = new Set((tl.items ?? []).map((i) => i.nfr_id).filter((x): x is string => typeof x === "string" && x.length > 0));
  const missing = singular.filter((id) => !have.has(id));
  if (missing.length > 0) {
    return {
      ok: false,
      violations: missing.map(
        (id) =>
          `NFR ${id} declares a singular fitness_function but NO test-list item references it via nfr_id – author one fitness test tagged nfr_id:"${id}" (the array form is clause-gated; the singular form was escaping to the reflect until this check)`,
      ),
    };
  }
  return { ok: true };
}

/**
 * Client-kind layer coherence (the deterministic form of the reflect's
 * mechanism-conflict rule): a `kind:"client"` item (a Vitest component test or a
 * Playwright e2e under client/) can only verify an AC whose declared `layer` is
 * `E2E` (the client<->server contract). Tagged to a backend-layer AC (API /
 * Infra / service), it cannot reach the behavior the AC promises – a mocked
 * component test greens while the real contract drifts. acLayerById maps each AC
 * id to its declared layer (the gate's per-story acs walk). An AC with no
 * recorded layer defers (the layer contract check owns that).
 */
/**
 * e2e-spec-suffix, at the test-LIST layer — the pre-reflect complement to the LLM reflect critic. A
 * scenario_file placed UNDER a `tests/e2e/` directory but NOT ending `.spec.ts` is silently skipped by
 * the scaffold's `playwright.config.ts` default testMatch (`**\/*.spec.ts`), so the authored test never
 * runs — exactly the live defect ("scenario_files use the .e2e.ts suffix … Playwright matches only
 * .spec.ts"). Caught here it is a cheap scoped test_list revise before an LLM reflect lap. NARROW by
 * design: this is only the SUFFIX/placement defect (an e2e-dir file Playwright won't match). A client
 * test that uses a pages/*.test.tsx component harness is a DIFFERENT mechanism concern (not under e2e/)
 * and is NOT this check's business — so a jsdom-harness design is never false-flagged here.
 */
export function checkTestlistE2eSpecSuffix(testListJson: string): ConformanceResult {
  let tl: { items?: Array<{ id?: string; ac_id?: string; scenario_file?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    const sf = typeof it.scenario_file === "string" ? it.scenario_file : "";
    if (/\/tests\/e2e\//.test(sf) && !/\.spec\.ts$/.test(sf)) {
      violations.push(
        `test ${it.id ?? "?"} scenario_file "${sf}" is under tests/e2e/ but is not a .spec.ts — playwright.config's ` +
          `default testMatch runs only *.spec.ts, so this file never runs. Rename it to <name>.spec.ts.`,
      );
      if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * component-scenario-file, at the test-LIST layer: a `kind:"component"` item MUST carry a
 * `scenario_file` ending `.test.tsx` (or `.test.ts`) under `client/tests/` — an isolated Vitest
 * component test — NEVER an e2e `.spec.ts`, and never absent. The per-analyst self-check flags a
 * missing file ADVISORILY; this is the DETERMINISTIC, fail-closed form that bounces the test_list
 * gate so a file-less component item never reaches the build with nowhere to author it (the S1
 * file-less class). Parallel to checkTestlistE2eSpecSuffix.
 */
export function checkTestlistComponentScenarioFile(testListJson: string): ConformanceResult {
  let tl: { items?: Array<{ id?: string; kind?: string; ac_id?: string; scenario_file?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    if (it.kind !== "component") continue;
    const sf = typeof it.scenario_file === "string" ? it.scenario_file : "";
    if (!/\.test\.tsx?$/.test(sf) || /\/tests\/e2e\//.test(sf)) {
      violations.push(
        `test ${it.id ?? "?"} is kind:"component" but its scenario_file is ${sf ? `"${sf}"` : "missing"} — an isolated ` +
          `component test must name a Vitest file at client/tests/<...>.test.tsx (never an e2e .spec.ts). Name the file so ` +
          `the build knows where to author it.`,
      );
      if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * A test-list item DESCRIPTION that asserts a migration-reversibility / data-preservation
 * round-trip (a downgrade in a reversibility context). This is the SAME detector the
 * relative-step revision check uses — extracted so the revision check and the
 * schema_change_id-tagging check share ONE definition and can never drift. It is the
 * established, in-production reversibility detector (NOT the migration-MARKER description
 * check that was found to false-positive and was kept code-level).
 */
/**
 * A test-list item DESCRIPTION that describes a reversibility ROUND-TRIP — names BOTH directions
 * (downgrade AND upgrade, any order/distance, verb STEMS so gerund/past-tense count) or says
 * "round-trip". This is the SINGLE detector shared by the DESIGN-TIME `checkMigrationReversibleShape`
 * gate and the BUILD-TIME `reversible-invariant-round-trip` smell (test-smell-clean.ts) so the two can
 * never disagree — a forward-only description fails at design; a round-trip one passes both. (Kept
 * loose on purpose: a prior proximity-window version false-negatived a genuine round-trip whose two
 * verbs were >80 chars apart and bounced a correct test to HIL.)
 */
export function describesMigrationRoundTrip(desc: string): boolean {
  return (
    /\bround.?trip\b/i.test(desc) ||
    (/\bdowngrad\w*/i.test(desc) && /\bupgrad\w*/i.test(desc)) ||
    // Directional shorthand for a round-trip — "down->up", "down→up", "down/up", "down-up"
    // (an arrow/slash/dash BETWEEN the two, never a bare "down up" which could be unrelated prose).
    // Without this, a genuine round-trip phrased "additive migration down->up preserves …" false-flags
    // as forward-only — the description-fragility that must not bounce a correct test.
    /\bdown\s*[-/→>]+\s*up\b/i.test(desc)
  );
}

/** True when a test-list item describes an ATOMICITY/ROLLBACK test for a `transactional` invariant:
 *  a FORCED mid-transaction failure + an assertion that NEITHER write persists (the F2 `T19` shape).
 *  Deliberately DISJOINT from describesMigrationRoundTrip (downgrade/upgrade/round-trip wording) so a
 *  migration-survival test does NOT satisfy a transactional invariant's shape (the F5/PI1 false-green).
 *  Matches: rollback / rolls back / rolled back; "neither … persists/written/commits"; a
 *  transaction|commit|write that FAILS; "if either … fails"; or `atomic` paired with a failure/rollback. */
export function describesAtomicityRollback(desc: string): boolean {
  const d = desc.toLowerCase();
  return (
    /\broll\s*back\b|\brolls?\s*back\b|\brolled\s*back\b/.test(d) ||
    /\bneither\b[^.]*\b(persist|written|writes|commit|row|saved|inserted)\b/.test(d) ||
    /\b(transaction|commit|write|insert|update)\b[^.]*\bfail/.test(d) ||
    /\beither\b[^.]*\bfail/.test(d) ||
    (/\batomic/.test(d) && /\b(fail|roll|neither|both)\b/.test(d)) ||
    // READ-ONLY flavor of a `transactional` invariant: the operation runs in a read-only unit of work
    // (it performs NO writes), e.g. F5's PI25-count-read-only. Its correct covering test asserts the
    // transaction writes nothing / leaves the tables unchanged — a valid transactional shape, not an
    // atomicity/rollback one. Keyed narrowly (explicit read-only / writes-nothing / no-row-written) so
    // a mere incidental "unchanged" aside cannot satisfy a genuine atomicity invariant.
    /\bread[-\s]?only\b/.test(d) ||
    /\bwrites?\s+nothing\b/.test(d) ||
    /\bno\b[^.]*\b(row|write|insert|adjustment)s?\b[^.]*\b(written|inserted|created|persist|made)\b/.test(d)
  );
}

export function isMigrationReversibilityDescription(desc: string): boolean {
  // Match verb STEMS, not the bare lemma: the live wording is a GERUND ("Downgrading … then upgrading
  // head recreates …"), which `\bdowngrade\b` misses — the exact 0.4.10 lesson (reversibility detectors
  // must handle downgrade/downgrading/downgraded + upgrade/upgrading).
  const mentionsDowngrade = /\bdowngrad\w*/i;
  const reversibilityContext = /\bdowngrad\w*[\s\S]*?\bupgrad\w*|\breversib|\brecreat|\bdata preservation\b|\bsurvive[sd]?\b/i;
  return mentionsDowngrade.test(desc) && reversibilityContext.test(desc);
}

export function checkTestlistMigrationRevision(testListJson: string): ConformanceResult {
  let tl: { items?: Array<{ id?: string; description?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  // A migration-reversibility / data-preservation test that downgrades by a RELATIVE step
  // (`downgrade -1`, "single-step downgrade") is a time-bomb: it assumes the migration under
  // test is still `head`. The moment a LATER story adds a migration, `-1` reverts THAT newer
  // one instead, so the test's premise (revert the migration it targets) silently breaks — the
  // live S1 `t6` lap that cost an assess + a superseded-green turn once S2 added an index
  // migration. Pin the test to the migration-under-test's OWN revision instead.
  // Relative step: `downgrade -1` / `-N`, or an explicitly "single-step" / "one step" downgrade.
  const relativeStep = /\bdowngrade\s+-\s*\d+\b|\bsingle-step\s+(?:alembic\s+)?downgrade\b|\bdowngrade\s+(?:by\s+)?one\s+step\b/i;
  // Pinned-revision escape: names an explicit revision id / down_revision / "its own revision".
  const pinned = /\bdown_revision\b|\bits own revision\b|\bexplicit(?:ly)?\b[\s\S]{0,30}\brevision\b|\bdowngrade\s+(?:to\s+)?(?:revision\s+)?["'`]?[0-9a-f]{6,}/i;
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    const desc = it.description ?? "";
    if (!isMigrationReversibilityDescription(desc)) continue;
    if (relativeStep.test(desc) && !pinned.test(desc)) {
      violations.push(
        `test item ${it.id ?? "?"} is a migration-reversibility/data-preservation test that downgrades by a RELATIVE step ` +
          `("${desc.slice(0, 90)}…"). \`downgrade -1\` reverts whatever is HEAD, so it passes on the isolated experiment ` +
          `branch but silently targets the WRONG migration once a later story adds one (head moved). Pin it to the ` +
          `migration-under-test's OWN revision: downgrade to that revision's parent/down_revision (an explicit revision id), ` +
          `assert the schema change reverted, then upgrade head — never a relative \`downgrade -1\`.`,
      );
      if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/** The db-design.json schema_changes[] kinds that WARRANT a dedicated test: a
 *  structural change whose correctness a test-list item should assert (the migration
 *  round-trips reversibly; the index/constraint exists + behaves). add_column /
 *  alter_column ride the AC's own behavioral tests, not a dedicated schema assertion. */
const TEST_WORTHY_SCHEMA_CHANGE_KINDS = new Set(["create_table", "add_index", "add_constraint"]);

/** The id'd schema_changes[] from db-design.json as `{ id -> kind }`, for every entry
 *  that carries a stable id. Empty when db-design is absent/invalid or no entry is id'd
 *  (a legacy, un-id'd ledger) — which keeps the schema-change checks VACUOUS on
 *  back-compat corpora (they enforce only once the DBA emits ids per db-design.schema.json). */
function idedSchemaChanges(dbDesignJson: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!dbDesignJson) return out;
  try {
    const db = JSON.parse(dbDesignJson) as { schema_changes?: Array<{ id?: string; kind?: string }> };
    for (const sc of db.schema_changes ?? []) {
      if (sc && typeof sc.id === "string" && sc.id.length > 0 && typeof sc.kind === "string") out.set(sc.id, sc.kind);
    }
  } catch {
    /* invalid db-design reported by checkDbDesign */
  }
  return out;
}

/**
 * PRE-REFLECT orphan check (structural): a test-list item whose `schema_change_id`
 * references a schema_changes[] entry the DBA did NOT plan. This is the exact F1
 * defect — the test-strategist authored a migration test (T31/T32) for an index the
 * architect only "weighed" and the DBA never committed to the ledger — caught here,
 * deterministically, routed to the test-strategist to drop/fix it, BEFORE the LLM
 * reflect ever judges it against the architect's non-committal access_patterns nudge
 * (the wrong authority). The DBA's schema_changes ledger is the authority: a test may
 * only assert a change the DBA actually planned. Vacuous when the ledger is un-id'd
 * (legacy) or no item carries a schema_change_id, so existing corpora are unaffected.
 */
export function checkSchemaChangeOrphan(testListJson: string, dbDesignJson: string | undefined): ConformanceResult {
  const planned = idedSchemaChanges(dbDesignJson);
  if (planned.size === 0) return { ok: true }; // un-id'd ledger: nothing to reconcile against
  let tl: { items?: Array<{ id?: string; ac_id?: string; schema_change_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    const ref = it.schema_change_id;
    if (typeof ref !== "string" || ref.length === 0) continue;
    if (!planned.has(ref)) {
      violations.push(
        `test item ${it.id ?? "?"} references schema_change_id "${ref}", which is NOT a planned db-design.json ` +
          `schema_changes[] entry (the DBA did not commit that change). A migration/schema test may only assert a ` +
          `change the DBA planned: either DROP this test (it asserts a schema change that does not ship) or, if the ` +
          `change SHOULD ship, the DBA must add it to schema_changes[] first (the DBA owns the schema ledger — the ` +
          `architect's access_patterns are a non-committal nudge, not the authority).`,
      );
      if (typeof it.ac_id === "string") acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * PRE-REFLECT structural check: a migration-reversibility test (its description asserts a
 * downgrade/upgrade round-trip — isMigrationReversibilityDescription) MUST carry the
 * `schema_change_id` of the db-design.json schema_changes[] entry it exercises. Without the tag,
 * checkSchemaChangeOrphan has nothing to reconcile against the DBA's ledger, so a test premised on
 * a migration the DBA never planned (an index the architect only "weighed", a deferred change)
 * slips past the deterministic gate to the semantic reflect — the exact F1/S2 history (T37 asserts
 * the SC5 add-index reversibility but tags no schema_change_id). Forcing the tag routes such a test
 * back through the ledger authority: it names a planned change (ok), or an un-planned one
 * (checkSchemaChangeOrphan flags it), or it can name NONE because the DBA planned no such migration
 * (drop the test). Vacuous when the ledger is un-id'd (legacy), matching checkSchemaChangeOrphan's
 * back-compat gate, so existing corpora are unaffected.
 */
export function checkMigrationTestSchemaChangeTag(testListJson: string, dbDesignJson: string | undefined): ConformanceResult {
  const planned = idedSchemaChanges(dbDesignJson);
  if (planned.size === 0) return { ok: true }; // un-id'd ledger: nothing to reconcile against
  let tl: { items?: Array<{ id?: string; ac_id?: string; description?: string; schema_change_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    if (!isMigrationReversibilityDescription(it.description ?? "")) continue;
    if (typeof it.schema_change_id === "string" && it.schema_change_id.length > 0) continue;
    violations.push(
      `test item ${it.id ?? "?"} asserts a migration-reversibility round-trip but names no schema_change_id. A ` +
        `migration test must exercise a schema_change the DBA planned in db-design.json — tag it with that entry's id ` +
        `(e.g. "schema_change_id": "SC5-..."). If NO planned schema_changes[] entry covers it, the DBA did not commit ` +
        `that migration (an index/change the design defers): DROP the test rather than assert a migration the design ` +
        `never ships. Known schema_changes ids: ${[...planned.keys()].join(", ") || "(none)"}.`,
    );
    if (typeof it.ac_id === "string") acIds.add(it.ac_id);
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/** Column -> the story whose schema_change ADDS it, and column -> the story that DROPS it, parsed from
 *  the DBA ledger's `ADD COLUMN <c>` / `DROP COLUMN <c>` DDL in each change's `detail` (+ its
 *  `story_id`). The columns live in prose, so this reads the DDL verbs, not a structured field. */
function columnDeltaOwners(dbDesignJson: string | undefined): { addedBy: Map<string, string>; removedBy: Map<string, string> } {
  const addedBy = new Map<string, string>();
  const removedBy = new Map<string, string>();
  if (!dbDesignJson) return { addedBy, removedBy };
  try {
    const db = JSON.parse(dbDesignJson) as { schema_changes?: Array<{ story_id?: string; detail?: string }> };
    for (const sc of db.schema_changes ?? []) {
      const story = typeof sc.story_id === "string" ? sc.story_id : "";
      const detail = typeof sc.detail === "string" ? sc.detail : "";
      for (const m of detail.matchAll(/\bADD\s+COLUMN\s+["'`]?(\w+)/gi)) if (!addedBy.has(m[1].toLowerCase())) addedBy.set(m[1].toLowerCase(), story);
      for (const m of detail.matchAll(/\bDROP\s+COLUMN\s+["'`]?(\w+)/gi)) if (!removedBy.has(m[1].toLowerCase())) removedBy.set(m[1].toLowerCase(), story);
    }
  } catch {
    /* invalid db-design reported by checkDbDesign */
  }
  return { addedBy, removedBy };
}

/** True iff `desc` asserts `col` as the schema-diff DELTA `verb` ("added" | "removed") — the column name
 *  and the verb in the SAME clause (no `.`/`;`/`:` between), either order. So a description reading
 *  "<col> ... as added" or "added: <col>" matches, but "<col> still present/unchanged" (the correct
 *  present-on-parent phrasing) does NOT. */
function assertsSchemaDiffDelta(desc: string, col: string, verb: "added" | "removed"): boolean {
  const c = col.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${c}\\b[^.;:]*\\b${verb}\\b|\\b${verb}\\b[^.;:]*\\b${c}\\b`, "i").test(desc);
}

/**
 * A story's parent-aware schema diff compares its experiment branch against the FEATURE branch, which
 * already carries every PRIOR story's schema_changes. So a column a prior story added/dropped is
 * already on the parent and does NOT appear in THIS story's diff delta. A schema-diff test item for
 * story S that asserts a column as ADDED/REMOVED when that column's add/drop schema_change belongs to a
 * DIFFERENT story is therefore UNSATISFIABLE by construction: in an expand->contract (parallel-change)
 * feature the ADDED columns belong to the expand story's diff and the DROPPED column to the contract
 * story's, so a contract story claiming the expand story's columns as "added" can never green.
 * Deterministic over the closed column set (ADD/DROP COLUMN from the DBA ledger) + its owning
 * story — never a free-text matcher. Shifts the catch LEFT from the Navigator's build-time assess to
 * the test-strategist's in-turn self-check (self-correction at authoring). Conservative: only a column
 * genuinely owned by a different story's schema_change, asserted as the diff delta, trips it.
 */
export function checkSchemaDiffCrossStoryColumns(
  testListJson: string,
  dbDesignJson: string | undefined,
  story: string,
): ConformanceResult {
  const { addedBy, removedBy } = columnDeltaOwners(dbDesignJson);
  if (addedBy.size === 0 && removedBy.size === 0) return { ok: true };
  let tl: { items?: Array<{ id?: string; ac_id?: string; description?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    const desc = it.description ?? "";
    // Only a schema-DIFF assertion item (it names the diff whose added/removed delta it claims).
    if (!/\bschema[\s_]*diff\b|parent-aware[^.]*\bdiff\b/i.test(desc)) continue;
    for (const [col, byStory] of addedBy) {
      if (byStory && byStory !== story && assertsSchemaDiffDelta(desc, col, "added")) {
        violations.push(
          `test item ${it.id ?? "?"} asserts the parent-aware schema diff lists "${col}" as ADDED, but "${col}" is ` +
            `added by a schema_change of story "${byStory}" (not "${story}"). That column is already on the parent ` +
            `branch this diff compares against, so a correct migration for "${story}" yields added=[] for it — the ` +
            `assertion is unsatisfiable. Assert ONLY this story's own schema delta; a prior story's column is ` +
            `present/unchanged here, never "added".`,
        );
        if (typeof it.ac_id === "string") acIds.add(it.ac_id);
      }
    }
    for (const [col, byStory] of removedBy) {
      if (byStory && byStory !== story && assertsSchemaDiffDelta(desc, col, "removed")) {
        violations.push(
          `test item ${it.id ?? "?"} asserts the schema diff lists "${col}" as REMOVED, but it is dropped by story ` +
            `"${byStory}" (not "${story}") — not part of this story's own parent-aware diff (unsatisfiable).`,
        );
        if (typeof it.ac_id === "string") acIds.add(it.ac_id);
      }
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * The AC-layer analog of checkSchemaDiffCrossStoryColumns. A story's acceptance-criterion `then`
 * clause that references the parent-aware schema diff must state ONLY this story's own schema delta.
 * A prior story's added/dropped column already rides on the feature-branch parent the per-story diff
 * compares against, so an AC `then` claiming it as "added"/"removed" in THIS story's diff is
 * unsatisfiable by construction — the same defect the sibling test-list check catches, one artifact
 * layer upstream. It matters as its OWN check because a defective AC `then` is otherwise caught only
 * by the LLM reflect (the test-list check inspects the test-list, not the AC prose), and reflect is
 * unreliable for it: the spec-author's "split tracking_code INTO batch/serial" mental model keeps
 * re-authoring "the diff lists batch/serial added" even when a fresh test-list asserts them unchanged.
 * Same closed structured inputs as the test-list check (ADD/DROP COLUMN owners from the DBA ledger +
 * assertsSchemaDiffDelta) — never a free-text matcher. Conservative: fires only when the `then`
 * explicitly invokes the schema diff AND names a column a DIFFERENT story's schema_change owns as the
 * diff delta, so a feature-level AC that merely describes added columns (no diff framing) never trips.
 */
export function checkSchemaDiffCrossStoryColumnsInAcs(
  acs: Array<{ name: string; content: string }>,
  dbDesignJson: string | undefined,
  story: string,
): ConformanceResult {
  const { addedBy, removedBy } = columnDeltaOwners(dbDesignJson);
  if (addedBy.size === 0 && removedBy.size === 0) return { ok: true };
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const { content } of acs) {
    let ac: { id?: string; then?: string };
    try {
      ac = JSON.parse(content) as { id?: string; then?: string };
    } catch {
      continue; // a malformed AC is reported by checkArtifactConformance
    }
    const then = typeof ac.then === "string" ? ac.then : "";
    const id = typeof ac.id === "string" ? ac.id : "?";
    // Only an AC whose `then` names the schema DIFF whose added/removed delta it claims.
    if (!/\bschema[\s_]*diff\b|parent-aware[^.]*\bdiff\b/i.test(then)) continue;
    for (const [col, byStory] of addedBy) {
      if (byStory && byStory !== story && assertsSchemaDiffDelta(then, col, "added")) {
        violations.push(
          `AC ${id} \`then\` asserts the parent-aware schema diff lists "${col}" as ADDED, but "${col}" is ` +
            `added by a schema_change of story "${byStory}" (not "${story}"). That column is already on the parent ` +
            `branch this diff compares against, so a correct migration for "${story}" yields added=[] for it — the ` +
            `clause is unsatisfiable. State ONLY this story's own schema delta; a prior story's column is ` +
            `present/unchanged here, never "added".`,
        );
        acIds.add(id);
      }
    }
    for (const [col, byStory] of removedBy) {
      if (byStory && byStory !== story && assertsSchemaDiffDelta(then, col, "removed")) {
        violations.push(
          `AC ${id} \`then\` asserts the schema diff lists "${col}" as REMOVED, but it is dropped by story ` +
            `"${byStory}" (not "${story}") — not part of this story's own parent-aware diff (unsatisfiable).`,
        );
        acIds.add(id);
      }
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/**
 * FINALIZED-test-list coverage check (completeness; runs at the downstream test_list
 * gate alongside checkPersistenceCoverage, NOT pre-reflect — scenario coverage is still
 * being assigned at reflect time): every db-design.json schema_changes[] entry of a
 * test-worthy kind (create_table / add_index / add_constraint) must be referenced by
 * >=1 test-list item's `schema_change_id`. Closes the gap where a committed index or
 * constraint ships with NO reversibility/assertion test. Vacuous on an un-id'd ledger.
 */
export function checkSchemaChangeCoverage(testListJson: string, dbDesignJson: string | undefined): ConformanceResult {
  const planned = idedSchemaChanges(dbDesignJson);
  if (planned.size === 0) return { ok: true };
  const testWorthy = [...planned.entries()].filter(([, kind]) => TEST_WORTHY_SCHEMA_CHANGE_KINDS.has(kind)).map(([id]) => id);
  if (testWorthy.length === 0) return { ok: true };
  let tl: { items?: Array<{ schema_change_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const covered = new Set((tl.items ?? []).map((i) => i.schema_change_id).filter((x): x is string => typeof x === "string" && x.length > 0));
  const uncovered = testWorthy.filter((id) => !covered.has(id));
  if (uncovered.length > 0) {
    return {
      ok: false,
      violations: [
        `schema_changes[] entr(y/ies) with no covering test-list item (schema_change_id): ${uncovered.join(", ")} ` +
          `(a create_table / add_index / add_constraint the DBA committed needs >=1 test asserting it — a migration ` +
          `reversibility round-trip, or the index/constraint's behavior against the real branch; see test-strategy.md)`,
      ],
    };
  }
  return { ok: true };
}

/**
 * F2 single-source guard: the architect declares each API endpoint's response SHAPE
 * once in architecture.json api_contracts[], and every AC that asserts an API response
 * references it via api_contract_id instead of re-describing the shape in prose. This
 * makes the S3 defect — AC3's notes claiming a top-level `par_level:null` envelope while
 * AC1/AC4 said a bare list, a self-contradiction the LLM reflect had to catch + bounce —
 * impossible by construction (one declaration). This check is the backstop that the
 * single-sourcing is honored: (1) the architect's own ledger is self-consistent — no two
 * contracts for the same (method, path, query) with a DIFFERENT shape; (2) no AC
 * references an undeclared endpoint. Vacuous when no api_contracts are declared (a
 * feature with no API surface, or a legacy architecture), so existing corpora are
 * unaffected until the architect adopts the contract.
 */
export function checkApiContractConsistency(architectureJson: string, acJsons: string[]): ConformanceResult {
  let arch: { api_contracts?: Array<{ id?: string; method?: string; path?: string; query?: string[]; shape?: string }> };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  const contracts = (arch.api_contracts ?? []).filter((c) => c && typeof c.id === "string" && c.id.length > 0);
  if (contracts.length === 0) return { ok: true };
  const violations: string[] = [];
  const acIds = new Set<string>();
  const idSet = new Set<string>();
  const shapesByEndpoint = new Map<string, Set<string>>();
  for (const c of contracts) {
    idSet.add(c.id as string);
    const q = Array.isArray(c.query) && c.query.length ? "?" + [...c.query].sort().join("&") : "";
    const key = `${c.method ?? "?"} ${c.path ?? "?"}${q}`;
    const shapes = shapesByEndpoint.get(key) ?? new Set<string>();
    if (typeof c.shape === "string") shapes.add(c.shape);
    shapesByEndpoint.set(key, shapes);
  }
  for (const [key, shapes] of shapesByEndpoint) {
    if (shapes.size > 1) {
      violations.push(
        `endpoint ${key} is declared with conflicting response shapes (${[...shapes].join(" vs ")}) across ` +
          `api_contracts[] — an endpoint has ONE top-level response shape; declare it exactly once so the ACs that ` +
          `reference it cannot disagree (the S3 par_level envelope-vs-bare-list contradiction).`,
      );
    }
  }
  for (const acJson of acJsons) {
    let ac: { id?: string; api_contract_id?: string };
    try {
      ac = JSON.parse(acJson);
    } catch {
      continue; // a malformed AC is reported by the acs-conformance gate
    }
    const ref = ac.api_contract_id;
    if (typeof ref !== "string" || ref.length === 0) continue;
    if (!idSet.has(ref)) {
      violations.push(
        `AC ${ac.id ?? "?"} references api_contract_id "${ref}", which is not a declared architecture.json ` +
          `api_contracts[] entry (declare the endpoint there, or fix the reference — the shape is single-sourced there, not in the AC).`,
      );
      if (typeof ac.id === "string") acIds.add(ac.id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}

/** HTTP methods whose api_contract is a backend WRITE — the only endpoints a required REQUEST
 *  field can gate a submit on. A GET has no required request-body field to reconcile, so scoping
 *  to these eliminates the pure-read false-positive class. Local on purpose: the dependency
 *  direction is gates -> validators, so this never imports from consort/gates. */
const REQUEST_MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Cross-story REQUEST-CONTRACT reconciliation (the actor-required-on-EP4-broke-S1/S2 class).
 * When a later story makes a request field REQUIRED on a shared MUTATION endpoint, every EARLIER
 * story whose AC writes that endpoint must have reconciled its fixtures to supply the field — else
 * those prior-story tests 422 at the full-feature verify (the silent cross-story deploy-verify HIL).
 *
 * DETERMINISTIC — uses ONLY structured signals, never given/when/then or test-body prose:
 *   - `api_contracts[].request_fields[].{name,required,since_story,reconciled_stories}` (the contract),
 *   - each AC's `api_contract_id` + its owning story (writers), and
 *   - `storyOrder` (feature-spec.json `stories[]`) to tell a PRIOR writer from a LATER one.
 *
 * For each MUTATION contract C and each request field F with `required:true`:
 *   1. F must declare `since_story` (the story that made it required) — else a violation. A field
 *      required from the endpoint's inception sets `since_story` to its ORIGIN story, so it has no
 *      prior writers and passes; this keeps the check no-false-positive while still forcing the
 *      machine-readable provenance (the record whose ABSENCE let the original defect stay prose).
 *   2. priorWriters = writer stories ordered BEFORE `since_story`. Later writers are excluded (the
 *      field was already required when they were designed). An unknown story order is treated as
 *      "not-before" (conservative: only flag a writer we can confirm is prior).
 *   3. Each prior writer NOT in F.reconciled_stories is a violation naming C, F, since_story, and the
 *      unreconciled writer's AC — resolve by supplying F in that story's fixtures + listing it in
 *      reconciled_stories, or make F `required:false`.
 * Vacuous (ok) when no contract declares request_fields (back-compat).
 */
export function checkRequestFieldReconciliation(
  architectureJson: string,
  acsByStory: Array<{ story: string; acJson: string }>,
  storyOrder: string[],
): ConformanceResult {
  let arch: {
    api_contracts?: Array<{
      id?: string;
      method?: string;
      request_fields?: Array<{ name?: string; required?: boolean; since_story?: string; reconciled_stories?: string[] }>;
    }>;
  };
  try {
    arch = JSON.parse(architectureJson);
  } catch {
    return { ok: true }; // invalid architecture reported elsewhere
  }
  const contracts = (arch.api_contracts ?? []).filter(
    (c) => c && typeof c.id === "string" && Array.isArray(c.request_fields) && c.request_fields.length > 0,
  );
  if (contracts.length === 0) return { ok: true }; // no structured request contract declared — vacuous

  // writersByContract: the set of stories whose ACs reference each contract id.
  const writersByContract = new Map<string, Set<string>>();
  const acIdsByContractWriter = new Map<string, string>(); // `${contractId}|${story}` -> a representative AC id (for the message)
  for (const { story, acJson } of acsByStory) {
    let ac: { id?: string; api_contract_id?: string };
    try {
      ac = JSON.parse(acJson);
    } catch {
      continue; // a malformed AC is reported by the acs-conformance gate
    }
    const ref = ac.api_contract_id;
    if (typeof ref !== "string" || ref.length === 0) continue;
    const set = writersByContract.get(ref) ?? new Set<string>();
    set.add(story);
    writersByContract.set(ref, set);
    const key = `${ref}|${story}`;
    if (!acIdsByContractWriter.has(key) && typeof ac.id === "string") acIdsByContractWriter.set(key, ac.id);
  }

  const orderIdx = (s: string): number => {
    const i = storyOrder.indexOf(s);
    return i < 0 ? Number.POSITIVE_INFINITY : i;
  };

  const violations: string[] = [];
  const flaggedAcIds = new Set<string>();
  for (const c of contracts) {
    if (!REQUEST_MUTATION_METHODS.has(String(c.method ?? "").toUpperCase())) continue;
    const writers = writersByContract.get(c.id as string) ?? new Set<string>();
    for (const f of c.request_fields ?? []) {
      if (f?.required !== true || typeof f.name !== "string" || f.name.length === 0) continue;
      const since = f.since_story;
      if (typeof since !== "string" || since.length === 0) {
        violations.push(
          `${c.id}.request_fields "${f.name}" is required:true but declares no since_story — set since_story to the story that made it required (its ORIGIN story if required from the start), so prior writer stories can be reconciled (checkRequestFieldReconciliation).`,
        );
        continue;
      }
      // A since_story outside THIS feature's story order made the field required in an EARLIER feature
      // (the contract was carried forward), so every writer here was designed after it became required:
      // none is prior. orderIdx's "unknown = +Infinity" (right for an unknown WRITER: not confirmed
      // prior) made every writer prior to an unknown since_story (Action Tracker F5: EP5 "description"
      // since F2's S1-add-action flagged F5's own S3 and rejected the deploy gate).
      if (!storyOrder.includes(since)) continue;
      const sinceIdx = orderIdx(since);
      const reconciled = new Set(Array.isArray(f.reconciled_stories) ? f.reconciled_stories : []);
      const unreconciled = [...writers].filter((w) => w !== since && orderIdx(w) < sinceIdx && !reconciled.has(w)).sort();
      for (const w of unreconciled) {
        const acId = acIdsByContractWriter.get(`${c.id}|${w}`);
        violations.push(
          `${c.id} requires request field "${f.name}" from ${since} on, but prior writer story ${w}` +
            `${acId ? ` (AC ${acId})` : ""} writes this endpoint without reconciling it — supply "${f.name}" in ${w}'s ` +
            `fixtures and add ${w} to ${c.id}.request_fields "${f.name}".reconciled_stories, or make the field required:false.`,
        );
        if (acId) flaggedAcIds.add(acId);
      }
    }
  }
  return violations.length === 0
    ? { ok: true }
    : { ok: false, violations, ...(flaggedAcIds.size ? { acIds: [...flaggedAcIds] } : {}) };
}

export function checkClientKindLayerCoherence(testListJson: string, acLayerById: Record<string, string>): ConformanceResult {
  let tl: { items?: Array<{ id?: string; kind?: string; ac_id?: string }> };
  try {
    tl = JSON.parse(testListJson);
  } catch (err) {
    return { ok: false, violations: [`test-list.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
  }
  const violations: string[] = [];
  const acIds = new Set<string>();
  for (const it of tl.items ?? []) {
    // Both UI test kinds — `client` (Playwright e2e) and `component` (isolated Vitest) — render UI,
    // so neither can verify a backend (API/service/Infra) AC's contract; only an `E2E`-layer (UI) AC.
    if ((it.kind !== "client" && it.kind !== "component") || typeof it.ac_id !== "string") continue;
    const layer = acLayerById[it.ac_id];
    if (layer !== undefined && layer !== "E2E") {
      violations.push(
        `test ${it.id ?? "?"} is kind:"${it.kind}" but anchored to ${it.ac_id} (layer: ${layer}) – a client-side UI test (it renders a component) cannot verify a backend ${layer} AC's contract. Cover the clause in a behavior/fitness test at the ${layer} boundary (e.g. an API integration assertion on a non-error 2xx response) or re-slice the AC; never tag a client/component test to a backend-layer AC.`,
      );
      acIds.add(it.ac_id);
    }
  }
  return violations.length === 0 ? { ok: true } : { ok: false, violations, acIds: [...acIds] };
}
