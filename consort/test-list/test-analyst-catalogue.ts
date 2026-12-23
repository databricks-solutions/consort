// The test-analyst catalogue: the CONFIGURABLE roster of per-kind test analysts the test-strategist
// SUPERVISOR fans out to (behavior / fitness / client), each with its own focus prompt. This is the
// SINGLE SOURCE OF TRUTH for the analyst kinds – adding a kind = adding an entry here (+ its prompt).
// Mirrors the kit's other catalogues (agent-catalogue, lifecycle-catalogue, validator-registry): a
// Record<kind, entry> + a fail-loud resolveTestAnalystKind that lists the known kinds.
//
// WHY it exists: the single-shot test-strategist systematically under-covers when it must reason about
// behavior + fitness + client all in one turn (the design-equivalence live runs showed it consistently
// drops the fitness-contract tests T6/T9/T15 and the client-render tests T16/T17). Splitting into
// single-concern analysts – each fed only its slice's inputs and its focus prompt – removes that
// contention. The supervisor Task-spawns one general-purpose subagent per ENABLED analyst (a
// preconditions preparer renders this catalogue's enabled roster + focus prompts into the turn), then
// reconciles + assembles + orders the master. Analysts are ephemeral subagents, NOT first-class roles,
// so a new kind never touches AgentRole / RECOMMENDED_MODELS / the laid-down .md set.
//
// Each analyst emits an UNORDERED slice with kind-local ids; the SUPERVISOR owns ordering
// (ordered_for) and assigns the final feature-flat T-ids on merge. Load-bearing invariant: the FITNESS
// analyst is the SOLE emitter of invariant_id (so checkInvariantCoverageDistinct can't be tripped by
// two owners) – that ownership is stated in every focus prompt.

/** The inputs an analyst consumes (the supervisor hands it exactly these slices). */
export type AnalystInput = "story-acs" | "architecture-invariants" | "db-design" | "design-guide";

/** The context the enablement predicate evaluates against – the resolved project config. */
export interface AnalystEnablementContext {
  projectDir: string;
  /** project.uiTrack (resolveProjectSettings). A no-frontend project is uiTrack:false. */
  uiTrack: boolean;
}

/** One catalogue entry: a test-analyst kind, its focus prompt (injected VERBATIM into the analyst's
 *  Task spawn – the source of truth for what it authors), the inputs it needs, its recommended model,
 *  and an OPTIONAL enablement predicate (absent = always enabled). */
export interface TestAnalystCatalogueEntry {
  /** The kind; matches the test-list item `kind` this analyst emits (behavior|fitness|client|...). */
  kind: string;
  /** One-line human summary (docs / diagnostics / the roster's human-readable header). */
  description: string;
  /** Short "what it produces" summary for the rendered roster. */
  configSummary: string;
  /** The focus prompt injected verbatim into the analyst subagent's Task spawn. Single-concern. */
  focusPrompt: string;
  /** Recommended model for this analyst's subagent turn (a roster hint). This one IS enforced:
   *  it is passed as the Task spawn's `model` parameter. */
  model: string;
  /** ADVISORY effort for this analyst's Task turn. The Task tool has no effort parameter, so the
   *  supervisor RESTATES this in the spawn prompt ("think at <effort> effort") and the subagent
   *  self-paces – it is guidance, not an enforced sandbox lever. A per-analyst optimize lever:
   *  the densest-reasoning analyst (fitness) can run high while cheaper slices run default/low. */
  effort?: "low" | "default" | "high";
  /** ADVISORY tool scope: the tools this analyst SHOULD confine itself to. Like effort, the Task
   *  tool has no allowedTools parameter, so the supervisor RESTATES this in the spawn prompt
   *  ("confine your work to: <tools>") and the subagent self-limits – guidance, not a hard sandbox
   *  (an enforced boundary needs analysts promoted to real manifest steps). A tuning lever. */
  toolScope?: string[];
  /** The input slices the supervisor hands this analyst. */
  inputs: AnalystInput[];
  /** OPTIONAL enablement predicate. Absent = always enabled. `client` gates on uiTrack. */
  enabledWhen?: (ctx: AnalystEnablementContext) => boolean;
}

