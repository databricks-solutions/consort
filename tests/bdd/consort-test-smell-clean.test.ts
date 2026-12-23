// BDD coverage for the test-authoring-smell gate (consort/architecture/test-smell-clean.ts)
// + its wiring into the honest-GREEN path (greenOpenCycle), issue #199.
//
// Each detector maps to a real failure class from the issue: loose Playwright
// locators (strict-mode/UUID collisions), vi.mock TDZ (0-test suites), framenavigated
// reload detectors, DELETE-based teardowns (append-only/RESTRICT), umbrella
// `except IntegrityError` (masks the real failure), and schema-unsatisfiable table
// refs (UndefinedTable on every run). The APP is never the defect.

import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkTestSmells, AUTHOR_LAYER_TEST_SMELLS, RESILIENCE_TEST_SMELLS, resilienceViolations, e2eRereadWithoutConfirmation, e2eTimingDependentWait, e2eOutOfBandDbRead, pyMigrationIdleTransaction } from "../../consort/architecture/test-smell-clean.js";
import { beginNextPendingCycle, greenOpenCycle, type GreenVerifier } from "../../consort/pipeline/cycle-record.js";

const tmpDirs: string[] = [];
function mkProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-smell-clean-"));
  tmpDirs.push(dir);
  return dir;
}
function write(dir: string, rel: string, body: string): void {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
}
afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop();
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
});