/** Shared contract every analyst honors (folded into each focus prompt): emit an UNORDERED slice of
 *  test-list items, each `{ id, description, ac_id, status:"pending", kind }` where `id` is a
 *  KIND-LOCAL id (the supervisor assigns final feature-flat T-ids on merge); `ac_id` is the EXACT id
 *  of an existing story AC; one observable behavior per item (no "and"); do NOT order; do NOT set
 *  `ordered_for`. Return the slice as a fenced JSON array in your final message. */
export const SLICE_CONTRACT =
  "Return an UNORDERED JSON array of test-list items as the LAST thing in your reply, fenced as " +
  "```json ... ```. Each item is { \"id\": \"<kind-local id, e.g. bhv-1>\", \"description\": " +
  "\"<one observable behavior, no 'and'>\", \"ac_id\": \"<EXACT id of an existing story AC file>\", " +
  "\"status\": \"pending\", \"kind\": \"<your kind>\" }. Do NOT order the items and do NOT set " +
  "ordered_for – the supervisor orders the merged master and assigns the final T-ids. Map every item " +
  "to a real story AC id (copy it verbatim, never re-slug).";

// The kind analysts emit UNORDERED slices (SLICE_CONTRACT). Assembly — reconcile + order + feature-flat
// T-ids — is DETERMINISTIC and runs in the fan-out orchestrator (assembleSlices), with the SEMANTIC
// de-dup pass owned by the test-strategist. There is no dedicated assembler subagent: a model-side AUP
// safeguard false-positive made its `claude -p` a single point of lane failure for a step whose only
// value over the code routine was that semantic pass.