describe("checkTestSmells", () => {
  it("flags a bare NUMERIC locator with no exact/scoping (the getByText(\"5\") collision class)", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/stock.spec.ts", `await expect(page.getByText("5")).toBeVisible();\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.clean).toBe(false);
    expect(r.violations[0].smell).toBe("loose-locator");
    expect(r.violations[0].detail).toMatch(/UNIQUE KEY/);
  });

  it("flags .pgcode (psycopg2 SQLSTATE attr) in a psycopg3 project (psycopg2-pgcode-attr)", () => {
    const dir = mkProject();
    write(dir, "tests/test_constraints.py", "def test_unique():\n    with pytest.raises(IntegrityError) as ei:\n        insert_dup()\n    assert ei.value.orig.pgcode == '23505'\n");
    const r = checkTestSmells({ projectDir: dir });
    const v = r.violations.find((x) => x.smell === "psycopg2-pgcode-attr");
    expect(v).toBeTruthy();
    expect(v!.detail).toMatch(/sqlstate/i);
    expect(AUTHOR_LAYER_TEST_SMELLS.has("psycopg2-pgcode-attr")).toBe(false); // Driver-fixable (surgical swap)
  });

  it("does NOT flag .pgcode when the project declares psycopg2 (then it is correct)", () => {
    const dir = mkProject();
    write(dir, "pyproject.toml", "[project]\ndependencies = [\"psycopg2-binary>=2.9\"]\n");
    write(dir, "tests/test_constraints.py", "def test_unique():\n    assert ei.value.orig.pgcode == '23505'\n");
    const r = checkTestSmells({ projectDir: dir });
    expect(r.violations.some((v) => v.smell === "psycopg2-pgcode-attr")).toBe(false);
  });

  it("does NOT flag the psycopg3 .sqlstate attribute", () => {
    const dir = mkProject();
    write(dir, "tests/test_constraints.py", "def test_unique():\n    assert ei.value.sqlstate == '23505'\n");
    const r = checkTestSmells({ projectDir: dir });
    expect(r.violations.some((v) => v.smell === "psycopg2-pgcode-attr")).toBe(false);
  });

  it("does NOT flag a word-label locator or an exact-scoped one", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/form.spec.ts",
      `await page.getByText("Save").click();\nawait expect(page.getByText("5", { exact: true })).toBeVisible();\n`);
    expect(checkTestSmells({ projectDir: dir }).clean).toBe(true);
  });

  it("flags a client component test that stubs the global fetch (component-test-mock)", () => {
    const dir = mkProject();
    write(dir, "client/tests/pages/StockTable.test.tsx", `vi.stubGlobal("fetch", vi.fn());\nrender(<StockTable />);\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.violations.some((v) => v.smell === "component-test-mock")).toBe(true);
  });

  it("flags a client component test that vi.mocks the app's api module (component-test-mock)", () => {
    const dir = mkProject();
    write(dir, "client/tests/pages/Detail.test.tsx", `vi.mock("../../src/api/stock");\nrender(<Detail />);\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.violations.some((v) => v.smell === "component-test-mock")).toBe(true);
  });

  it("does NOT flag a client component test that hits the real backend (no data-path mock)", () => {
    const dir = mkProject();
    write(dir, "client/tests/pages/StockTable.test.tsx", `render(<StockTable />);\nawait screen.findByText(sku);\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "component-test-mock")).toBe(false);
  });

  it("does NOT flag an e2e spec for component-test-mock (that gate is for .test.tsx only)", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/flow.spec.ts", `await page.route("**/x", (r) => r.fulfill({ body: "{}" }));\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "component-test-mock")).toBe(false);
  });

  it("flags an example DSN literal carrying inline credentials (dsn-inline-credentials)", () => {
    const dir = mkProject();
    write(dir, "tests/test_stock_fitness.py",
      `monkeypatch.setenv("DATABASE_URL", "postgresql://someuser:pw@dbhost.invalid:5432/somedb")\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.violations.some((v) => v.smell === "dsn-inline-credentials")).toBe(true);
  });

  it("does NOT flag a credential-less example DSN (host/port/db only) for dsn-inline-credentials", () => {
    const dir = mkProject();
    write(dir, "tests/test_stock_config.py",
      `monkeypatch.setenv("DATABASE_URL", "postgresql://dbhost.invalid:5432/somedb")\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "dsn-inline-credentials")).toBe(false);
  });

  it("flags an unanchored broad alternation (/404|not found/i matches UUID digits)", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/detail.spec.ts", `await expect(page.getByText(/404|not found/i)).toBeVisible();\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.clean).toBe(false);
    expect(r.violations[0].smell).toBe("loose-locator");
    expect(r.violations[0].detail).toMatch(/UUID/);
  });

  it("flags a create-flow e2e spec with no per-run-unique key seed (fixed-key-e2e)", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/file-stock.spec.ts",
      `test('files a stock record', async ({ page }) => {\n` +
      `  await page.goto('/');\n` +
      `  await page.getByLabel('SKU').fill('WIDGET-001');\n` +
      `  await page.getByLabel('Quantity').fill('10');\n` +
      `  await page.getByRole('button', { name: 'File record' }).click();\n` +
      `  await expect(page.getByRole('row', { name: 'WIDGET-001' })).toBeVisible();\n` +
      `});\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.clean).toBe(false);
    expect(r.violations.some((v) => v.smell === "fixed-key-e2e")).toBe(true);
    expect(r.violations.find((v) => v.smell === "fixed-key-e2e")!.detail).toMatch(/randomUUID|per-run-unique/i);
  });

  it("does NOT flag a create-flow e2e spec that seeds a per-run-unique key", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/file-stock.spec.ts",
      `test('files a stock record', async ({ page }) => {\n` +
      `  const sku = 'SKU-' + crypto.randomUUID().slice(0, 8);\n` +
      `  await page.getByLabel('SKU').fill(sku);\n` +
      `  await page.getByRole('button', { name: 'File record' }).click();\n` +
      `  await expect(page.getByRole('row', { name: sku })).toBeVisible();\n` +
      `});\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "fixed-key-e2e")).toBe(false);
  });

  it("does NOT flag a read-only e2e spec (no create flow, no collision risk)", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/stock-list.spec.ts",
      `test('lists stock', async ({ page }) => {\n` +
      `  await page.goto('/stock');\n` +
      `  await expect(page.getByRole('heading', { name: 'Stock' })).toBeVisible();\n` +
      `});\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "fixed-key-e2e")).toBe(false);
  });

  it("flags a vi.mock factory closing over a top-level const (TDZ) but not a vi.hoisted one", () => {
    const dir = mkProject();
    // Mock a genuine third-party (a chart lib with no real counterpart — allowed by the no-mock
    // gate), so this isolates the TDZ check without also tripping component-test-mock.
    write(dir, "client/tests/pages/list.test.tsx",
      `const ROWS = [{ sku: "A" }];\nvi.mock("recharts", () => ({ Chart: () => ROWS }));\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("vi-mock-tdz");

    const dir2 = mkProject();
    write(dir2, "client/tests/pages/list.test.tsx",
      `const ROWS = vi.hoisted(() => [{ sku: "A" }]);\nvi.mock("recharts", () => ({ Chart: () => ROWS }));\n`);
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(true);
  });

  it("flags a framenavigated reload detector", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/nav.spec.ts", `page.on("framenavigated", () => { reloaded = true; });\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.clean).toBe(false);
    expect(r.violations[0].smell).toBe("framenavigated-reload-detector");
    expect(r.violations[0].detail).toMatch(/STATE/);
  });

  it("flags a DELETE-based teardown but not a delete inside the test body", () => {
    const dir = mkProject();
    write(dir, "tests/step_defs/test_stock.py",
      `def teardown():\n    cur.execute("DELETE FROM stock_records")\n\ndef test_create():\n    pass\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("delete-teardown");

    const dir2 = mkProject();
    write(dir2, "tests/step_defs/test_stock.py",
      `def test_delete_flow():\n    cur.execute("DELETE FROM stock_records WHERE sku = %s", (sku,))\n`);
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(true);
  });

  it("flags a bare umbrella swallow (`except IntegrityError: pass`) but NOT a discriminated catch", () => {
    const dir = mkProject();
    write(dir, "tests/test_checks.py",
      `try:\n    insert(row)\nexcept IntegrityError:\n    pass\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("broad-integrity-except");

    // A broad catch DISCRIMINATED by a message assertion + isinstance on the bound
    // exception is a narrowing pattern, not a smell (the :68/:85 live-run case).
    const dir2 = mkProject();
    write(dir2, "tests/architecture/test_stock_records_schema.py",
      `try:\n    conn.execute(text("INSERT INTO stock_records VALUES ('S','A',-1,'IC')"))\n    conn.rollback()\n    raise AssertionError("negative accepted")\nexcept Exception as exc:\n    conn.rollback()\n    assert "check" in str(exc).lower() or isinstance(exc, CheckViolation), f"unexpected: {exc}"\n`);
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(true);
  });

  it("flags a bound exception name that is never discriminated (swallow with a name)", () => {
    const dir = mkProject();
    write(dir, "tests/test_swallow.py",
      `try:\n    insert(row)\nexcept Exception as exc:\n    conn.rollback()\n    pass\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.clean).toBe(false);
    expect(r.violations[0].smell).toBe("broad-integrity-except");
  });

  it("flags a raw-SQL table ref no migration creates, and accepts a created one", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    write(dir, "tests/test_stock.py", `rows = cur.execute("SELECT * FROM stock_record").fetchall()\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("schema-unsatisfiable-ref");
    expect(bad.violations[0].detail).toMatch(/stock_records/);

    const dir2 = mkProject();
    write(dir2, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    write(dir2, "tests/test_stock.py", `rows = cur.execute("SELECT * FROM stock_records").fetchall()\n`);
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(true);
  });

  it("resolves a CONSTANT create_table name (TABLE='...'; op.create_table(TABLE)) — the F2 stock_adjustments false positive", () => {
    // Real run (my-stockflow-f2): the migration creates the table via a module CONSTANT, which the
    // literal-only scanner missed, so every test referencing it falsely tripped schema-unsatisfiable-ref
    // (5 flags, dismissed by hand in a Navigator assess turn). The table IS created, so NOT a smell.
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `TABLE = "stock_adjustments"\n\ndef upgrade():\n    op.create_table(TABLE, sa.Column("id", sa.Integer()))\n`);
    write(dir, "tests/test_adj.py", `n = conn.execute("SELECT count(*) FROM stock_adjustments").scalar()\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "schema-unsatisfiable-ref")).toBe(false);

    // SAFETY: resolving the constant does NOT neuter the detector — a genuinely-uncreated table still trips.
    const dir2 = mkProject();
    write(dir2, "alembic/versions/0001_create.py", `TABLE = "stock_adjustments"\n\ndef upgrade():\n    op.create_table(TABLE)\n`);
    write(dir2, "tests/test_adj.py", `n = conn.execute("SELECT count(*) FROM stock_nonexistent").scalar()\n`);
    expect(checkTestSmells({ projectDir: dir2 }).violations.some((v) => v.smell === "schema-unsatisfiable-ref")).toBe(true);
  });

  it("does NOT flag the word TABLE inside a docstring/comment (the per-test-capture conftest false positive)", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    write(
      dir,
      "tests/conftest.py",
      `def _emit():\n    """Append a per-test TABLE snapshot to .consort/table-snapshots.jsonl, keyed by test id."""\n    pass\n# writes one TABLE snapshot per test\n`,
    );
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "schema-unsatisfiable-ref")).toBe(false);
  });

  it("does NOT flag the Postgres system catalogs (information_schema / pg_catalog), the contract-drop false positive", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    // A contract-drop test PROVES the column is gone by querying information_schema — the system
    // catalog is always present and never migrated, so this is correct, not unsatisfiable. pg_catalog
    // / pg_* are the same class.
    write(dir, "tests/test_contract_drop.py",
      `cols = cur.execute("SELECT column_name FROM information_schema.columns WHERE table_name='stock_records'").fetchall()\n` +
      `tabs = cur.execute("SELECT tablename FROM pg_catalog.pg_tables").fetchall()\n` +
      `cls = cur.execute("SELECT relname FROM pg_class").fetchall()\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "schema-unsatisfiable-ref")).toBe(false);
  });

  it("does NOT flag Alembic's `alembic_version` bookkeeping table — the contract/reversibility head-revision-check false positive", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    // A contract/atomic-rollback test asserts the current head by reading alembic_version — Alembic
    // creates that table itself (never an app migration) and it is present on every migrated branch,
    // so the query is correct, not unsatisfiable.
    write(dir, "tests/test_contract_atomic_rollback.py",
      `def test_rollback_leaves_head():\n    version = c.execute(text("SELECT version_num FROM alembic_version")).scalar_one()\n    assert version is not None\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "schema-unsatisfiable-ref")).toBe(false);
  });

  it("does NOT flag TRIGGER DDL (`BEFORE UPDATE ON <table>`) — the `UPDATE`->`ON` phantom-table false positive", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    // A fixture that installs a raise-on-update trigger via raw SQL: `UPDATE\\s+(\\w+)` must NOT read
    // the "ON" in "BEFORE UPDATE ON stock_records" (nor "OF" in "AFTER UPDATE OF col") as a table.
    write(dir, "tests/test_trigger.py",
      `def install():\n    c.execute(sa.text("CREATE TRIGGER trg BEFORE UPDATE ON stock_records FOR EACH ROW EXECUTE FUNCTION f()"))\n    c.execute(sa.text("CREATE TRIGGER trg2 AFTER UPDATE OF quantity ON stock_records FOR EACH ROW EXECUTE FUNCTION g()"))\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "schema-unsatisfiable-ref")).toBe(false);
  });

  it("does NOT flag a SINGLE-LINE docstring containing a SQL verb (the one-line `\"\"\"…BEFORE UPDATE…\"\"\"` false positive)", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    write(dir, "tests/test_doc.py",
      `def failing_update_trigger():\n    """Install a BEFORE UPDATE raise-on-update function for T5 (ephemeral migration branch)."""\n    pass\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "schema-unsatisfiable-ref")).toBe(false);
  });

  it("reversible-invariant-round-trip: flags a COVERED forward-only invariant but NOT an uncovered one", () => {
    // Uncovered reversible invariant → a coverage concern (checkPersistenceCoverage, story-anchored),
    // NOT this round-trip-quality smell (the PI6-flagged-during-S1 false positive).
    const d1 = mkProject();
    write(d1, ".consort/features/F1/architecture.json", JSON.stringify({ persistence_invariants: [{ id: "PI6-x", type: "migration_reversible" }] }));
    write(d1, ".consort/features/F1/test-list.json", JSON.stringify({ items: [] }));
    expect(checkTestSmells({ projectDir: d1 }).violations.some((v) => v.smell === "reversible-invariant-round-trip")).toBe(false);

    // Covered by a FORWARD-ONLY test (no downgrade in the description) → correctly flagged.
    const d2 = mkProject();
    write(d2, ".consort/features/F1/architecture.json", JSON.stringify({ persistence_invariants: [{ id: "PI6-x", type: "migration_reversible" }] }));
    write(d2, ".consort/features/F1/test-list.json", JSON.stringify({ items: [{ id: "T1", invariant_id: "PI6-x", description: "apply the migration and assert the index exists" }] }));
    expect(checkTestSmells({ projectDir: d2 }).violations.some((v) => v.smell === "reversible-invariant-round-trip")).toBe(true);
  });

  it("the remediation routes fixes to the test's AUTHOR, never a Driver code repair", () => {
    const dir = mkProject();
    write(dir, "client/tests/e2e/stock.spec.ts", `await expect(page.getByText("5")).toBeVisible();\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.remediation).toMatch(/TEST-AUTHORING-SMELL/);
    expect(r.remediation).toMatch(/not the defect/);
  });
});