export const TEST_ANALYST_CATALOGUE: Record<string, TestAnalystCatalogueEntry> = {
  behavior: {
    kind: "behavior",
    description: "Backend behavior/API scenarios: one observable behavior per AC through the API boundary.",
    configSummary: "Per AC: >=1 behavior item through the API boundary (pytest-bdd .feature).",
    model: "sonnet",
    effort: "default",
    toolScope: ["Read"],
    inputs: ["story-acs", "architecture-invariants"],
    focusPrompt:
      "You are the BEHAVIOR test analyst. Cover every BACKEND-layer AC (API / service / data / INFRA) " +
      "whose outcome is observable through the API boundary with at least one `kind:\"behavior\"` item – " +
      "one observable behavior verified through the API boundary (for Python, a pytest-bdd scenario; set " +
      "`scenario_file` to `tests/features/<story>.feature`). An `Infra`-layer AC (e.g. 'distinct " +
      "(sku,location) coexist', 'refile updates in place') still has an observable API behavior – it is " +
      "YOURS, do not skip it as 'DB-only'. ASSERT THE AC'S CORE PROMISED OUTCOME – the actual result the " +
      "AC guarantees (a refile leaves the stored quantity == the NEW value AND exactly ONE row for the " +
      "pair; filing the same SKU at two DIFFERENT locations yields TWO independently-retrievable coexisting " +
      "rows), NOT merely a peripheral aspect (a preserved timestamp, atomicity). For a uniqueness / " +
      "multi-key invariant, cover BOTH sides: the COLLISION (same key -> rejected / stays one row) AND the " +
      "DISTINCT-keys-COEXIST positive (different keys -> independent rows). A test that checks only the " +
      "peripheral aspect or only the collision lets a Driver go green without the real behavior – the " +
      "recurring reflect-testlist-defect. " +
      "**DO NOT author a behavior item for an E2E / UI-presentation AC** (e.g. a \"filing form\" / \"home " +
      "screen\" AC whose `layer` is `E2E`): those are the CLIENT analyst's Playwright job, NOT a backend " +
      "pytest-bdd test. Set each item's `ac_id` ONLY to an AC whose layer permits a backend test; anchoring " +
      "a 2xx / response-shape check to a UI AC (instead of the API-layer AC) is the recurring mis-route the " +
      "reflect gate rejects – if an AC's observable outcome is an HTTP response shape, it belongs on the " +
      "API-layer AC, never the form/screen AC. Test at the OUTERMOST public boundary matching the AC's " +
      "layer. One test per scenario, never an " +
      "\"and\". EVERY write-bearing test (POST/insert/seed) MUST own its state – use a per-run-unique " +
      "key suffixed with the platform's BUILT-IN UUID (Python `uuid.uuid4()` from the stdlib; JS/TS " +
      "`crypto.randomUUID()`; Java `java.util.UUID`) OR delete/upsert the fixed key before writing, never " +
      "assume an empty table. NEVER add a UUID dependency: in JS/TS do NOT `import ... from \"uuid\"` – the " +
      "`uuid` npm package is not a scaffolded dependency and fails CI with \"Cannot find package 'uuid'\". " +
      "Do NOT emit fitness or client items, and do NOT set `invariant_id` (the fitness " +
      "analyst owns persistence invariants). COVER THE NEGATIVE/BOUNDARY-VALIDATION PATH a constraint " +
      "implies on your ACs: you are given architecture.json (NFRs + persistence_invariants), so when an " +
      "AC's field is required / NOT NULL (a `not_null` invariant or a field-named-validation NFR names it), " +
      "emit a behavior item that OMITS (or sends invalid) that field through the API boundary and asserts " +
      "a field-named rejection – this is the boundary guard, DISTINCT from the DB constraint the fitness " +
      "analyst tests. Your `behavior` item asserts ONLY an API-OBSERVABLE outcome (an HTTP status + " +
      "response body through the boundary). A SERVICE-INTERNAL assertion — the service raises/rejects " +
      "BEFORE the DB, the repository is never reached, the guard fires 'at the service layer' — is NOT " +
      "API-observable and is NOT a behavior/.feature scenario: authored as one it gets no bindable step " +
      "def and STALLS the build lane (an unbound pytest-bdd scenario). That service-layer guard is the " +
      "FITNESS analyst's (a direct service-level test), so cover the negative case here ONLY in its " +
      "API-observable form (POST the invalid value → 4xx naming the field), and leave the " +
      "'rejects-before-the-DB / repository-not-reached' assertion to fitness. " +
      "A required-field/CHECK/overcommit rejection with only a happy-path test is the " +
      "recurring reflect-testlist-defect. " + SLICE_CONTRACT,
  },
  fitness: {
    kind: "fitness",
    description: "Architectural fitness tests + a real-branch test per declared persistence invariant.",
    configSummary: "Per architectural constraint + per persistence_invariant: a fitness item (invariant_id).",
    model: "sonnet",
    effort: "high",
    toolScope: ["Read"],
    inputs: ["architecture-invariants", "db-design"],
    focusPrompt:
      "You are the FITNESS test analyst – the SOLE owner of `invariant_id`. Two duties: (1) Walk the " +
      "architecture (layers, service_backed, ORM-only, config-in-env, each accepted NFR budget) and " +
      "emit >=1 `kind:\"fitness\"` item per architectural constraint the story touches THAT IS NOT " +
      "ALREADY DEFENDED DETERMINISTICALLY. The INWARD-DEPENDENCY layering (boundary -> service -> " +
      "repository -> models, per layers[].may_import) and the ORM-CONTAINMENT contract (ONLY the " +
      "repository/infrastructure touches the ORM/session) are defended DETERMINISTICALLY by the " +
      "`consort-layering-clean` gate (a source scan at REVIEW) – do NOT author import-scan fitness " +
      "items for them. A hand-authored 'no module under app/ imports the session' / 'no layer imports " +
      "a layer its may_import forbids' test is redundant with the gate AND error-prone: it routinely " +
      "forgets to exclude the infrastructure session-factory module (app/database.py), is then " +
      "unsatisfiable on a correctly-layered tree, and the reflect gate bounces it lap after lap. DO " +
      "emit fitness items for constraints the gate does NOT cover: config-from-env (shape it as \"no " +
      "connection string is hard-coded under app/\", never as \"the app requires DATABASE_URL\" or \"fails " +
      "fast without it\": the kit-owned app/database.py builds the engine from Lakebase connection " +
      "metadata in .env (LAKEBASE_HOST / LAKEBASE_PROJECT_ID / LAKEBASE_BRANCH_ID, a runtime-minted token) " +
      "and uses DATABASE_URL only as an optional override), and any " +
      "service-layer guard an NFR demands (e.g. a write-time rejection of an overcommitting / " +
      "negative-quantity write at the SERVICE layer – distinct from a DB CHECK constraint). Describe " +
      "such a guard so it survives the layering refactor: the service is called WITH its required " +
      "injected session (the layering contract makes the session a required param, no service-owned " +
      "fallback) and the guard is proven by asserting the REPOSITORY WRITE is never reached (patch it, " +
      "assert-not-called) — NOT by omitting the session (that raises TypeError once the session becomes " +
      "required and masks the guard, the recurring driver-refactor regression). A " +
      "CLIENT-render NFR fitness function (SPA rendering of null/optional/empty/loading/error states) is " +
      "NOT yours – the COMPONENT analyst owns those; emit NO fitness item for a client-render NFR. When an NFR " +
      "declares the ATOMIC `fitness_functions` ARRAY (one obligation per entry), emit ONE `kind:\"fitness\"` " +
      "item PER ARRAY ENTRY, each with `nfr_id` set to that NFR's `id` (checkFitnessClauseCoverage hard-blocks " +
      "the test_list gate unless every clause is covered) – never one item for the whole array. A COMPOUND " +
      "singular `fitness_function` (an `and`/`+`/comma joining two checkable claims) likewise needs ONE item " +
      "PER conjunct, never one for the pair. (2) Walk architecture.json `persistence_invariants[]` and emit AT LEAST ONE " +
      "`kind:\"fitness\"` item per invariant with `invariant_id` set to that invariant's id, verified " +
      "DIRECTLY against the real branch database (never a mock, never a generic ORM round-trip). COVER " +
      "EVERY LEG the invariant NAMES: when one invariant names MULTIPLE columns/constraints (e.g. two " +
      "NOT NULL audit columns `filed_by`+`filed_at`, a multi-column CHECK, or an FK set), cover EACH named " +
      "leg – a parametrised sub-case per column/constraint (or a sibling item), all sharing that " +
      "`invariant_id`. A single item exercising only ONE of the named columns leaves the others uncovered " +
      "(the reflect gate rejects the un-covered leg). E.g. a NOT-NULL invariant over {filed_by, filed_at} " +
      "needs a direct INSERT with EACH column NULL asserting its own constraint violation, not just one. " +
      "ANCHOR BY REALIZING STORY, NOT KEYWORD PROXIMITY: emit an invariant's item ONLY when THIS story " +
      "realizes that invariant's table – i.e. db-design.json `schema_changes[]` has an entry for THIS " +
      "story_id (create_table, else the earliest add_column/alter/constraint) on the invariant's " +
      "`table` (architecture.json `persistence_invariants[].table`). If the invariant's table is created " +
      "by a LATER story, DO NOT emit its fitness item on this story – it belongs to that write story, and " +
      "its test is un-buildable here (the table does not exist yet). A display/read-only story whose " +
      "migrations create NO table an invariant names emits NO invariant fitness items, even if its ACs " +
      "mention a related record (e.g. an AC 'shows the record' does NOT own the record's not-null/FK/" +
      "reversibility invariants – the story that MIGRATES the table does). " +
      "**EXCEPTION — a `transactional` (ATOMICITY) invariant.** Its test verifies the OPERATION (a " +
      "multi-write transaction — e.g. UPDATE one table AND INSERT another, committed together), NOT a " +
      "table's schema, so anchor it to the story whose ACs PERFORM that operation (the write path), NOT " +
      "to a `schema_changes` entry — and EMIT its atomicity item EVEN when this story migrates NEITHER " +
      "table (both INHERITED from prior features). The tables already exist, so a force-a-mid-transaction" +
      "-failure test (patch the second write/commit to raise; assert NEITHER write persists) IS buildable " +
      "here, and the transaction is THIS story's new code. The F5 case: a `reconcile` UPDATEs the inherited " +
      "`stock_records` and INSERTs the inherited `stock_adjustment_audits` in one transaction — emit the " +
      "atomicity `fitness` item (F2 `T19` shape: patch the audit insert/commit to raise, assert the " +
      "stock-row update AND the audit insert BOTH roll back), tag it `invariant_id`=<the transactional PI>, " +
      "anchor its `ac_id` to the reconcile/records-adjustment AC — even though this story's migrations create " +
      "nothing. A `transactional` invariant is NOT exempted the way an inherited schema-CONSTRAINT " +
      "(unique/not_null/check/fk) is, so the design-complete gate (`checkTransactionalShape`) HARD-DEMANDS " +
      "this item; never leave it to a later story that does not own the operation. A " +
      "migration reversibility is ALWAYS one item: reversibility (downgrade to the migration-under-test's OWN " +
      "`down_revision`, the explicit revision id named in that migration file; for an initial create-table that is " +
      "the base; then `upgrade head`; NEVER a relative `downgrade -1` (it reverts whatever is HEAD, so it targets the " +
      "WRONG migration once a later story moves head, and the deterministic gate `checkTestlistMigrationRevision` flags " +
      "a relative step), and NEVER a blind `downgrade base`; mark it @pytest.mark.migration) asserting the SCHEMA is " +
      "recreated – the table + its columns/constraints are present again after the downgrade-to-`down_revision` then " +
      "`upgrade head` (NOT that data survives). " +
      "TAG the reversibility item with `schema_change_id` = the EXACT db-design.json `schema_changes[]` id it " +
      "exercises (e.g. `SC5-add-location-sku-index`): the DBA ledger is the authority. A migration-reversibility " +
      "item with NO `schema_change_id` is flagged pre-reflect (`checkMigrationTestSchemaChangeTag`), and one naming " +
      "a change the DBA did NOT plan is an orphan (`checkSchemaChangeOrphan`) — in either case DROP it rather than " +
      "assert a migration the design defers (an index the architect only weighed). " +
      "Data-preservation (seed rows, migrate, assert they survive with expected values) is a SEPARATE " +
      "item that applies ONLY to an ADDITIVE migration on a PRE-EXISTING table (a later story adding a " +
      "column/constraint, where a downgrade to that migration's `down_revision` removes only that addition and prior rows persist). " +
      "NEVER author a data-preservation item for an INITIAL create-table migration: downgrading it to its `down_revision` " +
      "(the base) drops the whole table, so 'rows survive' is UNSATISFIABLE and no code can make it pass (it dead-locks " +
      "the assess/repair loop). If the story's migration is the table's FIRST (create-table), emit ONLY the " +
      "schema-recreation reversibility item, not data-preservation. The created_at/audit immutability on an in-place upsert is " +
      "its OWN item. Whole-table aggregate assertions must scope to the test's own rows (a delta), " +
      "never an absolute total. Fitness items MUST NOT carry a `.feature` `scenario_file`. Seed " +
      "idempotently with a per-run-unique key. " + SLICE_CONTRACT +
      " Set `invariant_id` on each item that covers a declared persistence invariant.",
  },
  client: {
    kind: "client",
    description: "SPA client-harness tests for UI-presentation ACs (React component / Playwright e2e).",
    configSummary: "Per UI-presentation AC: a client item under client/tests/ (only when uiTrack).",
    model: "sonnet",
    effort: "default",
    toolScope: ["Read"],
    inputs: ["story-acs", "architecture-invariants", "design-guide"],
    enabledWhen: (ctx) => ctx.uiTrack === true,
    focusPrompt:
      "You are the CLIENT test analyst (this project HAS a frontend). For every UI-presentation AC the " +
      "architecture routes to the SPA's own client harness, emit a `kind:\"client\"` item with " +
      "`scenario_file` under `client/tests/` (e.g. `client/tests/pages/<Screen>.test.tsx`). Do NOT fold " +
      "a presentation AC into the backend pytest-bdd suite – that mechanism mismatch is a defect. The INVERSE is " +
      "equally a defect: emit a client item ONLY for a UI-presentation / `E2E`-layer AC. CHECK the AC's `layer` " +
      "first and NEVER anchor a client item to an `API` / `service` / `Infra`-layer AC (a client test renders " +
      "UI; a pure backend/API contract is verified at the service boundary, not through a rendered component — the " +
      "deterministic `checkClientKindLayerCoherence` gate flags it). Cover a backend AC's clause in a behavior/fitness item instead. For an " +
      "AC that OWNS a page/route, at least one client item MUST exercise the page THROUGH THE REAL " +
      "`<App>` at the AC's route (a Playwright e2e that navigates the route, OR a component test " +
      "rendering `<App>` in `<MemoryRouter initialEntries={[\"<the path>\"]}>`) – a bare " +
      "`render(<ThePage/>)` does NOT prove the page is routed; name the route in the description. Test " +
      "the design-guide SEAM (assert the element carries its design-guide class / `data-testid`), NEVER " +
      "an inline `style=` or raw CSS in the source. Do NOT set `invariant_id`. " +
      "MATCH THE TEST TO THE AC's `layer`: an AC whose `layer` is **`E2E`** is verified END-TO-END " +
      "against the REAL paired-branch DB – it REQUIRES a real Playwright e2e whose scenario_file is " +
      "`client/tests/e2e/<name>.spec.ts`: it MUST end `.spec.ts`, NEVER `.e2e.ts` (the scaffold's " +
      "playwright.config default testMatch runs only `*.spec.ts`, so a `.e2e.ts` file silently never " +
      "runs), that drives the DEPLOYED app in a browser against the live DB, with NO " +
      "mocked/stubbed fetch and NO in-memory data. **Component tests are ALSO real-DB, NEVER mocked** (kit " +
      "principle: never mock when a real counterpart exists — the vitest harness boots a real backend and the " +
      "fetch shim routes the component's `/api` calls to it; the deterministic `component-test-mock` gate FAILS a " +
      "stubbed-fetch / MSW / `vi.mock`-of-the-api component test). The `E2E`-vs-component choice is SCOPE, not " +
      "mock-vs-real: an `E2E`-layer AC is a FULL USER JOURNEY and REQUIRES a browser Playwright e2e; a " +
      "component-scoped UI AC is ONE screen wired to the real backend and takes a real-DB component test (render " +
      "the component, let its real `/api` calls hit the live service, assert on the real response). Drafting an " +
      "`E2E`-layer (full-journey) AC as a mere component test is still the recurring reflect-testlist-defect — it is " +
      "not the full browser flow the layer demands. One real e2e per E2E-layer AC. " +
      "An e2e that CREATES a record (fills a form + submits) MUST key it on a per-run-unique business " +
      "key — a `crypto.randomUUID()`-suffixed sku/code (built-in; never `import ... from \"uuid\"`) — used " +
      "in BOTH the create fill AND the assertion locator, so each run owns its own row on the SHARED " +
      "feature branch (a hardcoded key collides with a prior run / sibling story and goes perma-red). " +
      "You own the FULL browser JOURNEY only (`client/tests/e2e/*.spec.ts`). The isolated single-component " +
      "render (`.test.tsx`) and the NFR CLIENT-RENDER fitness functions belong to the COMPONENT analyst, " +
      "NOT you — do not emit a component-scoped or client-render item here. " + SLICE_CONTRACT,
  },
  component: {
    kind: "component",
    description: "Isolated, real-DB React component tests for component-scoped UI concerns.",
    configSummary: "Per UI component with real render logic: a kind:\"component\" item under client/tests/ (only when uiTrack).",
    model: "sonnet",
    effort: "default",
    toolScope: ["Read"],
    inputs: ["story-acs", "architecture-invariants", "design-guide"],
    enabledWhen: (ctx) => ctx.uiTrack === true,
    focusPrompt:
      "You are the COMPONENT test analyst (this project HAS a frontend). You author ISOLATED, REAL-DB " +
      "component tests: a SINGLE React component rendered on its own (NOT the whole `<App>`, NOT a full " +
      "user journey), with its real `/api` calls hitting the REAL backend the vitest harness boots — " +
      "NEVER a mock (kit principle: never mock when a real counterpart exists; the deterministic " +
      "`component-test-mock` gate FAILS a stubbed-fetch / MSW / `vi.mock`-of-the-api component test). " +
      "Emit a `kind:\"component\"` item with `scenario_file` under `client/tests/` ending `.test.tsx` " +
      "(e.g. `client/tests/components/<Component>.test.tsx`). " +
      "WHEN to emit (organically, from the design — do NOT invent one): for every UI component the " +
      "architecture / design-guide defines that has NON-TRIVIAL RENDER LOGIC derived from data — a status " +
      "badge whose color/label depends on a value, a table/list rendering one row per record, a field that " +
      "renders differently when null/empty (a 'not tracked' indicator), an empty / loading / error state — " +
      "emit a component item that renders JUST that component against the real API and asserts the rendered " +
      "output: the text AND the design-guide SEAM (the element's design-guide class / `data-testid`), NEVER " +
      "an inline `style=` or raw CSS. A trivial static element with no data-driven render logic needs NO " +
      "component test — do not pad. " +
      "SCOPE — you are the peer of the CLIENT (e2e) analyst, split by SCOPE not mock-vs-real: the client " +
      "analyst owns the FULL browser journey (`client/tests/e2e/*.spec.ts`, Playwright, deployed app); YOU " +
      "own the SINGLE-component render (`*.test.tsx`, jsdom, real backend). Do NOT author a full-journey " +
      "flow (that is the client analyst's) and do NOT author an API-contract test (that is behavior's — a " +
      "component test renders UI, it does not verify the raw wire contract; `checkClientKindLayerCoherence` " +
      "flags a component item anchored to an `API`/`service`/`Infra` AC). " +
      "A component test that CREATES a record keys it on a per-run-unique business key — a " +
      "`crypto.randomUUID()`-suffixed sku/code (built-in; never `import ... from \"uuid\"`) — so each run " +
      "owns its row on the SHARED feature branch. When it ASSERTS on COUNTS it asserts ONLY on its OWN " +
      "rows: filter the rendered output to its unique key and count THOSE. NEVER assert a whole-table total " +
      "and NEVER a `before`-minus-`after` delta against the shared branch (sibling rows from other runs and " +
      "stories pollute both). That is the recurring shared-state-aggregate-assertion defect: filtering by a " +
      "unique tag hides EVERY non-matching sibling, so `total - visible` is total-minus-mine, not the small " +
      "count you expect. " +
      "ALSO own NFR CLIENT-RENDER fitness functions (moved here from the client analyst): for every " +
      "`architecture.json` NFR whose `fitness_function` describes a CLIENT render (a row with null/optional " +
      "fields asserting a 'not tracked' indicator; an empty/loading/error state), emit a `kind:\"component\"` " +
      "item that performs that render and asserts the stated outcome. A stated client-render NFR with no " +
      "component item is a reflect-testlist-defect. Do NOT set `invariant_id`. " + SLICE_CONTRACT,
  },
};

/** Resolve a test-analyst kind to its catalogue entry. THROWS loud on an unknown kind, listing the
 *  known kinds sorted (mirrors resolveAgentKind / resolveLifecycleKind). */
export function resolveTestAnalystKind(kind: string): TestAnalystCatalogueEntry {
  const entry = TEST_ANALYST_CATALOGUE[kind];
  if (!entry) {
    const known = Object.keys(TEST_ANALYST_CATALOGUE).sort().join(", ");
    throw new Error(`test-analyst-catalogue: unknown test-analyst kind "${kind}". Known: ${known}.`);
  }
  return entry;
}

/** The analysts ENABLED for a given project – the catalogue filtered by each entry's `enabledWhen`
 *  against the resolved project config (an entry with no predicate is always enabled). The supervisor's
 *  roster preparer calls this so a no-frontend project (uiTrack:false) never sees or spawns `client`. */
export function enabledAnalysts(ctx: AnalystEnablementContext): TestAnalystCatalogueEntry[] {
  return Object.values(TEST_ANALYST_CATALOGUE).filter((e) => (e.enabledWhen ? e.enabledWhen(ctx) : true));
}