describe("checkTestSmells: dropped-column-dangling-reference", () => {
  // create inventory_code, then drop it (the contract), and reference it from
  // app + seed code. downgrade() re-adds it (must NOT suppress the drop).
  function seedContractMigrations(dir: string): void {
    write(dir, "alembic/versions/0001_create.py",
      `def upgrade():\n    op.create_table("stock_records", sa.Column("inventory_code", sa.String()), sa.Column("location", sa.String()))\n`);
    write(dir, "alembic/versions/0002_expand.py",
      `def upgrade():\n    op.add_column("stock_records", sa.Column("batch_number", sa.String()))\n    op.add_column("stock_records", sa.Column("serial_number", sa.String()))\n`);
    write(dir, "alembic/versions/0003_contract.py",
      `def upgrade():\n    op.drop_column("stock_records", "inventory_code")\n\ndef downgrade():\n    op.add_column("stock_records", sa.Column("inventory_code", sa.String()))\n`);
  }

  it("flags a model still DECLARING the dropped column (the root cause: SQL emits it)", () => {
    const dir = mkProject();
    seedContractMigrations(dir);
    // The model was not updated for the contract drop: it still maps inventory_code, so every
    // SELECT/INSERT emits SQL for a column the DB no longer has -> runtime crash. This is the
    // real DB-facing reference the smell exists to catch (shape (b): an ORM column declaration).
    write(dir, "app/models/stock_record.py",
      `class StockRecord(Base):\n    __tablename__ = "stock_records"\n    inventory_code = sa.Column(sa.String())\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.clean).toBe(false);
    expect(r.violations[0].smell).toBe("dropped-column-dangling-reference");
    expect(r.violations[0].file).toBe("app/models/stock_record.py");
    expect(r.violations[0].detail).toMatch(/contract migration/);
  });

  it("flags an ORM attribute access + raw SQL on the dropped column", () => {
    const dir = mkProject();
    seedContractMigrations(dir);
    write(dir, "app/services/stock.py", `def code(row):\n    return row.inventory_code\n`); // (a)
    write(dir, "app/repo.py", `rows = cur.execute("SELECT inventory_code FROM stock_records")\n`); // (c)
    const r = checkTestSmells({ projectDir: dir });
    const files = r.violations.filter((v) => v.smell === "dropped-column-dangling-reference").map((v) => v.file);
    expect(files).toContain("app/services/stock.py");
    expect(files).toContain("app/repo.py");
  });

  it("flags a TEST that references the dropped column at HEAD with NO downgrade (dropped-column-test-reference)", () => {
    const dir = mkProject();
    seedContractMigrations(dir);
    // A prior-story test still SELECTs the dropped column, and the file does no downgrade — it runs
    // at HEAD where the column is gone → ProgrammingError (the F6/S3 cross-story supersession class).
    write(dir, "tests/test_stock_listing.py", `def test_index():\n    cur.execute("SELECT inventory_code FROM stock_records")\n`);
    const r = checkTestSmells({ projectDir: dir });
    const v = r.violations.find((x) => x.smell === "dropped-column-test-reference");
    expect(v).toBeTruthy();
    expect(v!.file).toBe("tests/test_stock_listing.py");
    expect(v!.detail).toMatch(/dropped|contract/i);
    expect(AUTHOR_LAYER_TEST_SMELLS.has("dropped-column-test-reference")).toBe(false); // Driver-fixable
  });

  it("does NOT flag a migration round-trip test that re-adds the column via its own downgrade", () => {
    const dir = mkProject();
    seedContractMigrations(dir);
    write(dir, "tests/test_roundtrip.py", `def test_rt():\n    command.downgrade(cfg, "-1")\n    cur.execute("SELECT inventory_code FROM stock_records")\n    command.upgrade(cfg, "head")\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.violations.some((x) => x.smell === "dropped-column-test-reference")).toBe(false);
  });

  it("does NOT flag a write-only request field, a param annotation, or a positional arg (the F6/S3 false positives)", () => {
    const dir = mkProject();
    seedContractMigrations(dir);
    // All three are the real S3 shapes: a Pydantic request-model field, a function parameter
    // annotation, and the column passed as a plain argument to a snake_case helper. None reaches
    // the ORM / emits SQL for stock_records.inventory_code, so none must be flagged.
    write(dir, "app/routes/stock.py",
      `class FileStockIn(BaseModel):\n    inventory_code: str | None = None\n`);
    write(dir, "app/services/stock.py",
      `def file_stock(self, *, inventory_code: str | None = None):\n    batch, serial = split_inventory_code(_clean(inventory_code))\n    return batch, serial\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "dropped-column-dangling-reference")).toBe(false);
  });

  it("does NOT flag a docstring mention of the dropped column (the grep-error the diagnosis made)", () => {
    const dir = mkProject();
    seedContractMigrations(dir);
    write(dir, "app/models/stock_record.py",
      `class StockRecord:\n    """A stock row.\n\n    The combined inventory_code column was dropped by the F6 S2 contract\n    migration; batch_number and serial_number are first-class now.\n    """\n    batch_number: str | None\n    serial_number: str | None\n`);
    expect(checkTestSmells({ projectDir: dir }).clean).toBe(true);
  });

  it("does NOT flag a # comment mention, and ignores the migration's own downgrade re-add", () => {
    const dir = mkProject();
    seedContractMigrations(dir);
    write(dir, "app/services/stock_service.py",
      `def upsert(sku, location, quantity, batch_number, serial_number):\n    # inventory_code was split into batch_number/serial_number by F6\n    return repo.upsert(sku, location, quantity, batch_number, serial_number)\n`);
    expect(checkTestSmells({ projectDir: dir }).clean).toBe(true);
  });

  it("stays clean when a column is dropped then re-added by a LATER migration (net present)", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py",
      `def upgrade():\n    op.create_table("t", sa.Column("temp_flag", sa.Boolean()))\n`);
    write(dir, "alembic/versions/0002_drop.py",
      `def upgrade():\n    op.drop_column("t", "temp_flag")\n`);
    write(dir, "alembic/versions/0003_readd.py",
      `def upgrade():\n    op.add_column("t", sa.Column("temp_flag", sa.Boolean()))\n`);
    write(dir, "app/svc.py", `x = row.temp_flag\n`);
    expect(checkTestSmells({ projectDir: dir }).clean).toBe(true);
  });
});

describe("checkTestSmells: the migration/aggregate detectors", () => {
  it("whole-table-aggregate: flags an ABSOLUTE whole-table count with no scope/delta, not a scoped or delta one", () => {
    const dir = mkProject();
    write(dir, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    write(dir, "tests/test_counts.py",
      `def test_no_rows_dropped():\n    cur.execute("SELECT COUNT(*) FROM stock_records")\n    count = cur.fetchone()[0]\n    assert count == 3\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("whole-table-aggregate");

    const dir2 = mkProject();
    write(dir2, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    write(dir2, "tests/test_counts.py",
      `import uuid\n\ndef test_own_rows():\n    key = str(uuid.uuid4())\n    cur.execute("SELECT COUNT(*) FROM stock_records WHERE inventory_code = %s", (key,))\n    assert cur.fetchone()[0] == 2\n`);
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(true);

    const dir3 = mkProject();
    write(dir3, "alembic/versions/0001_create.py", `def upgrade():\n    op.create_table("stock_records")\n`);
    write(dir3, "tests/test_counts.py",
      `def test_delta():\n    count_before = cur.execute("SELECT COUNT(*) FROM stock_records").fetchone()[0]\n    seed(2)\n    count_after = cur.execute("SELECT COUNT(*) FROM stock_records").fetchone()[0]\n    assert count_after - count_before == 2\n`);
    expect(checkTestSmells({ projectDir: dir3 }).clean).toBe(true);
  });

  it("migration-marker-presence: flags a downgrade OR an upgrade/ALTER without @pytest.mark.migration (not a marked test, not conftest)", () => {
    const dir = mkProject();
    write(dir, "tests/test_reversible.py",
      `def test_reversible():\n    command.downgrade(Config(ini), "-1")\n    command.upgrade(Config(ini), "head")\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("migration-marker-presence");

    const dir2 = mkProject();
    write(dir2, "tests/test_reversible.py",
      `import pytest\n\n@pytest.mark.migration\ndef test_reversible():\n    command.downgrade(Config(ini), "-1")\n`);
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(true);

    // UPGRADE/ALTER migration test (the F6/S1 NFR8 T67 class: read, then h.upgrade_head() runs an
    // ADD COLUMN, then read again) WITHOUT the marker — previously MISSED by the downgrade-only regex,
    // so it ran in the main `not migration` verify pass and deadlocked on a concurrent-connection lock.
    // Now flagged, so it is routed to the isolated ephemeral-branch pass.
    const dir4 = mkProject();
    write(dir4, "tests/test_expand_backfill.py",
      `def test_nfr8_reads_same(client):\n    before = client.get("/api/stock-records")\n    h.upgrade_head()\n    after = client.get("/api/stock-records")\n`);
    const up = checkTestSmells({ projectDir: dir4 });
    expect(up.clean).toBe(false);
    expect(up.violations.some((v) => v.smell === "migration-marker-presence")).toBe(true);

    // The SAME upgrade test WITH the marker is clean (the verify harness routes it to its own branch).
    const dir5 = mkProject();
    write(dir5, "tests/test_expand_backfill.py",
      `import pytest\n\n@pytest.mark.migration\ndef test_nfr8_reads_same(client):\n    h.upgrade_head()\n`);
    expect(checkTestSmells({ projectDir: dir5 }).clean).toBe(true);

    // conftest.py's command.upgrade("head") is the per-test restore FIXTURE, not a test — EXCLUDED.
    const dir3 = mkProject();
    write(dir3, "tests/conftest.py",
      `def restore():\n    command.upgrade(Config(ini), "head")\n`);
    expect(checkTestSmells({ projectDir: dir3 }).clean).toBe(true);
  });

  it("relative-migration-revision: flags a named-column-absent assertion after `downgrade -1`, not a revision-pinned round-trip", () => {
    // The F6/S1-broke-F1/S3 par_level class: `downgrade -1` + `"par_level" not in cols`
    // assumes par_level is head; a later stacked migration reverses the wrong step.
    const dir = mkProject();
    write(dir, "tests/test_par_level_migration.py",
      `import pytest\n\n@pytest.mark.migration\ndef test_round_trip():\n    _run_alembic("downgrade", "-1")\n    cols = _column_names(conn, "stock_records")\n    assert "par_level" not in cols\n    _run_alembic("upgrade", "head")\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("relative-migration-revision");
    expect(bad.violations[0].detail).toMatch(/par_level/);

    // A revision-PINNED round-trip (downgrade "<rev>" / upgrade "<rev>") is the fix – NOT flagged.
    const dir2 = mkProject();
    write(dir2, "tests/test_par_level_migration.py",
      `import pytest\n\n@pytest.mark.migration\ndef test_round_trip():\n    _run_alembic("downgrade", "20260925044239")\n    cols = _column_names(conn, "stock_records")\n    assert "par_level" not in cols\n    _run_alembic("upgrade", "20260925071253")\n`);
    expect(checkTestSmells({ projectDir: dir2 }).violations.some(v => v.smell === "relative-migration-revision")).toBe(false);

    // A `downgrade -1` with NO named-column-absence assertion (pure schema recreation) is not this smell.
    const dir3 = mkProject();
    write(dir3, "tests/test_reverse.py",
      `import pytest\n\n@pytest.mark.migration\ndef test_reversible():\n    _run_alembic("downgrade", "-1")\n    _run_alembic("upgrade", "head")\n    assert schema_recreated()\n`);
    expect(checkTestSmells({ projectDir: dir3 }).violations.some(v => v.smell === "relative-migration-revision")).toBe(false);
  });

  it("migration-creator-uniqueness: flags a bare-name migration finder asserting len == 1, not a create-op finder or single-head check", () => {
    // The F2/S3 ix_stock_adjustments_* class: a reversibility test LOCATES the creating migration
    // by matching the BARE table name across revisions and asserts exactly one match. A later
    // story's additive index migration also names the table → len(owners) == 2 → perma-red.
    const dir = mkProject();
    write(dir, "tests/test_adjustments_migration.py",
      `import pytest\nfrom alembic.script import ScriptDirectory\nfrom pathlib import Path\n\n@pytest.mark.migration\ndef test_round_trip():\n    script = ScriptDirectory.from_config(cfg)\n    owners = [s for s in script.walk_revisions() if "stock_adjustments" in Path(s.path).read_text()]\n    assert len(owners) == 1\n    command.downgrade(cfg, owners[0].down_revision)\n    command.upgrade(cfg, "head")\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations.some(v => v.smell === "migration-creator-uniqueness")).toBe(true);
    const badDetail = bad.violations.find(v => v.smell === "migration-creator-uniqueness")!.detail;
    // The detail names the TARGET table and hands the anchored, constant-safe predicate.
    expect(badDetail).toMatch(/'stock_adjustments'/);
    expect(badDetail).toMatch(/create_table\\\(/);

    // Two independent substring tokens are NOT unique: a later migration creating a DIFFERENT table
    // with an FK to this one contains BOTH "create_table" and the name. The Action Tracker F1/S3 T9
    // replay (`"create_table" in src and "meetings" in src` vs S3's action_items FK to meetings.id).
    const dir2 = mkProject();
    write(dir2, "tests/test_s1_meetings_fitness.py",
      `import pytest\nfrom alembic.script import ScriptDirectory\nfrom pathlib import Path\n\ndef _creators():\n    script = ScriptDirectory.from_config(_cfg())\n    out = []\n    for s in script.walk_revisions():\n        src = Path(s.path).read_text()\n        if "create_table" in src and "meetings" in src:\n            out.append((s, src))\n    return out\n\n@pytest.mark.migration\ndef test_round_trip():\n    creators = _creators()\n    assert len(creators) == 1\n`);
    const twoToken = checkTestSmells({ projectDir: dir2 }).violations.find(v => v.smell === "migration-creator-uniqueness");
    expect(twoToken).toBeDefined();
    expect(twoToken!.detail).toMatch(/'meetings'/); // names the table, not the create-op token

    // The fix: anchor the create op to the table name, constant-safe (literal OR `TABLE = "x"` idiom).
    const dir2b = mkProject();
    write(dir2b, "tests/test_s1_meetings_fitness.py",
      `import re\nimport pytest\nfrom alembic.script import ScriptDirectory\nfrom pathlib import Path\n\ndef _creates(src, table):\n    return bool(re.search(rf"create_table\\(\\s*['\\"]{table}['\\"]", src)) or any(re.search(rf"create_table\\(\\s*{n}\\b", src) for n in re.findall(rf"^(\\w+)\\s*=\\s*['\\"]{table}['\\"]", src, re.M))\n\ndef _creators():\n    script = ScriptDirectory.from_config(_cfg())\n    return [s for s in script.walk_revisions() if _creates(Path(s.path).read_text(), "meetings")]\n\n@pytest.mark.migration\ndef test_round_trip():\n    assert len(_creators()) == 1\n`);
    expect(checkTestSmells({ projectDir: dir2b }).violations.some(v => v.smell === "migration-creator-uniqueness")).toBe(false);

    // A legitimate alembic single-head check (len(get_heads()) == 1) is NOT this smell.
    const dir3 = mkProject();
    write(dir3, "tests/test_single_head.py",
      `from alembic.script import ScriptDirectory\n\ndef test_single_head():\n    script = ScriptDirectory.from_config(cfg)\n    heads = script.get_heads()\n    assert len(heads) == 1\n`);
    expect(checkTestSmells({ projectDir: dir3 }).violations.some(v => v.smell === "migration-creator-uniqueness")).toBe(false);

    // An INDEX finder anchored as a call pattern (`create_index\(` tied to the index name) is the
    // correct shape for any create op, not only create_table (exactly one migration creates a given
    // index). The Action Tracker F1/S2 T38 index finder, written anchored.
    const dir4 = mkProject();
    write(dir4, "tests/test_s2_list_meetings_fitness.py",
      `import re\nfrom pathlib import Path\nfrom alembic.script import ScriptDirectory\n\nIDX = "ix_meetings_meeting_date_id"\n\ndef _creator():\n    script = ScriptDirectory.from_config(_cfg())\n    found = []\n    for s in script.walk_revisions():\n        src = Path(s.path).read_text()\n        if re.search(rf"create_index\\(\\s*['\\"]{IDX}['\\"]", src):\n            found.append((s, src))\n    assert len(found) == 1, "expected exactly one migration creating " + IDX\n    return found[0]\n`);
    expect(checkTestSmells({ projectDir: dir4 }).violations.some(v => v.smell === "migration-creator-uniqueness")).toBe(false);

    // Driver-fixable (narrow to the create op), so NOT an author-layer re-author class.
    expect(AUTHOR_LAYER_TEST_SMELLS.has("migration-creator-uniqueness" as never)).toBe(false);
  });

  it("additive-ops-forbid-constraint-replace: flags an allowed-op set without drop_constraint, not one that pairs the replace", () => {
    // The Action Tracker F5 replay: F2's additive-only check forbade drop_constraint, so F5's same-name
    // CHECK widening (drop + recreate, the only way in Postgres) failed it on a correct migration.
    const t = (extra: string) =>
      `import re\nALLOWED_OPS = {"create_table", "add_column", "create_check_constraint", "create_index"}\n\ndef test_additive():\n    for body in bodies():\n${extra}        ops = set(re.findall(r"\\bop\\.(\\w+)", body))\n        assert ops <= ALLOWED_OPS\n`;
    const dir = mkProject();
    write(dir, "tests/test_additive_fitness.py", t(""));
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "additive-ops-forbid-constraint-replace")).toBe(true);

    // The fix: pair each drop_constraint with its same-name recreate before the subset check.
    const dir2 = mkProject();
    write(dir2, "tests/test_additive_fitness.py",
      t(`        body = strip_paired(body, "drop_constraint", "create_check_constraint")\n`));
    expect(checkTestSmells({ projectDir: dir2 }).violations.some((v) => v.smell === "additive-ops-forbid-constraint-replace")).toBe(false);

    expect(AUTHOR_LAYER_TEST_SMELLS.has("additive-ops-forbid-constraint-replace" as never)).toBe(false);
  });

  it("query-count-from-clause: flags a statement-count filtered on FROM <table>, not a word-bounded table match", () => {
    // The Action Tracker F3/S1 T71 replay: a single-select fitness test counted statements matching
    // FROM action_items; F3 rooted the (still single) query at meetings with a JOIN, so it counted 0.
    const hook = (filter: string) =>
      `import re\nfrom sqlalchemy import event\nfrom app.database import engine\n\ndef test_single_select(client):\n    stmts = []\n    def hook(conn, cur, statement, *args):\n        if re.search(${filter}, statement, re.I):\n            stmts.append(statement)\n    event.listen(engine, "before_cursor_execute", hook)\n    client.get("/api/meetings/1/action-items")\n    event.remove(engine, "before_cursor_execute", hook)\n    assert len(stmts) == 1\n`;
    const dir = mkProject();
    write(dir, "tests/test_single_select_fitness.py", hook('r"FROM\\s+action_items"'));
    const bad = checkTestSmells({ projectDir: dir }).violations.find((v) => v.smell === "query-count-from-clause");
    expect(bad).toBeDefined();
    expect(bad!.detail).toMatch(/FROM action_items/);

    // The fix: match the table ANYWHERE (word-bounded) – the same one-statement assertion, root-agnostic.
    const dir2 = mkProject();
    write(dir2, "tests/test_single_select_fitness.py", hook('r"\\baction_items\\b"'));
    expect(checkTestSmells({ projectDir: dir2 }).violations.some((v) => v.smell === "query-count-from-clause")).toBe(false);

    // Driver-fixable, so NOT an author-layer re-author class (the deploy-verify test-smell route repairs it).
    expect(AUTHOR_LAYER_TEST_SMELLS.has("query-count-from-clause" as never)).toBe(false);
  });

  it("pytest-bdd-parse-conversion: flags a parse() step pattern using !r/!s/!a, not a spec-only or quoted pattern", () => {
    // !r conversion — the parse lib can't match it → StepDefinitionNotFoundError.
    const dir = mkProject();
    write(dir, "tests/step_defs/test_stock.py",
      `@then(parsers.parse("the serial_number matches {serial!r}"))\ndef then_serial(serial, ctx):\n    pass\n`);
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("pytest-bdd-parse-conversion");
    expect(bad.violations[0].detail).toMatch(/!r/);

    // !s is equally unsupported.
    const dir2 = mkProject();
    write(dir2, "tests/step_defs/test_stock.py",
      `@given(parsers.parse("a row at location {loc!s} is seeded"))\ndef given_row(loc):\n    pass\n`);
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(false);

    // A quoted value with NO conversion is the correct form — clean.
    const dir3 = mkProject();
    write(dir3, "tests/step_defs/test_stock.py",
      `@then(parsers.parse('the serial_number matches "{serial}"'))\ndef then_serial(serial, ctx):\n    pass\n`);
    expect(checkTestSmells({ projectDir: dir3 }).clean).toBe(true);

    // A format SPEC ({name:d}) IS supported by parse — not flagged.
    const dir4 = mkProject();
    write(dir4, "tests/step_defs/test_stock.py",
      `@then(parsers.parse("the quantity is {qty:d}"))\ndef then_qty(qty):\n    pass\n`);
    expect(checkTestSmells({ projectDir: dir4 }).clean).toBe(true);
  });

  it("reversible-invariant-round-trip: flags a forward-only test covering a migration_reversible invariant, not a round-trip", () => {
    const dir = mkProject();
    write(dir, ".consort/features/F1/architecture.json", JSON.stringify({
      persistence_invariants: [{ id: "PI1-expand-migration-reversible", type: "migration_reversible", table: "stock_records" }],
    }));
    write(dir, ".consort/features/F1/test-list.json", JSON.stringify({ items: [
      { id: "T9", invariant_id: "PI1-expand-migration-reversible", description: "seed rows, run alembic upgrade head, assert columns present" },
    ] }));
    const bad = checkTestSmells({ projectDir: dir });
    expect(bad.clean).toBe(false);
    expect(bad.violations[0].smell).toBe("reversible-invariant-round-trip");

    const dir2 = mkProject();
    write(dir2, ".consort/features/F1/architecture.json", JSON.stringify({
      persistence_invariants: [{ id: "PI1-expand-migration-reversible", type: "migration_reversible", table: "stock_records" }],
    }));
    write(dir2, ".consort/features/F1/test-list.json", JSON.stringify({ items: [
      { id: "T14", invariant_id: "PI1-expand-migration-reversible", description: "downgrade -1 then upgrade head, assert schema recreated" },
    ] }));
    expect(checkTestSmells({ projectDir: dir2 }).clean).toBe(true);

    const dir3 = mkProject();
    write(dir3, ".consort/features/F1/architecture.json", JSON.stringify({
      persistence_invariants: [{ id: "PI2-not-null", type: "not_null", table: "stock_records" }],
    }));
    write(dir3, ".consort/features/F1/test-list.json", JSON.stringify({ items: [] }));
    expect(checkTestSmells({ projectDir: dir3 }).clean).toBe(true);

    // Round-trip credited when the description names BOTH directions, even when a
    // descriptive clause pushes downgrade/upgrade >80 chars apart (the stockflow-3-100
    // T25 false positive that the old proximity window mis-flagged as forward-only).
    const dir4 = mkProject();
    write(dir4, ".consort/features/F1/architecture.json", JSON.stringify({
      persistence_invariants: [{ id: "PI5-par-level-additive-migration", type: "migration_reversible", table: "stock_records" }],
    }));
    write(dir4, ".consort/features/F1/test-list.json", JSON.stringify({ items: [
      { id: "T25", invariant_id: "PI5-par-level-additive-migration", description: "A single-step downgrade on the real branch database removes the par_level column from stock_records; a subsequent upgrade re-adds the nullable par_level column, proving schema recreation" },
    ] }));
    expect(checkTestSmells({ projectDir: dir4 }).clean).toBe(true);

    // Regression (live T9 HIL false-positive): a GERUND-worded round-trip is a genuine
    // round-trip even though the bare words downgrade/upgrade/round-trip never appear. The
    // prior exact-word regex (\bdowngrade\b / \bupgrade\b) missed "Downgrading"/"upgrading"
    // and bounced a correct, down_revision-pinned test to the HIL.
    const dir5 = mkProject();
    write(dir5, ".consort/features/F1/architecture.json", JSON.stringify({
      persistence_invariants: [{ id: "PI4-migration-reversible", type: "migration_reversible", table: "stock_records" }],
    }));
    write(dir5, ".consort/features/F1/test-list.json", JSON.stringify({ items: [
      { id: "T9", invariant_id: "PI4-migration-reversible", description: "Downgrading to the create-table migration's own down_revision then upgrading head recreates stock_records with its columns, unique constraint and check constraint (marked @pytest.mark.migration)" },
    ] }));
    expect(checkTestSmells({ projectDir: dir5 }).clean).toBe(true);
  });
});

// greenOpenCycle wiring: the gate runs even when the honest verify PASSES – a
// flaky/unsatisfiable test can green locally while the app is correct, so the smell
// must route a test-author fix BEFORE anything ships (issue #199).
describe("greenOpenCycle: a smell-laden test is caught proactively at GREEN", () => {
  const F = "F1";
  const S = "S1";
  const writeJson = (file: string, obj: unknown): void => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n");
  const pass: GreenVerifier = async () => ({ passed: true, summary: "all tests green" });

  it("a PASSING verify + a loose-locator spec converts to a routed test-author fix (does not green)", async () => {
    const project = mkProject();
    const tdd = path.join(project, ".sftdd");
    const acsDir = path.join(tdd, "features", F, "stories", S, "acs");
    fs.mkdirSync(acsDir, { recursive: true });
    writeJson(path.join(acsDir, "AC1.json"), { id: "AC1", layer: "E2E", text: "quantity cell" });
    const items = [{ id: "T20", description: "quantity cell shows 5", ac_id: "AC1", status: "pending" }];
    writeJson(path.join(tdd, "features", F, "stories", S, "test-list-per-story.json"), { feature_id: F, story_id: S, items });
    writeJson(path.join(tdd, "features", F, "test-list.json"), { feature_id: F, items });
    const expDir = path.join(tdd, "experiments", F, S, "exp1");
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(path.join(expDir, "branch.txt"), "experiment-s1-exp1");
    writeJson(path.join(expDir, "outcomes.json"), { status: "running" });
    write(project, "client/tests/e2e/stock.spec.ts", `await expect(page.getByText("5")).toBeVisible();\n`);

    beginNextPendingCycle({ consortDir: tdd, featureId: F, story: S });
    const r = await greenOpenCycle({ consortDir: tdd, featureId: F, story: S, verify: pass });

    expect(r.recorded).toBe(false);
    expect(r.needsAssess).toBe(true);
    expect(r.summary).toMatch(/TEST-AUTHORING-SMELL/);
  });

  // An AUTHOR-LAYER smell (migration-reversibility class) is NOT closable by a surgical
  // Driver repair, so it must ESCALATE on the first failure (not route needsAssess ->
  // driver-repair, which loops forever on a test the driver cannot green — the observed churn).
  it("a PASSING verify + an author-layer reversible-invariant-round-trip smell ESCALATES (never a driver repair loop)", async () => {
    const project = mkProject();
    const tdd = path.join(project, ".consort");
    const acsDir = path.join(tdd, "features", F, "stories", S, "acs");
    fs.mkdirSync(acsDir, { recursive: true });
    writeJson(path.join(acsDir, "AC1.json"), { id: "AC1", layer: "E2E", text: "migration reversible" });
    const items = [{ id: "T9", invariant_id: "PI1-migration-reversible", description: "seed rows, run alembic upgrade head, assert columns present", ac_id: "AC1", status: "pending" }];
    writeJson(path.join(tdd, "features", F, "stories", S, "test-list-per-story.json"), { feature_id: F, story_id: S, items });
    writeJson(path.join(tdd, "features", F, "test-list.json"), { feature_id: F, items });
    writeJson(path.join(tdd, "features", F, "architecture.json"), {
      persistence_invariants: [{ id: "PI1-migration-reversible", type: "migration_reversible", table: "stock_records" }],
    });
    const expDir = path.join(tdd, "experiments", F, S, "exp1");
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(path.join(expDir, "branch.txt"), "experiment-s1-exp1");
    writeJson(path.join(expDir, "outcomes.json"), { status: "running" });

    beginNextPendingCycle({ consortDir: tdd, featureId: F, story: S });
    const r = await greenOpenCycle({ consortDir: tdd, featureId: F, story: S, verify: pass });

    expect(r.recorded).toBe(false);
    expect(r.escalated).toBe(true);
    expect(r.needsAssess).toBeFalsy();
    expect(r.escalation?.source).toBe("test-authoring-smell");
    expect(r.summary).toMatch(/TEST-AUTHORING-SMELL/);
  });

  // A FAILING verify on an AUTHOR-LAYER smell (unpinned-schema-diff-baseline, the F6/S3 T44 class): the
  // test is unsatisfiable (the parent-aware diff is empty on the verify's already-migrated child branch),
  // so it never greens -> the passed-path smell scan never ran, and it used to fall through to a Navigator
  // assess. It must now ESCALATE deterministically on the FIRST failure with the exact re-author remedy.
  const fail: GreenVerifier = async () => ({ passed: false, summary: "GREEN verify FAILED against the running app" });
  it("a FAILING verify + an author-layer unpinned-schema-diff-baseline smell ESCALATES deterministically (no Navigator assess)", async () => {
    const project = mkProject();
    const tdd = path.join(project, ".consort");
    const acsDir = path.join(tdd, "features", F, "stories", S, "acs");
    fs.mkdirSync(acsDir, { recursive: true });
    writeJson(path.join(acsDir, "AC1.json"), { id: "AC1", layer: "Infra", text: "contract drops tracking_code" });
    const items = [{ id: "T44", description: "parent-aware schema diff lists tracking_code removed", ac_id: "AC1", status: "pending" }];
    writeJson(path.join(tdd, "features", F, "stories", S, "test-list-per-story.json"), { feature_id: F, story_id: S, items });
    writeJson(path.join(tdd, "features", F, "test-list.json"), { feature_id: F, items });
    const expDir = path.join(tdd, "experiments", F, S, "exp1");
    fs.mkdirSync(expDir, { recursive: true });
    fs.writeFileSync(path.join(expDir, "branch.txt"), "experiment-s1-exp1");
    writeJson(path.join(expDir, "outcomes.json"), { status: "running" });
    // The T44-shape test: runs lakebase-schema-diff with NO --against baseline.
    write(project, "tests/test_s3_contract_drop.py",
      `import subprocess, os\n` +
      `out = subprocess.run([root/"scripts"/"lk", "lakebase-schema-diff",\n` +
      `  "--instance", inst, "--branch", os.environ["LAKEBASE_BRANCH_ID"], "--format", "markdown"],\n` +
      `  capture_output=True, text=True, check=True).stdout\n` +
      `assert any("tracking_code" in l for l in out.splitlines())\n`);

    beginNextPendingCycle({ consortDir: tdd, featureId: F, story: S });
    const r = await greenOpenCycle({ consortDir: tdd, featureId: F, story: S, verify: fail });

    expect(r.recorded).toBe(false);
    expect(r.escalated).toBe(true);
    expect(r.needsAssess).toBeFalsy(); // deterministic — NOT routed to the Navigator assess
    expect(r.escalation?.source).toBe("test-authoring-smell");
    expect(r.escalation?.reason).toMatch(/--against|RE-AUTHOR/);
  });
});

describe("e2e-reread-without-confirmation (resilience family — the F5 -> F2 @T78 shape, verbatim from the bed)", () => {
  // T78: assert the (optimistic) value, reload, re-assert — with NO confirmed signal before the reload.
  const T78 = [
    `test("inline adjust persists across reload @T78", async ({ page }) => {`,
    `  const row = await adjustInline(page, sku);`,
    `  await expect(row.getByTestId("stock-cell-quantity")).toHaveText("7");`,
    `  await page.reload();`,
    `  await expect(rowFor(page, sku).getByTestId("stock-cell-quantity")).toHaveText("7");`,
    `});`,
  ];
  it("FLAGS T78: a persistence round-trip (assert -> reload -> re-assert) with no confirmed signal before the reload", () => {
    expect(e2eRereadWithoutConfirmation(T78)).toEqual([4]); // the `await page.reload();` line
  });

  it("also flags the goto-back variant (re-read via navigation, not only reload)", () => {
    const gotoVariant = [
      `test("adjust persists when you navigate back", async ({ page }) => {`,
      `  await adjustInline(page, sku);`,
      `  await expect(row.getByTestId("stock-cell-quantity")).toHaveText("7");`,
      `  await page.goto("/");`,
      `  await expect(rowFor(page, sku).getByTestId("stock-cell-quantity")).toHaveText("7");`,
      `});`,
    ];
    expect(e2eRereadWithoutConfirmation(gotoVariant)).toEqual([4]);
  });

  it("does NOT flag the resilient sibling that awaits the success flash before trusting the value (T76 shape, no reload)", () => {
    const T76 = [
      `test("inline adjust settles to the server-confirmed quantity @T76", async ({ page }) => {`,
      `  const row = await adjustInline(page, sku);`,
      `  await expect(row.getByTestId("stock-cell-quantity")).toHaveText("7");`,
      `  await expect(row).toHaveAttribute("data-flash", "success");`,
      `});`,
    ];
    expect(e2eRereadWithoutConfirmation(T76)).toEqual([]);
  });

  it("does NOT flag a reload that FOLLOWS a confirmed signal (T91: awaits the *-error status before reloading)", () => {
    const T91 = [
      `test("inline adjust rejected inline and rolls back @T91", async ({ page }) => {`,
      `  await row.getByTestId("stock-adjust-submit").click();`,
      `  await expect(row.getByTestId("stock-adjust-error")).toHaveText("Quantity would go below zero");`,
      `  await expect(row.getByTestId("stock-cell-quantity")).toHaveText("10");`,
      `  await page.reload();`,
      `  await expect(rowFor(page, sku).getByTestId("stock-cell-quantity")).toHaveText("10");`,
      `});`,
    ];
    expect(e2eRereadWithoutConfirmation(T91)).toEqual([]);
  });

  it("does NOT flag a FORWARD navigation to perform a write, when the real re-read IS confirmed (T49 shape, verbatim from the bed F6/S2)", () => {
    // A resilient persistence test: read an initial count on "/", navigate to the form, write,
    // AWAIT the server-confirmed signal (waitForResponse 201 + success flash), THEN go back to "/"
    // and re-assert. The `goto("/stock/new")` is forward navigation to do the write — NOT a re-read.
    // The detector must not pair that goto's "before" (the initial count read) with the final
    // re-assert that belongs to the confirmed re-read: a confirm / a later re-read sits between them.
    const T49 = [
      `test("filing a nonconforming record raises integrity-count by exactly one after reload @T49", async ({ page }) => {`,
      `  await page.goto("/");`,
      `  const count = page.getByTestId("integrity-probe").getByTestId("integrity-count");`,
      `  await expect(count).toHaveText(/^\\d+$/);`,
      `  const prior = Number(await count.textContent());`,
      `  await page.goto("/stock/new");`,
      `  await page.getByTestId("stock-record-sku").fill("PRB-x");`,
      `  const written = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/stock-records");`,
      `  await page.getByTestId("stock-record-submit").click();`,
      `  expect((await written).status()).toBe(201);`,
      `  await expect(page.getByTestId("stock-record-success")).toBeVisible();`,
      `  await page.goto("/");`,
      `  await expect(page.getByTestId("integrity-probe").getByTestId("integrity-count")).toHaveText(String(prior + 1));`,
      `});`,
    ];
    expect(e2eRereadWithoutConfirmation(T49)).toEqual([]);
  });

  it("does NOT flag when the write is confirmed inside a CALLED HELPER before the re-read (bed F6/S1 T29: file() awaits the success seam)", () => {
    // The resilient ENCAPSULATION pattern: a `file()` helper POSTs + awaits waitForResponse + the
    // *-success seam, the test calls it, then re-reads. The confirmation is in the helper, not inline —
    // the detector must credit the helper call or it false-positives on a correctly-resilient test (the
    // spurious HIL no re-author could clear). Verbatim shape from the bed.
    const helperConfirmed = [
      `async function file(page, sku, code = "") {`,
      `  await page.goto("/stock/new");`,
      `  const written = page.waitForResponse((r) => r.request().method() === "POST" && r.ok());`,
      `  await page.getByTestId("stock-record-submit").click();`,
      `  await written;`,
      `  await expect(page.getByTestId("stock-record-success")).toBeVisible();`,
      `}`,
      `test("row with tracking code loads on / and detail @T29", async ({ page }) => {`,
      `  await file(page, sku, code);`,
      `  await page.goto("/");`,
      `  await expect(row.getByTestId("row-tracking-code")).toContainText(code);`,
      `  await page.goto(\`/sku/\${sku}?location=A-01\`);`,
      `  await expect(page.getByTestId("detail-tracking-code")).toContainText(code);`,
      `});`,
    ];
    expect(e2eRereadWithoutConfirmation(helperConfirmed)).toEqual([]);
  });

  it("STILL flags a non-resilient test even when some confirming helper is DEFINED but NOT called before the re-read", () => {
    // Crediting helpers must not blind the detector: the confirming helper exists in the file but this
    // test never calls it before the raced re-read, so the round-trip is still non-resilient.
    const definedbutUncalled = [
      `async function file(page, sku) {`,
      `  await page.getByTestId("stock-record-submit").click();`,
      `  await expect(page.getByTestId("stock-record-success")).toBeVisible();`,
      `}`,
      `test("inline adjust persists across reload @T78", async ({ page }) => {`,
      `  const row = await adjustInline(page, sku);`,
      `  await expect(row.getByTestId("stock-cell-quantity")).toHaveText("7");`,
      `  await page.reload();`,
      `  await expect(rowFor(page, sku).getByTestId("stock-cell-quantity")).toHaveText("7");`,
      `});`,
    ];
    expect(e2eRereadWithoutConfirmation(definedbutUncalled)).toEqual([8]); // the `await page.reload();` line
  });

  it("does NOT flag a setup goto / read-only reload with no optimistic pre-assertion (a reachability check)", () => {
    const readOnly = [
      `test("about page survives a reload", async ({ page }) => {`,
      `  await page.goto("/about");`,
      `  await page.reload();`,
      `  await expect(page.getByRole("heading")).toHaveText("About");`,
      `});`,
    ];
    expect(e2eRereadWithoutConfirmation(readOnly)).toEqual([]);
  });
});

describe("e2e-timing-dependent-wait (resilience family — sleep-and-hope)", () => {
  it("FLAGS a fixed-duration waitForTimeout and a bare sleep()", () => {
    const flaky = [
      `test("eventually shows the toast", async ({ page }) => {`,
      `  await submit(page);`,
      `  await page.waitForTimeout(1000);`,
      `  await expect(page.getByTestId("toast")).toBeVisible();`,
      `  await sleep(500);`,
      `});`,
    ];
    expect(e2eTimingDependentWait(flaky)).toEqual([3, 5]);
  });

  it("does NOT flag a condition wait (waitForResponse / auto-waiting expect)", () => {
    const resilient = [
      `test("shows the toast", async ({ page }) => {`,
      `  await Promise.all([page.waitForResponse("**/api/x"), submit(page)]);`,
      `  await expect(page.getByTestId("toast")).toBeVisible();`,
      `});`,
    ];
    expect(e2eTimingDependentWait(resilient)).toEqual([]);
  });
});

describe("e2e-out-of-band-db-read (resilience family — the F6/S2 @T36 integrity-probe cross-DB shape)", () => {
  it("FLAGS a dbCount() that shells out via `uv run python` + SessionLocal (verbatim from the bed)", () => {
    // The exact T36 shape: a child-process shell-out reads a SEPARATE DB to get the expected value.
    const T36 = [
      `const dbCount = (): number =>`,
      `  Number(`,
      `    execFileSync(`,
      `      "uv",`,
      `      ["run", "--project", "..", "python", "-c",`,
      `       "from app.database import SessionLocal; import sqlalchemy as sa; print(SessionLocal().execute(sa.text('SELECT COUNT(*) FROM stock_records WHERE batch IS NULL')).scalar_one())"],`,
      `      { encoding: "utf8", cwd: ".." },`,
      `    ).trim(),`,
      `  );`,
    ];
    // The exec call line (line 3) is flagged — its region reaches a DB (uv/python/SessionLocal/SELECT).
    expect(e2eOutOfBandDbRead(T36)).toContain(3);
  });

  it("FLAGS a direct node-postgres client opened inside the spec", () => {
    const directPg = [
      `import { Pool } from "pg";`,
      `test("count matches @T99", async ({ page }) => {`,
      `  const pool = new Pool({ connectionString: process.env.DATABASE_URL });`,
      `  const { rows } = await pool.query("SELECT COUNT(*) FROM stock_records");`,
      `  await expect(page.getByTestId("count")).toHaveText(String(rows[0].count));`,
      `});`,
    ];
    expect(e2eOutOfBandDbRead(directPg)).toContain(3); // the `new Pool(` line
  });

  it("does NOT flag the resilient sibling that reads expected from the /api response (the T38 shape)", () => {
    const T38 = [
      `test("integrity-total shows the live total @T38", async ({ page, request, baseURL }) => {`,
      `  await seed(request, baseURL);`,
      `  const respP = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/integrity-probe");`,
      `  await page.goto("/integrity");`,
      `  const body = await (await respP).json();`,
      `  await expect(page.getByTestId("integrity-total")).toHaveText(\`of \${body.total} records\`);`,
      `});`,
    ];
    expect(e2eOutOfBandDbRead(T38)).toEqual([]);
  });

  it("does NOT flag seeding/asserting through the app over /api (request.post, fetch)", () => {
    const throughApp = [
      `test("seeds then shows @T40", async ({ page, request, baseURL }) => {`,
      `  const r = await request.post(\`\${baseURL}/api/stock-records\`, { data: { sku: "X" } });`,
      `  expect(r.status()).toBe(201);`,
      `  await page.goto("/");`,
      `  await expect(page.getByTestId("row")).toBeVisible();`,
      `});`,
    ];
    expect(e2eOutOfBandDbRead(throughApp)).toEqual([]);
  });

  it("does NOT flag spawning the app server (uvicorn) — the legit Playwright webServer boot, not a DB read", () => {
    // The false positive the live reprove surfaced: `uv run uvicorn app.main:app --port N` STARTS the app.
    const serverBoot = [
      `const server = spawn("uv", ["run", "--project", "..", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(bp)], {`,
      `  encoding: "utf8",`,
      `});`,
    ];
    expect(e2eOutOfBandDbRead(serverBoot)).toEqual([]);
  });

  it("FLAGS a `python -c` probe even when the SQL lives in a referenced variable", () => {
    // integrity-probe-zero.spec.ts:9 shape — the args region shows only `"python", "-c", code`.
    const varScript = [
      `const code = "from app.database import SessionLocal; print(...)";`,
      `const n = execFileSync("uv", ["run", "--project", "..", "python", "-c", code], { encoding: "utf8", cwd: ".." });`,
    ];
    expect(e2eOutOfBandDbRead(varScript)).toContain(2); // the execFileSync line
  });
});

describe("migration-idle-transaction (resilience family — the F2/S1 T13 IdleInTransactionSessionTimeout shape)", () => {
  it("FLAGS a round-trip test that holds a snapshot() read open across command.upgrade (verbatim from the bed)", () => {
    const lines = [
      `def snapshot(session):`,
      `    return session.execute(text("select count(*) from stock_records")).all()`,
      ``,
      `def test_stock_records_survive_adjustments_migration_round_trip(db_session):`,
      `    before = snapshot(db_session)`,
      `    command.upgrade(cfg, "head")`,
      `    command.downgrade(cfg, "-1")`,
      `    after = snapshot(db_session)`,
      `    assert before == after`,
    ];
    // the open read (via snapshot, which never commits) races the upgrade at line 6
    expect(pyMigrationIdleTransaction(lines)).toEqual([6]);
  });

  it("also flags an INLINE session read held across the migration", () => {
    const lines = [
      `def test_round_trip(db_session):`,
      `    rows = db_session.execute(text("select 1")).all()`,
      `    command.upgrade(cfg, "head")`,
      `    assert rows`,
    ];
    expect(pyMigrationIdleTransaction(lines)).toEqual([3]);
  });

  it("does NOT flag when the read is rolled back before the migration (inline hygiene)", () => {
    const lines = [
      `def test_round_trip(db_session):`,
      `    before = db_session.execute(text("select count(*) from stock_records")).all()`,
      `    db_session.rollback()`,
      `    command.upgrade(cfg, "head")`,
      `    command.downgrade(cfg, "-1")`,
      `    assert before is not None`,
    ];
    expect(pyMigrationIdleTransaction(lines)).toEqual([]);
  });

  it("does NOT flag when snapshot() rolls back internally (the resilient helper the re-author produces)", () => {
    const lines = [
      `def snapshot(session):`,
      `    rows = session.execute(text("select count(*) from stock_records")).all()`,
      `    session.rollback()`,
      `    return rows`,
      ``,
      `def test_round_trip(db_session):`,
      `    before = snapshot(db_session)`,
      `    command.upgrade(cfg, "head")`,
      `    after = snapshot(db_session)`,
      `    assert before == after`,
    ];
    expect(pyMigrationIdleTransaction(lines)).toEqual([]);
  });

  it("does NOT flag a short-lived `with engine.connect()` read (auto-closed, no idle tx)", () => {
    const lines = [
      `def test_round_trip(engine):`,
      `    with engine.connect() as c:`,
      `        before = c.execute(text("select 1")).all()`,
      `    command.upgrade(cfg, "head")`,
      `    assert before`,
    ];
    expect(pyMigrationIdleTransaction(lines)).toEqual([]);
  });

  it("does NOT flag a non-migration test that reads a session (needs BOTH a migration + an open read)", () => {
    const lines = [
      `def test_adjust_level(db_session):`,
      `    db_session.execute(text("insert into stock_records ..."))`,
      `    db_session.commit()`,
      `    assert db_session.execute(text("select 1")).scalar() == 1`,
    ];
    expect(pyMigrationIdleTransaction(lines)).toEqual([]);
  });
});

describe("the test-RESILIENCE family routes the AUTO Navigator reauthor turn (NOT HIL / author-layer, NOT Driver)", () => {
  it("the resilience smells are in RESILIENCE_TEST_SMELLS and NOT in AUTHOR_LAYER_TEST_SMELLS", () => {
    expect(RESILIENCE_TEST_SMELLS.has("e2e-reread-without-confirmation")).toBe(true);
    expect(RESILIENCE_TEST_SMELLS.has("e2e-timing-dependent-wait")).toBe(true);
    expect(RESILIENCE_TEST_SMELLS.has("migration-idle-transaction")).toBe(true);
    expect(RESILIENCE_TEST_SMELLS.has("e2e-out-of-band-db-read")).toBe(true);
    // NOT author-layer: author-layer HIL-escalates; resilience smells auto-route the Navigator reauthor turn.
    expect(AUTHOR_LAYER_TEST_SMELLS.has("e2e-reread-without-confirmation")).toBe(false);
    expect(AUTHOR_LAYER_TEST_SMELLS.has("e2e-timing-dependent-wait")).toBe(false);
    expect(AUTHOR_LAYER_TEST_SMELLS.has("e2e-out-of-band-db-read")).toBe(false);
  });
  it("resilienceViolations filters a scan to just the resilience smells", () => {
    const result = {
      clean: false,
      violations: [
        { smell: "e2e-reread-without-confirmation" as const, file: "a.spec.ts", line: 1, text: "", detail: "" },
        { smell: "loose-locator" as const, file: "a.spec.ts", line: 2, text: "", detail: "" },
      ],
    };
    expect(resilienceViolations(result).map((v) => v.smell)).toEqual(["e2e-reread-without-confirmation"]);
  });
});

describe("AUTHOR_LAYER_TEST_SMELLS: the re-author classes (migration-reversibility + topology-dependent schema-diff)", () => {
  it("holds exactly the RE-AUTHOR smells (pin down_revision / restructure to a round-trip / pin the schema-diff --against baseline)", () => {
    expect([...AUTHOR_LAYER_TEST_SMELLS].sort()).toEqual(
      ["relative-migration-revision", "reversible-invariant-round-trip", "unpinned-schema-diff-baseline"],
    );
  });
  it("excludes the surgically Driver-fixable smells, INCLUDING migration-marker-presence (adding @pytest.mark.migration is a mechanical marker edit that greens the verify, so it must not HIL-stop the drive)", () => {
    for (const surgical of ["loose-locator", "delete-teardown", "broad-integrity-except", "vi-mock-tdz", "fixed-key-e2e", "whole-table-aggregate", "migration-marker-presence"] as const) {
      expect(AUTHOR_LAYER_TEST_SMELLS.has(surgical)).toBe(false);
    }
  });
});

describe("checkTestSmells: unpinned-schema-diff-baseline (topology-dependent parent-aware diff)", () => {
  it("flags a verify test that runs lakebase-schema-diff with no --against baseline (the F6/S3 T44 class)", () => {
    const dir = mkProject();
    write(dir, "tests/test_s3_contract_drop.py",
      `import subprocess, os\n` +
      `out = subprocess.run([root/"scripts"/"lk", "lakebase-schema-diff",\n` +
      `  "--instance", inst, "--branch", os.environ["LAKEBASE_BRANCH_ID"], "--format", "markdown"],\n` +
      `  capture_output=True, text=True, check=True).stdout\n` +
      `assert any("tracking_code" in l for l in out.splitlines())\n`);
    const r = checkTestSmells({ projectDir: dir });
    expect(r.violations.some((v) => v.smell === "unpinned-schema-diff-baseline")).toBe(true);
    expect(r.violations.find((v) => v.smell === "unpinned-schema-diff-baseline")!.detail).toMatch(/--against/);
    expect(AUTHOR_LAYER_TEST_SMELLS.has("unpinned-schema-diff-baseline")).toBe(true); // re-author, not a driver repair
  });

  it("does NOT flag a schema-diff invocation that pins a fixed --against baseline", () => {
    const dir = mkProject();
    write(dir, "tests/test_s3_contract_drop.py",
      `import subprocess\n` +
      `out = subprocess.run([root/"scripts"/"lk", "lakebase-schema-diff",\n` +
      `  "--instance", inst, "--branch", branch, "--against", "main", "--format", "markdown"],\n` +
      `  capture_output=True, text=True, check=True).stdout\n` +
      `assert any("tracking_code" in l for l in out.splitlines())\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "unpinned-schema-diff-baseline")).toBe(false);
  });

  it("does NOT flag a test that never invokes the schema-diff tool", () => {
    const dir = mkProject();
    write(dir, "tests/test_schema.py", `cols = inspect(engine).get_columns("stock_records")\nassert "tracking_code" not in [c["name"] for c in cols]\n`);
    expect(checkTestSmells({ projectDir: dir }).violations.some((v) => v.smell === "unpinned-schema-diff-baseline")).toBe(false);
  });
});
