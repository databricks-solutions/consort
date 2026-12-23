// /deploy substrate: ship a built feature to a target and verify it is
// reachable. Targets are declared in the project's deploy-targets.yaml, each
// carrying a `type` discriminator. Only `type: local` is implemented today
// (run the app on this machine, poll until it answers); remote types
// (databricks-app, vercel) are recognized but refused with a clear message
// until they land.
//
// Local deploy is the per-sprint "working software" target: it starts the app
// and waits until base_url+health_path returns ANY HTTP response (the server is
// up; a 404 still proves liveness), so each iteration ends as running,
// reachable software the HIL can use. The started process is left running (pid
// recorded under .tdd/deploy/<target>.pid) so feature verification can hit it;
// `stopLocal` tears it down.

import { execSync, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readTargets } from "@databricks-solutions/lakebase-scm-utils/lakebase";
import { pollUntil } from "@databricks-solutions/lakebase-scm-utils/util";
import { resolveConsortDir, findFeatureDir } from "../../consort/config/consort-paths.js";
import { writeEscalation } from "../../consort/gates/escalation.js";
import {
  parseFailedNodeIds,
  verifyFailureDigest,
  classifyDeployVerifyFailure,
  classifyDeployVerifyTestSmell,
  collectTightenedColumns,
  tightenedColumnsInFailure,
  storyBehaviorAcs,
  writeDeployVerifyAssessMarker,
  readDeployVerifyAssessMarker,
  clearDeployVerifyAssessMarker,
} from "../../consort/smells/deploy-verify-assess.js";
import { collectDroppedColumns, DEFAULT_MIGRATION_DIRS } from "../../consort/architecture/test-smell-clean.js";
import { supersededTestCandidates } from "../../consort/architecture/contract-clean.js";
import { checkE2eRegexClean, summarizeE2eRegexViolations, E2E_REGEX_REMEDIATION } from "../../consort/architecture/e2e-regex-clean.js";
import { emitAgentLogEvent, type AgentLogIoOpts } from "../../consort/logging/agent-log.js";
import type { AgentLogEventName } from "../../consort/logging/agent-log-events.js";
import {
  withEphemeralVerifyBranch,
  ephemeralVerifyBranchName,
  type EphemeralVerifyOps,
} from "../../consort/smells/ephemeral-verify.js";
import { consortEnv } from "../../consort/config/consort-env.js";
import { featureTestFiles } from "./feature-test-scope.js";
import { ciFailureForcesFullSuite } from "./ci-failure.js";
import { readIntegrationMarker } from "./integrate-parent.js";

/** Read the Lakebase project id from the project's .env (LAKEBASE_PROJECT_ID). */
export function readProjectInstance(projectDir: string): string | undefined {
  // Primary: the app's .env (LAKEBASE_PROJECT_ID). FALLBACK: the authoritative SCM workflow state
  // (.lakebase/workflow-state.json `project_id`) — the project id's real source of truth. Without the
  // fallback, a project whose .env omits LAKEBASE_PROJECT_ID (older scaffold / hand-rehydrated) resolves
  // NO instance, so the ephemeral verify SILENTLY degrades to an in-place run on the shared branch and
  // rows accumulate across cycles. Reading the SCM state closes that one-source-of-truth gap.
  try {
    const m = readFileSync(join(projectDir, ".env"), "utf8").match(/^\s*LAKEBASE_PROJECT_ID\s*=\s*(.+?)\s*$/m);
    const fromEnv = m ? m[1].replace(/^["']|["']$/g, "").trim() : "";
    if (fromEnv) return fromEnv;
  } catch {
    /* fall through to the SCM workflow state */
  }
  try {
    const ws = JSON.parse(readFileSync(join(projectDir, ".lakebase", "workflow-state.json"), "utf8")) as {
      project_id?: string;
    };
    return ws.project_id?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The database the app is CONFIGURED to connect to, read from the project's
 * .env so the ephemeral verify runs against the SAME database the app ships
 * against (not a silent `databricks_postgres` fallback). This closes a
 * test-what-ships hole: an app misconfigured to a database the substrate never
 * provisioned (e.g. a domain-named `stockflow` that no one CREATE DATABASE'd)
 * would otherwise pass verify against `databricks_postgres` while the shipped
 * app cannot connect at all.
 *
 * Authoritative source is the DATABASE_URL path segment (what the app actually
 * connects with; the last non-commented occurrence wins – the post-checkout
 * hook appends a fresh line on each switch), then DB_NAME. Returns undefined
 * when neither is set, so callers fall back to the substrate default.
 */
export function readAppDatabaseName(projectDir: string): string | undefined {
  let env: string;
  try {
    env = readFileSync(join(projectDir, ".env"), "utf8");
  } catch {
    return undefined;
  }
  const urlLine = env
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^DATABASE_URL\s*=\s*\S/.test(l))
    .pop();
  if (urlLine) {
    const raw = urlLine.replace(/^DATABASE_URL\s*=\s*/, "").replace(/^["']|["']$/g, "");
    try {
      // Normalize dialect-qualified schemes (postgresql+psycopg://) so URL parses.
      const db = new URL(raw.replace(/^postgresql\+[^:]+:/, "postgresql:")).pathname.replace(/^\//, "");
      if (db) return decodeURIComponent(db);
    } catch {
      /* malformed URL – fall through to DB_NAME */
    }
  }
  const m = env.match(/^\s*DB_NAME\s*=\s*(.+?)\s*$/m);
  const name = m ? m[1].replace(/^["']|["']$/g, "").trim() : "";
  return name || undefined;
}

/**
 * Run the feature-verify, by DEFAULT on a DISPOSABLE child branch. Whenever the
 * deploy is bound to an experiment branch (`lakebaseBranch`) of a resolvable
 * Lakebase project, fork a short-lived child off that branch, point the verify
 * at it (VERIFY_DATABASE_URL), and delete it after – so the suite's migration
 * up/down fixtures mutate a throwaway DB instead of leaving the shared branch
 * half-migrated for the next story's verify (the thrash fix; Lakebase branching
 * makes the fork + teardown ~instant). Set `LAKEBASE_CONSORT_EPHEMERAL_VERIFY=0` to opt
 * OUT (plain in-place verify); also falls back in-place when there is no
 * experiment branch / instance to fork from. Always returns the pass/fail boolean.
 */
async function runVerifyMaybeEphemeral(
  runVerify: (cmd: string, cwd: string, env?: NodeJS.ProcessEnv) => boolean | { passed: boolean; output?: string },
  cmd: string,
  projectDir: string,
  env: NodeJS.ProcessEnv | undefined,
  lakebaseBranch: string | undefined,
  now: () => Date,
  ops?: EphemeralVerifyOps,
): Promise<VerifyRun> {
  const optedOut = consortEnv("EPHEMERAL_VERIFY") === "0";
  const instance = lakebaseBranch && !optedOut ? readProjectInstance(projectDir) : undefined;
  if (!instance || !lakebaseBranch) {
    // Make the degradation LOUD: a verify bound to a branch but with no resolvable instance (and not
    // explicitly opted out) runs IN-PLACE on the shared branch — cross-run state bleeds and rows
    // accumulate, which silently masks test-owns-state bugs that then only surface in CI. Never silent.
    if (lakebaseBranch && !optedOut && !instance) {
      process.stderr.write(
        `consort: ephemeral verify could NOT resolve a Lakebase instance for ${projectDir} ` +
          `(no LAKEBASE_PROJECT_ID in .env, no project_id in .lakebase/workflow-state.json) — running IN-PLACE ` +
          `on the shared branch "${lakebaseBranch}". Isolation is OFF (rows accumulate; CI may diverge). ` +
          `Set LAKEBASE_PROJECT_ID, or LAKEBASE_CONSORT_EPHEMERAL_VERIFY=0 to silence this.\n`,
      );
    }
    return normalizeVerifyRun(runVerify(cmd, projectDir, env));
  }
  // Unique per attempt: a time prefix (debuggable) plus a random suffix, so a
  // child leaked by a crashed prior run (reaped by its TTL) can never collide
  // with this run's fork. A bare timestamp slice can repeat under a pinned clock.
  const nonce = `${String(now().getTime()).slice(-7)}-${randomBytes(3).toString("hex")}`;
  const childName = ephemeralVerifyBranchName(lakebaseBranch, nonce);
  const database = readAppDatabaseName(projectDir);
  return withEphemeralVerifyBranch(
    { instance, parentBranch: lakebaseBranch, childName, database, ...ops },
    (childDsn) =>
      normalizeVerifyRun(runVerify(cmd, projectDir, { ...(env ?? process.env), VERIFY_DATABASE_URL: childDsn })),
  );
}

export const DEPLOY_EVIDENCE_SCHEMA_VERSION = 1;

/** Feature-verify outcome recorded in the deploy gate evidence. */
export interface VerifyResult {
  passed: boolean;
  command?: string;
  summary?: string;
}

/** The deploy-gate evidence the Release Engineer produces:
 *  features/<F>/deploy-evidence.json. The deploy gate approves only when this
 *  exists, conforms, and records reachable=true AND verify.passed=true. */
export interface DeployEvidence {
  schema_version: number;
  feature_id: string;
  /** Set for a per-story deploy (the story's experiment branch). Absent for the
   *  feature-level (merged increment) deploy. */
  story_id?: string;
  target: string;
  url: string;
  reachable: boolean;
  verify: VerifyResult;
  lakebase_branch?: string;
  deployed_at: string;
}

/** True when deploy evidence proves working software: reachable AND verify
 *  passed. The shared teeth predicate for both the feature deploy gate and the
 *  per-story acceptance. */
export function deployEvidencePasses(e: DeployEvidence | undefined): boolean {
  return e !== undefined && e.reachable === true && e.verify?.passed === true;
}

/** Read deploy-evidence.json at a path, or undefined if absent/malformed. */
export function readDeployEvidence(file: string): DeployEvidence | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as DeployEvidence;
  } catch {
    return undefined;
  }
}

/** Whether a STORY's deploy verified (reachable + verify.passed), read from
 *  features/<F>/stories/<S>/deploy-evidence.json. */
export function storyDeployVerified(consortDir: string, featureId: string, storyId: string): boolean {
  const fdir = findFeatureDir(consortDir, featureId);
  if (!fdir) return false;
  return deployEvidencePasses(readDeployEvidence(join(fdir, "stories", storyId, "deploy-evidence.json")));
}

export interface LocalTargetConfig {
  type: "local";
  run: string;
  baseUrl: string;
  healthPath: string;
  readyTimeoutSeconds: number;
  /**
   * Feature-verify command run against the RUNNING app after it is reachable
   * (deploy gate). Its exit code becomes deploy-evidence.json
   * verify.passed, which the deploy gate requires to be true. Optional: a target
   * with no verify produces verify.passed=false, which the (strict) deploy gate
   * refuses, so a shippable target must declare one.
   */
  verify?: string;
  /**
   * Forward-only migrate command run against the DEPLOYED branch BEFORE the app
   * starts (a per-story gate deploy binds it to the story's experiment branch).
   * The honest-GREEN verify migrates a DISPOSABLE child branch (to isolate a
   * reversibility test's up/down fixtures), never the experiment branch itself,
   * so without this the app the PO reviews is served against an UNMIGRATED
   * branch and its write path 500s ("relation does not exist"). This applies
   * `alembic upgrade head` (or the language's equivalent) to the served branch,
   * forward-only + idempotent, so no down-migration can leave it half-migrated.
   * Optional: absent = no pre-serve migrate (older scaffolds; the verify still
   * gates GREEN on the ephemeral child).
   */
  migrate?: string;
}

export type ResolveResult =
  | { kind: "local"; config: LocalTargetConfig }
  | { kind: "unsupported"; type: string }
  | { kind: "missing"; reason: string };

/** Resolve a target from the project's deploy-targets.yaml by name. */
export function resolveDeployTarget(projectDir: string, name: string): ResolveResult {
  const cfg = readTargets(projectDir);
  if (!cfg) return { kind: "missing", reason: "deploy-targets.yaml not found in project root" };
  const raw = cfg.targets[name] as unknown as Record<string, string> | undefined;
  if (!raw) return { kind: "missing", reason: `target '${name}' not found in deploy-targets.yaml` };
  const type = raw.type ?? "";
  if (type !== "local") return { kind: "unsupported", type: type || "(no type)" };
  return {
    kind: "local",
    config: {
      type: "local",
      run: raw.run ?? "",
      // 127.0.0.1, not localhost: probeReachable fetches this URL, and on macOS
      // localhost resolves to IPv6 ::1 first while the app binds IPv4 (uvicorn's
      // default), so a localhost fallback would report a healthy app unreachable.
      // Scaffolded projects carry an explicit base_url; this default only covers a
      // hand-written target that omits it.
      baseUrl: (raw.base_url ?? "http://127.0.0.1:8000").replace(/\/+$/, ""),
      // Default to /health, not "/": "/" is the React SPA catch-all that mounts only
      // when client/dist exists, so it 404s in the build lane and false-negatives
      // readiness on a healthy app; /health answers 200 in every lane. Scaffolded
      // projects carry an explicit health_path; this default only covers an omission.
      healthPath: raw.health_path ?? "/health",
      readyTimeoutSeconds: Number(raw.ready_timeout_seconds ?? "60") || 60,
      verify: raw.verify || undefined,
      migrate: raw.migrate || undefined,
    },
  };
}

/** Any HTTP response (even 404) means the server is up. Connection error = not up yet. */
export async function probeReachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { method: "GET" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Gate-deploy smoke check: the app is REACHABLE only if the health path answers
 * with a NON-5xx status. A bare `probeReachable` treats any response as "up", so
 * an app that boots but 500s on every request (e.g. bound to an unmigrated
 * branch – `relation does not exist`) would be certified "reachable" at the
 * acceptance gate – hollow working-software. A 5xx here means the process is up
 * but broken; return false so the gate records reachable=false + escalates
 * instead of green-lighting a stale server. Connection error = not up yet.
 */
export async function probeServingOk(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { method: "GET" });
    return r.status < 500;
  } catch {
    return false;
  }
}

export interface DeployResult {
  ok: boolean;
  url?: string;
  pid?: number;
  reason?: string;
  /** The feature-verify outcome (when a verify command was configured + run). */
  verify?: VerifyResult;
  /** Path to the deploy-evidence.json written (when featureId + consortDir given). */
  evidencePath?: string;
}

/** Context for code-emitting the Release Engineer's deploy lifecycle. */
export interface ReleaseEngineerLogCtx extends AgentLogIoOpts {
  featureId: string;
  storyId?: string;
  target: string;
}

/**
 * Code-emit the Release Engineer's deploy START into the central agent log.
 *
 * The deterministic deploy (`consort-deploy`) is what actually starts +
 * verifies the app; the RE role model that invokes it may stay silent (a haiku
 * RE wrote zero log events while the deploy ran). So the deploy emits the RE's
 * own lifecycle – the same orchestrator-as-code logging principle – into the ONE
 * central `.tdd/agent-log.jsonl`, so the RE's work is in the stream regardless of
 * which model ran the role. Best-effort: a logging failure never blocks deploy.
 */
export function logReleaseEngineerDeployStart(ctx: ReleaseEngineerLogCtx): void {
  const scope = ctx.storyId ? `story ${ctx.storyId}` : `feature ${ctx.featureId}`;
  try {
    emitAgentLogEvent(
      {
        role: "release-engineer",
        level: "info",
        event: "deploy.start",
        feature_id: ctx.featureId,
        slots: { scope, target: ctx.target, ...(ctx.storyId ? { story: ctx.storyId } : {}) },
      },
      { consortDir: ctx.consortDir, now: ctx.now },
    );
  } catch {
    /* observability is not load-bearing for the deploy */
  }
}

/**
 * Code-emit the Release Engineer's deploy OUTCOME (from the real DeployResult:
 * reachable + verify + url) and a phase end into the central agent log, so the
 * RE's finish is recorded, not just its start. Pairs with
 * logReleaseEngineerDeployStart. Best-effort.
 */
export function logReleaseEngineerDeployOutcome(ctx: ReleaseEngineerLogCtx, result: DeployResult): void {
  const scope = ctx.storyId ? `story ${ctx.storyId}` : `feature ${ctx.featureId}`;
  const storyData = ctx.storyId ? { story: ctx.storyId } : {};
  const io = { consortDir: ctx.consortDir, now: ctx.now };
  try {
    if (result.ok) {
      emitAgentLogEvent(
        {
          role: "release-engineer",
          level: "info",
          event: "deploy.verified",
          feature_id: ctx.featureId,
          slots: {
            scope,
            url: result.url,
            verify_status: result.verify?.passed ? "passed" : "not run/failed",
            target: ctx.target,
            reachable: true,
            verify_passed: result.verify?.passed ?? false,
            ...storyData,
          },
        },
        io,
      );
    } else {
      emitAgentLogEvent(
        {
          role: "release-engineer",
          level: "error",
          event: "deploy.failed",
          feature_id: ctx.featureId,
          slots: { scope, reason: result.reason ?? "unknown", target: ctx.target, verify_passed: result.verify?.passed ?? false, ...storyData },
        },
        io,
      );
    }
    emitAgentLogEvent(
      {
        role: "release-engineer",
        level: "info",
        event: "phase.end",
        feature_id: ctx.featureId,
        phase: "deploy",
        slots: { outcome: result.ok ? "verified" : "failed", ok: result.ok, ...storyData },
      },
      io,
    );
  } catch {
    /* best-effort */
  }
}

function pidFile(projectDir: string, target: string): string {
  return join(resolveConsortDir(projectDir), "deploy", `${target}.pid`);
}

// ── Verify-server lifecycle registry (issue: leaked app servers) ───────────────
// Each per-cycle GREEN verify starts an app server on a (possibly bumped) free port.
// The pidfile only remembers the LAST server, so if a cycle's teardown is skipped (a
// mid-verify kill, a crash), the next cycle's free-port bump overwrites the pidfile and
// the prior server is ORPHANED — never reaped — and they accumulate across cycles (the
// 10+-uvicorn-on-random-ports leak). The registry records EVERY server so orphans can be
// reaped, and distinguishes two lifecycle states so warm-server reuse (a later opt) is
// explicit, not a leak:
//   - "ephemeral": the default — closed in the cycle's finally, and REAPED at the next
//     cycle's start if its finally was skipped.
//   - "retained":  KEEP-OPEN for the next cycle's reuse (set only by the reuse-guard) —
//     EXCLUDED from the reaper; closed only by a FINAL-CLOSE sweep (story-close /
//     feature-deploy / drive-stop) or when its fingerprint goes stale.
type ServeState = "ephemeral" | "retained";
interface ServeEntry {
  port: number;
  pid: number;
  state: ServeState;
  startedAt: string;
}
function serveRegistryFile(projectDir: string): string {
  return join(resolveConsortDir(projectDir), "deploy", "serve-registry.json");
}
export function readServeRegistry(projectDir: string): ServeEntry[] {
  try {
    const v = JSON.parse(readFileSync(serveRegistryFile(projectDir), "utf8")) as unknown;
    return Array.isArray(v) ? (v as ServeEntry[]) : [];
  } catch {
    return [];
  }
}
export function writeServeRegistry(projectDir: string, entries: ServeEntry[]): void {
  const f = serveRegistryFile(projectDir);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(entries, null, 2) + "\n");
}
function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function killGroup(pid: number): void {
  try {
    process.kill(-pid); // process group
  } catch {
    try {
      process.kill(pid);
    } catch {
      /* already gone */
    }
  }
}
/** Record a freshly-started verify server (default EPHEMERAL). The PORT is the
 *  load-bearing field: reaping matches keep-open servers by port, not pid (the
 *  recorded pid is the spawn wrapper, whose detached uvicorn child has a
 *  different pid — see scanProjectServers). */
export function recordServe(projectDir: string, port: number, pid: number, state: ServeState = "ephemeral"): void {
  const reg = readServeRegistry(projectDir).filter((e) => e.pid !== pid && pidAlive(e.pid));
  reg.push({ port, pid, state, startedAt: new Date().toISOString() });
  writeServeRegistry(projectDir, reg);
}
/** Live project-owned app servers found by SCANNING the process table — the robust
 *  signal the registry alone can't give. Two facts defeat a registry-only reaper:
 *  (1) the dominant leak is the Playwright `webServer` uvicorn (a random, self-
 *  allocated port) orphaned when a client-E2E pass is killed mid-run — it is
 *  started by run-tests.sh, NEVER by recordServe, so it is never in the registry;
 *  (2) recordServe captures the spawn-wrapper pid, whose detached uvicorn child
 *  outlives it on a different pid, so even the recorded server can't be killed by
 *  its registered pid. Scanning `uvicorn app.main:app` under THIS project's dir
 *  catches every orphan regardless of who spawned it, and parses the real listen
 *  port from each command line so keep-open servers are excluded by port. pgrep
 *  exits non-zero when nothing matches → []. */
function scanProjectServers(projectDir: string): Array<{ pid: number; port: number }> {
  let pids: number[];
  try {
    const out = execFileSync("pgrep", ["-f", `${projectDir}.*uvicorn app.main:app`], { encoding: "utf8" });
    pids = out
      .split("\n")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return []; // no match (or no pgrep) → nothing to reap
  }
  const servers: Array<{ pid: number; port: number }> = [];
  for (const pid of pids) {
    let port = 0;
    try {
      const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
      const m = cmd.match(/--port\s+(\d+)/);
      if (m) port = Number(m[1]);
    } catch {
      /* process vanished between pgrep and ps */
    }
    servers.push({ pid, port });
  }
  return servers;
}
/** Reap orphaned verify servers a prior cycle leaked (its teardown was skipped by a
 *  mid-verify kill/crash). SCAN-based: kills every live project-owned app server
 *  EXCEPT keep-open (RETAINED) ones, matched by port. Catches the Playwright
 *  webServer orphans a registry-only reaper structurally can't see. */
export function reapOrphanServers(
  projectDir: string,
  deps?: {
    alive?: (pid: number) => boolean;
    kill?: (pid: number) => void;
    scan?: (projectDir: string) => Array<{ pid: number; port: number }>;
  },
): { reaped: number } {
  const alive = deps?.alive ?? pidAlive;
  const kill = deps?.kill ?? killGroup;
  const scan = deps?.scan ?? scanProjectServers;
  const reg = readServeRegistry(projectDir);
  const retained = reg.filter((e) => e.state === "retained");
  const retainedPorts = new Set(retained.map((e) => e.port));
  let reaped = 0;
  for (const s of scan(projectDir)) {
    if (s.port !== 0 && retainedPorts.has(s.port)) continue; // keep-open: not an orphan
    kill(s.pid);
    reaped++;
  }
  // Prune the registry to the still-alive keep-open servers; every ephemeral entry
  // is dropped (its server was scan-reaped or already dead).
  writeServeRegistry(
    projectDir,
    retained.filter((e) => alive(e.pid)),
  );
  return { reaped };
}
/** FINAL-CLOSE: stop EVERY project-owned app server (retained included) + clear the
 *  registry. Call at a story-close / feature-deploy / drive-stop boundary, where no
 *  further cycle will reuse a kept-open server. */
export function finalCloseServers(
  projectDir: string,
  deps?: {
    kill?: (pid: number) => void;
    scan?: (projectDir: string) => Array<{ pid: number; port: number }>;
  },
): { closed: number } {
  const kill = deps?.kill ?? killGroup;
  const scan = deps?.scan ?? scanProjectServers;
  let closed = 0;
  for (const s of scan(projectDir)) {
    kill(s.pid);
    closed++;
  }
  writeServeRegistry(projectDir, []);
  return { closed };
}

/** Resolve the feature dir under consortDir/features by id prefix (mirrors gates.ts). */

/** Run the feature-verify command against the running app; exit 0 = passed.
 *  Captures the combined output so a failure is diagnosable: on non-zero exit
 *  the last lines are echoed to stderr (they land in the drive log). Without
 *  this a failed verify recorded only a generic summary and the actual test
 *  output was discarded, so every failure needed a manual reproduction. */
/** A verify run's outcome + its combined stdout/stderr. The output feeds the
 *  deploy-verify self-heal classifier (parse the failing node-ids). */
export interface VerifyRun {
  passed: boolean;
  output: string;
}

/** The verify runner may be injected as a plain boolean (the common test shape)
 *  or a {passed, output}. Normalize to VerifyRun so callers read one shape. */
function normalizeVerifyRun(raw: boolean | { passed: boolean; output?: string }): VerifyRun {
  return typeof raw === "boolean"
    ? { passed: raw, output: "" }
    : { passed: raw.passed, output: raw.output ?? "" };
}

/** True when the project has a React client workspace (client/package.json), whose
 *  Vitest suite is part of the authoritative full run (Finding 26). */
function hasClientWorkspace(projectDir: string): boolean {
  return existsSync(join(projectDir, "client", "package.json"));
}

/** Wall-clock bound (ms) for ONE verify pass (pytest / client build / migration). A wedged verify
 *  subprocess – an app server that never returns, a client build stuck on a watcher/socket – must
 *  FAIL the pass (non-zero), NOT hang the caller forever (the 4.5h driver-sweep stall, 2026-08-08).
 *  execSync's `timeout` sends SIGTERM on expiry; the throw is caught below => passed:false. Read at
 *  CALL time (not module load) so it is overridable via LAKEBASE_VERIFY_TIMEOUT_MS + testable; default
 *  15min is generous for a full pytest + client-build pass. */
function verifyTimeoutMs(): number {
  return Math.max(1, Number(process.env.LAKEBASE_VERIFY_TIMEOUT_MS) || 900_000);
}

/** True when a migrate FAILED because the branch DB is stamped at a revision that exists in NO migration
 *  file — an ORPHAN alembic stamp (alembic: "Can't locate revision identified by '<rev>'"). The typical
 *  cause: a story reopened after its migration was applied to the shared branch DB, so the file is gone
 *  but the stamp remains (consort-reopen-story's dbResyncNeeded). alembic cannot upgrade from an off-tree
 *  revision, so a forward `upgrade head` is unrecoverable without first resetting the branch schema. */
export function isOffTreeStampFailure(output: string | undefined): boolean {
  return !!output && /can'?t locate revision|no such revision|revision .* is not present/i.test(output);
}

/** The command that RESETS a branch's app schema to a clean base AND REBUILDS it to the code head — the
 *  recovery for an orphan stamp (isOffTreeStampFailure). Drop + recreate `public` (taking the off-tree
 *  alembic_version stamp + any orphan DDL with it), THEN `alembic upgrade head` so the branch is left AT
 *  HEAD, not empty. Python/alembic stacks only (the orphan-stamp failure is alembic-specific); undefined
 *  otherwise, so a non-python deploy never runs it. Branch DBs here are disposable COW test substrate
 *  (feature/experiment children off staging), so a schema reset is safe — it mirrors the harness's own
 *  staging rebuild.
 *
 *  REBUILDING to head (not just dropping) is load-bearing: the reset targets the PARENT branch
 *  (LAKEBASE_BRANCH_ID), but each verify PASS runs against its own ephemeral COW CHILD forked off that
 *  parent. A drop-only reset leaves the parent EMPTY; the pass that hit the orphan rebuilds its own child,
 *  but a SIBLING pass (e.g. the client/e2e pass, forked separately) then forks off the empty parent and its
 *  seed writes fail (POST → 500: relation absent / wrong schema). Leaving the parent AT HEAD means every
 *  child — this pass's retry AND every sibling pass's fork — inherits a correct schema regardless of timing.
 *
 *  Connects through the APP'S OWN engine (`app.database.make_engine`, poolclass=NullPool) — the SAME door
 *  alembic's env.py uses — so it works in BOTH connection modes with no reimplementation: an explicit
 *  DATABASE_URL (CI / ephemeral-verify DSN) is used verbatim, and the default scaffold's runtime
 *  token-minting (no DATABASE_URL in .env) mints a fresh Lakebase token per connect via do_connect. A raw
 *  `os.environ['DATABASE_URL']` would KeyError in the (preferred) runtime-mint setup. `alembic upgrade head`
 *  runs via alembic's command API against the project's alembic.ini (same env.py → same engine). Isolated
 *  python (-I) drops cwd from sys.path, so prepend the project root for the `app` import (as env.py does). */
export function buildBranchSchemaResetCommand(projectDir: string): string | undefined {
  const isPython = existsSync(join(projectDir, "pyproject.toml")) || existsSync(join(projectDir, "requirements.txt"));
  if (!isPython) return undefined;
  const py =
    "import os, sys; sys.path.insert(0, os.getcwd()); " +
    "from app.database import make_engine; from sqlalchemy import pool; " +
    "e=make_engine(poolclass=pool.NullPool); c=e.connect(); " +
    "c.exec_driver_sql('DROP SCHEMA public CASCADE'); c.exec_driver_sql('CREATE SCHEMA public'); c.commit(); c.close(); " +
    "from alembic.config import Config; from alembic import command; command.upgrade(Config('alembic.ini'), 'head')";
  return `uv run --extra dev python -I -c ${JSON.stringify(py)}`;
}

export function defaultRunVerify(cmd: string, cwd: string, env?: NodeJS.ProcessEnv): VerifyRun {
  const timeout = verifyTimeoutMs();
  try {
    const out = execSync(cmd, { cwd, stdio: "pipe", env: env ?? process.env, timeout, killSignal: "SIGTERM" });
    return { passed: true, output: out?.toString() ?? "" };
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer; killed?: boolean; signal?: string; code?: string };
    // A timeout kill (killed/signal SIGTERM, or ETIMEDOUT) is a FAILED verify with a clear reason – not a
    // silent hang. Surface it distinctly so a wedged pass is obvious in the log.
    const timedOut = e.killed === true || e.signal === "SIGTERM" || e.code === "ETIMEDOUT";
    // ORDER MATTERS: the downstream consumer keeps only the TAIL of this output (failureOutput =
    // slice(-4000)). Test runners (vitest/pytest/mvn/dotnet) write the FAILING-test details + result
    // summary to STDOUT, while incidental per-render warnings flood STDERR (e.g. a client suite emits
    // ~2 React-Router future-flag warnings per test → hundreds of stderr lines). With stdout FIRST the
    // tail was pure stderr noise and the FAIL summary was dropped, leaving the Navigator unable to name
    // the failing assertion → it loops "can't reproduce" → HIL on an undiagnosable verify. Put the
    // diagnostic STDOUT LAST so the retained tail carries the FAIL summary, not the warning flood.
    const output = `${e.stderr?.toString() ?? ""}${e.stdout?.toString() ?? ""}`.trimEnd()
      + (timedOut ? `\n[deploy] VERIFY TIMED OUT after ${timeout}ms (SIGTERM) – failing this pass rather than hanging.` : "");
    const tail = output.split("\n").slice(-30).join("\n");
    process.stderr.write(`\n[deploy] feature-verify ${timedOut ? "TIMED OUT" : "failed"}; last output:\n${tail}\n`);
    return { passed: false, output };
  }
}

/** Heal an ORPHAN (off-tree) alembic stamp on the branch the project's `.env` points at (the claimed
 *  FEATURE branch at a drive's Step-0 checkout) ONCE, up front — the SOURCE-level counterpart to the
 *  per-pass verify resync (#15). The orphan is BORN on the feature-branch DB: a reopened migration-bearing
 *  story discards its migration file while the feature-branch Lakebase DB stays stamped at it
 *  (consort-reopen-story's dbResyncNeeded). Left unhealed there it propagates to EVERY downstream path —
 *  each experiment cut inherits it, the per-cycle verify hits it (the #15 resync only heals THAT pass's
 *  child), and the post-merge `alembic current` gate fails — so the halt keeps resurfacing. Healing it ONCE
 *  at the source (drop + recreate + `alembic upgrade head` the feature branch) means no downstream path ever
 *  sees it. Probes `alembic current` first (cheap, read-only) and resets ONLY when it fails with the
 *  off-tree signature — a healthy branch is never touched. Python/alembic stacks only
 *  (buildBranchSchemaResetCommand undefined otherwise → no-op). Branch DBs are disposable COW substrate, so
 *  the reset is safe. Returns what it observed/did (for logging + tests); `runVerify` is injected so the
 *  probe+reset are testable without a live DB. */
export function resyncOffTreeStampIfPresent(
  projectDir: string,
  runVerify: (cmd: string, cwd: string, env?: NodeJS.ProcessEnv) => VerifyRun,
  env?: NodeJS.ProcessEnv,
): { probedOffTree: boolean; reset: boolean } {
  const resetCmd = buildBranchSchemaResetCommand(projectDir);
  if (!resetCmd) return { probedOffTree: false, reset: false }; // non-python → nothing to heal
  const probe = runVerify("uv run alembic current", projectDir, env);
  if (probe.passed || !isOffTreeStampFailure(probe.output)) return { probedOffTree: false, reset: false };
  const res = runVerify(resetCmd, projectDir, env);
  return { probedOffTree: true, reset: res.passed };
}

/** Write the deploy-evidence.json. Feature scope: features/<F>/. Story scope
 *  (evidence.story_id set): features/<F>/stories/<S>/. Returns the path, or
 *  undefined when the feature dir cannot be resolved (a bare, feature-less
 *  deploy). */
function writeDeployEvidence(
  consortDir: string,
  evidence: DeployEvidence,
): string | undefined {
  const fdir = findFeatureDir(consortDir, evidence.feature_id);
  if (!fdir) return undefined;
  const dir = evidence.story_id ? join(fdir, "stories", evidence.story_id) : fdir;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "deploy-evidence.json");
  writeFileSync(file, JSON.stringify(evidence, null, 2) + "\n", "utf8");
  return file;
}

function defaultStart(cmd: string, cwd: string, env?: NodeJS.ProcessEnv): number {
  // Detached process group so stopLocal can kill the whole tree (uvicorn +
  // reloader children). stdio ignored so the smoke is not blocked on output.
  const child = spawn("sh", ["-c", cmd], { cwd, detached: true, stdio: "ignore", env: env ?? process.env });
  child.unref();
  return child.pid ?? -1;
}

/**
 * The base_url the deploy should actually serve on: the configured port when free, else
 * the first free port above it (probing up to 20). A busy port must NOT halt the deploy —
 * this mirrors run-dev.sh and CI (pr.yml's E2E_BACKEND_PORT allocation): MOVE off a busy
 * port, never kill it (multi-tenant safe). Call this AFTER stopping our OWN prior instance,
 * so we only bump for a truly FOREIGN listener, not a port we just freed.
 *
 * Returns the (possibly bumped) base_url + its port so ONE port flows to every consumer:
 * the served app (PORT + E2E_BACKEND_PORT env, whichever the run command honors), the health
 * poll (base_url), and the verify — the E2E AND the UX-adherence Playwright both read BASE_URL.
 * `probe(origin)` reports whether something already answers there (probeReachable); a free
 * port refuses the connection, so we take it.
 */
export async function resolveServeBaseUrl(
  baseUrl: string,
  probe: (url: string) => Promise<boolean>,
  startPortOverride?: number,
): Promise<{ baseUrl: string; port: number }> {
  const u = new URL(baseUrl);
  const startPort = startPortOverride ?? (Number(u.port) || (u.protocol === "https:" ? 443 : 80));
  for (let p = startPort, tries = 0; tries < 20; p++, tries++) {
    u.port = String(p);
    if (!(await probe(`${u.origin}/`))) return { baseUrl: u.origin, port: p };
  }
  // Every probed port answered — fall back to the start port (the caller then behaves
  // exactly as before: it will contend, but we never silently pick an unusable port).
  u.port = String(startPort);
  return { baseUrl: u.origin, port: startPort };
}

/** The TCP port of a base URL, defaulting by scheme when the URL omits one. */
export function portOfUrl(b: string): number {
  const u = new URL(b);
  return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
}

/** FNV-1a 32-bit string hash — stable and dependency-free, used only to derive a
 *  deterministic per-project serve port (NOT security-sensitive). */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The identity a project's app echoes on /health (and the key the per-project port is
 *  derived from): the Lakebase instance when resolvable, else the project dir name. Stable
 *  across runs, distinct across projects — the two things the collision fix needs. */
export function projectServeId(projectDir: string): string {
  return readProjectInstance(projectDir) || basename(projectDir);
}

/** The port THIS project prefers to serve on. An explicit (non-8000) base_url port is honored
 *  verbatim — explicit config stays the one door. The shared default :8000 is mapped to a
 *  STABLE per-project port in 8000–8499 (FNV-1a of the project identity), so two projects
 *  running at once never contend for :8000 — the TOCTOU race that let one project's e2e proxy
 *  silently hit the other's backend. resolveServeBaseUrl still probes upward from here, so a
 *  residual collision relocates exactly as before. Deterministic: the same project always
 *  resolves the same port across runs/reconnects. */
export function preferredServePort(projectDir: string, configuredPort: number): number {
  if (configuredPort !== 8000) return configuredPort;
  return 8000 + (fnv1a(projectServeId(projectDir)) % 500);
}

/** Fetch /health and return the app's echoed `serve_id`, or undefined when absent/unparseable.
 *  Lets the deploy + the client e2e confirm the backend answering a port is OURS, not a foreign
 *  process squatting the same port. Best-effort: any error ⇒ undefined (cannot verify). */
export async function probeServeId(url: string): Promise<string | undefined> {
  try {
    const r = await fetch(url, { method: "GET" });
    const body = (await r.json()) as { serve_id?: unknown };
    return typeof body.serve_id === "string" ? body.serve_id : undefined;
  } catch {
    return undefined;
  }
}

export interface DeployArgs {
  projectDir: string;
  targetName: string;
  /**
   * When set, the run command is started with LAKEBASE_BRANCH_ID bound to this
   * branch, so a per-story deploy runs the app against the story's
   * EXPERIMENT branch DB, the working software the PO reviews before accept.
   * Unset = the ambient env (the feature branch), the per-sprint deploy.
   */
  lakebaseBranch?: string;
  /**
   * Feature this deploy belongs to. When set together with consortDir, the deploy
   * writes features/<F>/deploy-evidence.json (the deploy gate's artifact).
   */
  featureId?: string;
  /**
   * Story this deploy belongs to. When set (with featureId), the
   * evidence is written at story scope: features/<F>/stories/<S>/, and gates
   * the per-story acceptance. Pair with lakebaseBranch = the story's experiment
   * branch so the PO reviews the story on its own DB.
   */
  storyId?: string;
  /** Artifact root for the evidence write (default: <projectDir>/.sftdd, honors a legacy .tdd). */
  consortDir?: string;
  /** Inject for tests: start the run command, return a pid. */
  startProcess?: (cmd: string, cwd: string, env?: NodeJS.ProcessEnv) => number;
  /** Inject for tests: reachability probe (any response = up; used for the foreign-port guard). */
  reachable?: (url: string) => Promise<boolean>;
  /** Inject for tests: strict serving probe (non-5xx = ok; the gate-deploy readiness teeth). */
  servingOk?: (url: string) => Promise<boolean>;
  /** Inject for tests: read the backend's /health serve_id (foreign-port identity guard). */
  serveId?: (url: string) => Promise<string | undefined>;
  /** Inject for tests: run the feature-verify command; true = passed (exit 0). */
  runVerify?: (cmd: string, cwd: string, env?: NodeJS.ProcessEnv) => boolean | { passed: boolean; output?: string };
  /** Stop the running local app (default stopLocal). Injectable for hermetic tests. */
  stop?: (projectDir: string, targetName: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /**
   * Refuse to deploy when the target port is ALREADY serving before we start
   * (a foreign or stale process). A gate deploy must run + verify OUR app; if
   * something else holds the port, `make run` cannot bind and the reachability
   * probe would falsely pass against the foreign app, recording bogus evidence.
   *
   * With this set we FIRST self-heal: the per-story await-acceptance deploy
   * intentionally leaves OUR app running on the port for PO review, so a
   * re-issued gate deploy (or a resumed run) legitimately finds our own prior
   * instance there. We stop our recorded instance (pidfile) and re-probe; only
   * if the port is STILL held – a process we do NOT own (truly foreign) – does
   * the deploy fail honestly (reachable=false, verify failed) + escalate, instead
   * of false-positiving. Off by default so the per-cycle reuse path
   * (ensureDeployedAndVerify) is unaffected.
   */
  rejectForeignPort?: boolean;
  /** Inject for tests: the feature's own test files for the scoped verify (default featureTestFiles).
   *  undefined => the full suite. A feature deploy reproducing a failed CI run never consults it. */
  featureTestScope?: (projectDir: string) => string[] | undefined;
}

/**
 * Best-effort emit of a deterministic deploy-step event (deploy.reachable /
 * deploy.unreachable / verify.passed / verify.failed) from the SUBSTRATE. The
 * deploy substrate computes reachability + the verify outcome itself, so it
 * emits them itself rather than depending on the Release Engineer's prose to
 * remember (the cycle.* fragility class). Observability never blocks a deploy.
 */
function logDeployEvent(consortDir: string, event: AgentLogEventName, slots: Record<string, unknown>): void {
  try {
    emitAgentLogEvent({ role: "release-engineer", level: "info", event, slots }, { consortDir });
  } catch {
    // swallow: logging is observability, never a reason to fail a deploy
  }
}

/**
 * Deploy a feature to its target. For `local`: start the run command, record
 * the pid, and poll base_url+health_path until reachable or timeout. Refuses
 * (does not start anything) for missing targets or unsupported types.
 */
export async function deployToTarget(args: DeployArgs): Promise<DeployResult> {
  const resolved = resolveDeployTarget(args.projectDir, args.targetName);
  if (resolved.kind === "missing") return { ok: false, reason: resolved.reason };
  if (resolved.kind === "unsupported") {
    return { ok: false, reason: `unsupported target type: ${resolved.type} (only 'local' is implemented)` };
  }
  const cfg = resolved.config;
  if (!cfg.run) return { ok: false, reason: `target '${args.targetName}' has no run command` };

  const start = args.startProcess ?? defaultStart;
  const reachable = args.reachable ?? probeReachable;
  // The base_url/port we will serve on: the configured one, unless a FOREIGN listener holds it
  // (relocated to a free port by the guard below, so a busy :8000 moves the deploy instead of
  // blocking it). Mutable because the guard may relocate it.
  // Start from this project's PREFERRED port, not the raw configured one: a shared :8000
  // default is mapped to a stable per-project port so two concurrent projects never contend
  // for the same socket (see preferredServePort). The foreign-port guard below still probes
  // upward from here for any residual collision.
  const preferredPort = preferredServePort(args.projectDir, portOfUrl(cfg.baseUrl));
  const preferredBase = ((): string => {
    const u = new URL(cfg.baseUrl);
    u.port = String(preferredPort);
    return u.origin;
  })();
  const serveId = projectServeId(args.projectDir);
  const serveIdProbe = args.serveId ?? probeServeId;
  let serveBaseUrl = preferredBase;
  let servePort = preferredPort;
  let url = serveBaseUrl + cfg.healthPath;

  // Foreign-port guard (gate deploys): if something is ALREADY serving the port
  // before we deploy, our app cannot bind there and verifying against the
  // squatter would record bogus evidence. But FIRST self-heal: the per-story
  // await-acceptance deploy intentionally LEAVES our app running on the port for
  // PO review (deployToTarget records its pid + does not stop it), so a re-issued
  // gate deploy – or a resumed run – legitimately finds OUR OWN prior instance
  // there. Stop our recorded instance (pidfile process group) and wait for the
  // socket to release; only refuse when the port is STILL held by a process we do
  // NOT own (truly foreign). This brings the gate deploy to parity with
  // ensureDeployedAndVerify, which already stops-first before re-binding.
  const stop = args.stop ?? ((pd, tn) => void stopLocal(pd, tn));
  if (args.rejectForeignPort && (await reachable(url))) {
    stop(args.projectDir, args.targetName);
    const released = await pollUntil<boolean>({
      probe: async () => ((await reachable(url)) ? { done: false } : { done: true, value: true }),
      timeoutMs: 5000,
      intervalMs: 250,
      sleep: args.sleep,
      now: args.now,
    });
    if (released.outcome === "done") {
      // Our own stale instance is gone and the port is free – fall through to a
      // clean deploy of this turn's code.
    } else {
      // Still held by a FOREIGN process after stopping our own. Do NOT halt the deploy:
      // relocate to a free port (run-dev.sh / CI's move-off-a-busy-port, never kill). Only
      // refuse when NO free port exists in the probe window — genuinely nowhere to serve.
      const bumped = await resolveServeBaseUrl(cfg.baseUrl, reachable, preferredPort);
      if (bumped.baseUrl === serveBaseUrl) {
        const reason = `target port ${url} is held by a foreign process and no free port was found nearby; stop it (consort-deploy --target ${args.targetName} --stop) or free a port.`;
        const verify: VerifyResult = { passed: false, summary: reason };
        let evidencePath: string | undefined;
        if (args.featureId) {
          const consortDir = args.consortDir ?? resolveConsortDir(args.projectDir);
          const at = (args.now ?? (() => new Date()))().toISOString();
          evidencePath = writeDeployEvidence(consortDir, {
            schema_version: DEPLOY_EVIDENCE_SCHEMA_VERSION,
            feature_id: args.featureId,
            ...(args.storyId ? { story_id: args.storyId } : {}),
            target: args.targetName,
            url,
            reachable: false,
            verify,
            ...(args.lakebaseBranch ? { lakebase_branch: args.lakebaseBranch } : {}),
            deployed_at: at,
          });
          writeEscalation(consortDir, {
            source: "deploy-verify",
            reason: `deploy of ${args.featureId}${args.storyId ? `/${args.storyId}` : ""} blocked: ${reason}`,
            feature_id: args.featureId,
            ...(args.storyId ? { story_id: args.storyId } : {}),
          });
        }
        return { ok: false, reason, verify, evidencePath };
      }
      // Relocated onto a free port; the health poll + verify (BASE_URL) below all follow it.
      serveBaseUrl = bumped.baseUrl;
      servePort = bumped.port;
      url = serveBaseUrl + cfg.healthPath;
    }
  }

  // The branch the run + the pre-serve migrate bind to. For the migrate to resolve a Lakebase DSN,
  // `flyway-migrate.sh` needs BOTH LAKEBASE_PROJECT_ID and LAKEBASE_BRANCH_ID (its `lk` resolver mints
  // a fresh, correctly-scoped credential from the pair). The drive's process.env carries neither
  // reliably across features, so binding only LAKEBASE_BRANCH_ID left PROJECT_ID unset → the resolver
  // no-op'd → DATABASE_URL stayed unset → alembic/SQLAlchemy fell back to its localhost:5432 default
  // and the migrate died "connection refused" on a branch that was in fact healthy. Resolve the
  // instance from the project here and bind it too, so the pre-serve migrate always mints its DSN.
  const migrateInstance = args.lakebaseBranch ? readProjectInstance(args.projectDir) : undefined;
  // FEATURE-scoped verify: a story deploy AND the feature deploy run only this feature's own test files
  // (SFTDD_SCOPE_FILES). The PR's CI is the ONE full cross-feature regression gate. While a CI failure is
  // being reproduced (ci-failure.json), the feature deploy runs the FULL suite so the self-heal routes
  // below can classify it. LAKEBASE_CONSORT_STORY_DEPLOY_SCOPE=full runs the full suite everywhere.
  const scopeOptOut = consortEnv("STORY_DEPLOY_SCOPE") === "full";
  const ciReproduce =
    !args.storyId && !!args.consortDir && !!args.featureId && ciFailureForcesFullSuite(args.consortDir, args.featureId);
  const verifyScope =
    !scopeOptOut && !ciReproduce ? (args.featureTestScope ?? featureTestFiles)(args.projectDir) : undefined;
  const verifyLabel = args.storyId ? `story ${args.storyId}` : `feature ${args.featureId ?? ""}`.trim();
  process.stderr.write(
    verifyScope
      ? `consort: ${verifyLabel} deploy verify scoped to ${verifyScope.length} ${args.featureId ?? "feature"} test file(s); the PR's CI runs the full suite\n`
      : `consort: ${verifyLabel} deploy verify runs the FULL suite (${
          scopeOptOut
            ? "LAKEBASE_CONSORT_STORY_DEPLOY_SCOPE=full"
            : ciReproduce
            ? "reproducing a failed CI run"
            : "no feature test scope resolved"
        })\n`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Serve + verify on ONE port (bumped off a foreign :8000 above). The run command binds
    // PORT / E2E_BACKEND_PORT (whichever it honors); the verify's Playwright — the E2E AND
    // the UX-adherence check — reads BASE_URL. This keeps the health poll, the served app,
    // and the verify all agreeing on the same (possibly relocated) port.
    BASE_URL: serveBaseUrl,
    PORT: String(servePort),
    E2E_BACKEND_PORT: String(servePort),
    // Echoed on /health so the readiness poll (and the client e2e) can confirm the backend
    // answering this port is OURS, not a foreign process that grabbed the same port.
    CONSORT_SERVE_ID: serveId,
    // Per-story deploy: bind the run command to the experiment branch's Lakebase DB so the PO
    // reviews the story on its own branch. Unset = the ambient env (the per-sprint deploy).
    ...(args.lakebaseBranch ? { LAKEBASE_BRANCH_ID: args.lakebaseBranch } : {}),
    ...(migrateInstance ? { LAKEBASE_PROJECT_ID: migrateInstance } : {}),
    ...(verifyScope ? { SFTDD_SCOPE_FILES: verifyScope.join(" ") } : {}),
  };

  // Migrate the DEPLOYED branch to head BEFORE serving it. Honest-GREEN verify
  // migrates only a DISPOSABLE child branch (to isolate reversibility up/down
  // fixtures), so the experiment branch this app is bound to is otherwise never
  // upgraded – the PO-review server then queries an unmigrated schema and the
  // write path 500s ("relation does not exist") even though every test passed.
  // Forward-only + idempotent (upgrade head), so no down-migration can leave the
  // branch half-migrated (the thrash the child-branch indirection guards against
  // does not arise here). A failing migrate fails the deploy honestly, no false
  // "reachable". Only for a gate deploy bound to a branch with a migrate command.
  if (args.rejectForeignPort && args.lakebaseBranch && cfg.migrate) {
    const runVerify = args.runVerify ?? defaultRunVerify;
    let mig = normalizeVerifyRun(runVerify(cfg.migrate, args.projectDir, env));
    // AUTO-RESYNC an ORPHAN alembic stamp (consort-reopen-story's dbResyncNeeded, now self-healed): the
    // branch DB is stamped at an off-tree revision (a reopened story's migration was applied then its file
    // reverted), so `alembic upgrade head` cannot proceed. Reset the branch's app schema to base + re-run
    // the forward migrate ONCE — the branch is a disposable COW test substrate, so the drop is safe, and a
    // repeat failure still refuses to serve (below). This also heals the client Vitest globalSetup, which
    // migrates the SAME branch DB. One-shot (a reset still-failing migrate is a real defect, not a stamp).
    if (!mig.passed && isOffTreeStampFailure(mig.output)) {
      const reset = buildBranchSchemaResetCommand(args.projectDir);
      if (reset) {
        process.stderr.write(
          `[deploy] ORPHAN alembic stamp on branch ${args.lakebaseBranch} (off-tree revision); resetting the ` +
            `branch schema to base + re-running the forward migrate (consort-reopen-story leaves this when a ` +
            `migration-bearing story is reverted).\n`,
        );
        runVerify(reset, args.projectDir, env);
        mig = normalizeVerifyRun(runVerify(cfg.migrate, args.projectDir, env));
      }
    }
    if (!mig.passed) {
      const reason = `pre-serve migrate FAILED against branch ${args.lakebaseBranch} (\`${cfg.migrate}\`); refusing to serve an unmigrated app. ${mig.output.split("\n").slice(-8).join(" ").slice(-600)}`;
      const verify: VerifyResult = { passed: false, summary: reason };
      let evidencePath: string | undefined;
      if (args.featureId) {
        const consortDir = args.consortDir ?? resolveConsortDir(args.projectDir);
        const at = (args.now ?? (() => new Date()))().toISOString();
        evidencePath = writeDeployEvidence(consortDir, {
          schema_version: DEPLOY_EVIDENCE_SCHEMA_VERSION,
          feature_id: args.featureId,
          ...(args.storyId ? { story_id: args.storyId } : {}),
          target: args.targetName,
          url,
          reachable: false,
          verify,
          ...(args.lakebaseBranch ? { lakebase_branch: args.lakebaseBranch } : {}),
          deployed_at: at,
        });
        writeEscalation(consortDir, {
          source: "deploy-verify",
          reason: `deploy of ${args.featureId}${args.storyId ? `/${args.storyId}` : ""} blocked: ${reason}`,
          feature_id: args.featureId,
          ...(args.storyId ? { story_id: args.storyId } : {}),
        });
      }
      return { ok: false, reason, verify, evidencePath };
    }
  }

  const pid = start(cfg.run, args.projectDir, env);
  const pf = pidFile(args.projectDir, args.targetName);
  mkdirSync(dirname(pf), { recursive: true });
  writeFileSync(pf, String(pid));

  // Gate-deploy readiness is STRICT: the app is reachable only if it answers
  // NON-5xx. The lenient `reachable` (any response = up) is right for the
  // foreign-port guard (it must detect even a broken squatter), but at the
  // acceptance gate a booted-but-500ing app (e.g. bound to a branch a stale
  // migrate left unmigrated) must NOT certify as working software. A non-gate
  // deploy keeps the lenient probe.
  // Seam: an explicit servingOk wins; else fall back to the injected reachable
  // (so a test driving readiness via `reachable` keeps its behavior); else the
  // real strict probe in production.
  const servingOk = args.servingOk ?? args.reachable ?? probeServingOk;
  const readyProbe = args.rejectForeignPort ? servingOk : reachable;
  const poll = await pollUntil<boolean>({
    probe: async () => ((await readyProbe(url)) ? { done: true, value: true } : { done: false }),
    timeoutMs: cfg.readyTimeoutSeconds * 1000,
    intervalMs: 1000,
    sleep: args.sleep,
    now: args.now,
  });
  const reachableNow = poll.outcome === "done";

  // Fail-loud foreign-backend guard: if the app on this port answers /health with a serve_id
  // that is NOT ours, a DIFFERENT project squats the port (two projects both defaulting to
  // :8000). Verifying against it would record another project's behaviour as our evidence —
  // the exact silent bleed that gave one project's e2e the other's responses. Refuse, do not
  // certify. A MISSING serve_id (older scaffold) is "cannot verify" ⇒ proceed with a warning,
  // never hard-fail. Only applies once reachable (nothing to check otherwise).
  if (reachableNow) {
    const seenServeId = await serveIdProbe(url);
    if (seenServeId !== undefined && seenServeId !== serveId) {
      stop(args.projectDir, args.targetName);
      const reason = `the app answering ${url} is a FOREIGN backend (serve_id "${seenServeId}", expected "${serveId}") — another project is holding this port; refusing to verify against it. Relocate this project's deploy-targets.yaml local base_url to a free port or stop the other server.`;
      const verify: VerifyResult = { passed: false, summary: reason };
      let evidencePath: string | undefined;
      if (args.featureId) {
        const consortDir = args.consortDir ?? resolveConsortDir(args.projectDir);
        const at = (args.now ?? (() => new Date()))().toISOString();
        evidencePath = writeDeployEvidence(consortDir, {
          schema_version: DEPLOY_EVIDENCE_SCHEMA_VERSION,
          feature_id: args.featureId,
          ...(args.storyId ? { story_id: args.storyId } : {}),
          target: args.targetName,
          url,
          reachable: false,
          verify,
          ...(args.lakebaseBranch ? { lakebase_branch: args.lakebaseBranch } : {}),
          deployed_at: at,
        });
        writeEscalation(consortDir, {
          source: "deploy-verify",
          reason: `deploy of ${args.featureId}${args.storyId ? `/${args.storyId}` : ""} blocked: ${reason}`,
          feature_id: args.featureId,
          ...(args.storyId ? { story_id: args.storyId } : {}),
        });
      }
      return { ok: false, reason, verify, evidencePath };
    }
  }

  // Feature-verify against the RUNNING app (the deploy gate's teeth): only
  // meaningful once reachable. No verify command configured -> passed:false,
  // which the strict deploy gate refuses (a shippable target must declare one).
  let verify: VerifyResult = { passed: false };
  // The failing verify's combined output, kept for the deploy-verify self-heal
  // classifier (parse the failing node-ids to re-run in isolation).
  let verifyOutput = "";
  if (reachableNow && cfg.verify) {
    const runVerify = args.runVerify ?? defaultRunVerify;
    const result = await runVerifyMaybeEphemeral(
      runVerify,
      cfg.verify,
      args.projectDir,
      env,
      args.lakebaseBranch,
      args.now ?? (() => new Date()),
    );
    const passed = result.passed;
    verifyOutput = result.output;
    verify = {
      passed,
      command: cfg.verify,
      summary: passed
        ? "feature-verify passed against the running app"
        : "feature-verify FAILED against the running app",
    };
  } else if (reachableNow) {
    verify = { passed: false, summary: "no verify command configured for this target" };
  }

  // Record the deploy-gate evidence when a feature context is given. Written in
  // both the reachable and unreachable cases so the evidence reflects reality
  // (the gate refuses anything but reachable + verify.passed).
  let evidencePath: string | undefined;
  if (args.featureId) {
    const consortDir = args.consortDir ?? resolveConsortDir(args.projectDir);
    const at = (args.now ?? (() => new Date()))().toISOString();
    evidencePath = writeDeployEvidence(consortDir, {
      schema_version: DEPLOY_EVIDENCE_SCHEMA_VERSION,
      feature_id: args.featureId,
      ...(args.storyId ? { story_id: args.storyId } : {}),
      target: args.targetName,
      url,
      reachable: reachableNow,
      verify,
      ...(args.lakebaseBranch ? { lakebase_branch: args.lakebaseBranch } : {}),
      deployed_at: at,
    });
    // Deterministic deploy-step events from the substrate (it computed these),
    // so the central log records reachability + the verify outcome without
    // relying on the Release Engineer's prose.
    const scope = args.storyId ? `story ${args.storyId}` : `feature ${args.featureId}`;
    const stepSlots = { feature_id: args.featureId, ...(args.storyId ? { story: args.storyId } : {}) };
    if (reachableNow) {
      logDeployEvent(consortDir, "deploy.reachable", { url, pid, ...stepSlots });
    } else {
      logDeployEvent(consortDir, "deploy.unreachable", {
        url,
        reason: `not reachable after ${cfg.readyTimeoutSeconds}s`,
        ...stepSlots,
      });
    }
    // verify.* only when a verify command actually ran (reachable + configured).
    if (reachableNow && cfg.verify) {
      logDeployEvent(
        consortDir,
        verify.passed ? "verify.passed" : "verify.failed",
        verify.passed
          ? { scope, command: cfg.verify, ...stepSlots }
          : { scope, command: cfg.verify, summary: verify.summary ?? "feature-verify failed", ...stepSlots },
      );
    }
    // Raise to the HIL when the deploy could not prove working software
    // (unreachable, or reachable but verify FAILED). This is what turns the
    // Release Engineer's honest "1 of N ACs failed" into a clean raise-to-hil
    // halt instead of the await-acceptance spin (the live stall): the
    // deployVerified teeth stay false, so without this the driver re-issues
    // await-acceptance forever. Surface + halt; a human resolves it.
    if (!(reachableNow && verify.passed)) {
      // Deploy-verify self-heal (FEIP-7916): a reachable-but-FAILED verify on a
      // STORY deploy (where a clean child can be forked to isolate on) MIGHT be
      // shared-state contamination (a test that does not own its DB state, e.g.
      // an absolute whole-table aggregate) rather than broken software. Classify
      // by re-running the failing node-ids in ISOLATION; if they all pass alone,
      // record the one-shot deploy-verify-assess marker (the orchestrator routes
      // a Navigator scope turn + re-verify) INSTEAD of the terminal escalation.
      // Anything else (unreachable, no isolatable branch, or still-fails-alone)
      // keeps the terminal deploy-verify HIL, byte-identical to before.
      let contamination = false;
      let superseded = false;
      let testSmell = false;
      // The self-heal fires whenever we can fork a clean child to isolate on: a
      // bound lakebaseBranch + a feature context. This covers BOTH the per-story
      // deploy (branch = the story's experiment branch, storyId set) AND the
      // FEATURE-ship deploy (branch = the feature branch, no storyId) – the ship
      // was previously gated out (storyId required) and hard-raised to HIL on a
      // flaky shared-state test. storyId flows through as optional: undefined ->
      // the feature-scope marker (features/<F>/deploy-verify-assess.json).
      if (reachableNow && cfg.verify && args.featureId && args.lakebaseBranch) {
        const failing = parseFailedNodeIds(verifyOutput);
        if (failing.length > 0) {
          const runVerify = args.runVerify ?? defaultRunVerify;
          const verdict = await classifyDeployVerifyFailure(failing, async (ids) =>
            (
              await runVerifyMaybeEphemeral(
                runVerify,
                `${cfg.verify} ${ids.join(" ")}`,
                args.projectDir,
                env,
                args.lakebaseBranch,
                args.now ?? (() => new Date()),
              )
            ).passed,
          );
          // One-shot: suppress the escalation into the self-heal marker ONLY on the
          // FIRST detection. If a marker is already ASSESSED (the Navigator scope
          // turn ran and the Driver's re-deploy STILL fails), the one attempt is
          // spent – do NOT re-suppress; fall through to the terminal escalation so
          // the run halts to the HIL instead of spinning assess -> scope -> re-deploy.
          if (verdict === "contamination") {
            const prior = readDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId);
            if (!prior?.assessed) {
              writeDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId, failing, {
                failureOutput: verifyOutput,
              });
              contamination = true;
            }
          } else {
            // GENUINE at HEAD, but on a feature that performs a CONTRACT DROP this is PLAUSIBLY
            // SUPERSESSION, not broken software: a prior/sibling test still asserting schema the
            // contract retired fails at HEAD (it does NOT pass in isolation) – a stale test, not a
            // regression. The Navigator ASSESS turn is the per-test ADJUDICATOR: its directive flags
            // ONLY the genuinely-stale tests (one scope entry each) and OMITS a real regression, which
            // then stays red so the ONE-SHOT bound (prior?.assessed) escalates it on the re-deploy. So
            // route the FULL failing set to that assess whenever the feature drops schema, and let the
            // Navigator decide per-test, rather than HALTing here.
            //
            // This REPLACES a brittle all-or-nothing gate (route only when a deterministic column
            // classifier pre-confirmed EVERY failing id was a dropped-column reference). That gate
            // HALTed a MIXED set (one stale + one genuine both terminal), a stale reference the
            // per-file classifier could not see, and anything other than a dropped COLUMN – so a
            // legitimately-superseded failure fell through to a terminal HIL (the repeated S3
            // deploy-verify halts). Adjudicating the ambiguous case is the Navigator's job, not a
            // regex's; the deterministic signal's only role is deciding whether supersession is
            // PLAUSIBLE enough to spend one bounded assess turn, and a contract drop in the feature's
            // OWN migration is that signal (one source of truth: the migration content, not a
            // story-name heuristic). NOTE: a feature that ONLY drops a TABLE (no column) is not yet
            // caught here — a net-dropped-table detector mirroring netColumnActions would extend it.
            const featureDropsSchema = collectDroppedColumns(args.projectDir, DEFAULT_MIGRATION_DIRS).size > 0;
            // Supersession by TIGHTENING (the mirror of a drop): a migration made a column NOT NULL or
            // put it under a new FK, and an earlier test's fixture still writes rows without it, so the
            // failure names that column in a constraint violation. Plausible supersession, not broken
            // software: same one bounded Navigator assess, whose fix is to SUPPLY the now-required value.
            const tightenedColumns = tightenedColumnsInFailure(
              verifyOutput,
              collectTightenedColumns(args.projectDir, DEFAULT_MIGRATION_DIRS),
            );
            if (featureDropsSchema || tightenedColumns.length > 0) {
              const prior = readDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId);
              if (!prior?.assessed) {
                const droppedColumns = [...collectDroppedColumns(args.projectDir, DEFAULT_MIGRATION_DIRS)];
                writeDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId, failing, {
                  kind: "supersession",
                  droppedColumns,
                  tightenedColumns,
                  failureOutput: verifyOutput,
                });
                superseded = true;
              }
            }
            // THIRD self-heal signal — a DRIVER-FIXABLE TEST-AUTHORING SMELL. A genuine
            // (fails-in-isolation) failure that is NOT supersession can still be a correct
            // app blocked by a deterministic test-authoring defect the Driver can narrow in
            // place (e.g. an over-broad migration-creator finder asserting `len == 1`, the
            // F2/S3 ix_* class). When a failing node-id's test file carries a non-AUTHOR_LAYER
            // `checkTestSmells` finding, suppress the terminal HIL into the SAME one-shot
            // assess -> refactor marker (kind "test-smell") the Navigator adjudicates and the
            // Driver repairs. AUTHOR_LAYER smells (need re-authoring, not a surgical edit) are
            // excluded by the classifier and stay on the terminal-HIL path. One-shot: only on
            // first detection (no prior assessed marker), so a spent attempt escalates.
            if (!superseded) {
              const prior = readDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId);
              if (!prior?.assessed) {
                const smellFixes = classifyDeployVerifyTestSmell(failing, args.projectDir, DEFAULT_MIGRATION_DIRS);
                if (smellFixes.length > 0) {
                  writeDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId, failing, {
                    kind: "test-smell",
                    smellFixes,
                    failureOutput: verifyOutput,
                  });
                  testSmell = true;
                }
              }
            }
            // FOURTH signal – BEHAVIOR supersession. A STORY-level deploy-verify runs the whole feature's
            // suite AFTER this story's own tests already passed, so every failing test here belongs to
            // ANOTHER story. When this story's acceptance criteria redefine what such an older test pinned
            // (a message, a status, a response shape), the older assertion is superseded, not broken
            // software. Spend the SAME one bounded Navigator assess, grounded in THIS story's AC clauses:
            // it supersedes a test only where an AC defines the new behavior and omits anything else (a
            // genuine regression), which then escalates on the re-deploy. Feature-ship deploys (no story)
            // stay on the terminal path: there is no single newer story to adjudicate against.
            if (!superseded && !testSmell && args.storyId) {
              const prior = readDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId);
              const behaviorAcs = storyBehaviorAcs(consortDir, args.featureId, args.storyId);
              if (!prior?.assessed && behaviorAcs.length > 0) {
                writeDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId, failing, {
                  kind: "supersession",
                  behaviorAcs,
                  failureOutput: verifyOutput,
                });
                superseded = true;
              }
            }
          }
        }
      }
      // FIFTH signal – DEPENDENCE (the inverse of contamination), FEATURE-SCOPED story deploys only. The
      // story deploy ran only this feature's test files (SFTDD_SCOPE_FILES) on a clean baseline, so a test
      // that leans on rows ANOTHER feature's tests created (instead of seeding its own) fails here while it
      // passed every full-suite run. Runner-agnostic (Playwright/Vitest failures carry no pytest node-id, so
      // the routes above never see them): re-run the SAME verify ONCE unscoped; if it PASSES, the scoped
      // failure is dependence, not broken software, and takes the one-shot assess -> refactor route (the
      // test seeds and owns its state). Still failing unscoped = genuine: the terminal HIL below.
      let dependence = false;
      if (!contamination && !superseded && !testSmell && verifyScope && reachableNow && cfg.verify && args.featureId && args.storyId) {
        const prior = readDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId);
        if (!prior?.assessed) {
          const { SFTDD_SCOPE_FILES: _scoped, ...unscopedEnv } = env;
          process.stderr.write(
            `consort: story ${args.storyId} scoped deploy verify failed; re-running it UNSCOPED once to tell dependence (a test relying on other tests' rows) from a regression...\n`,
          );
          const full = await runVerifyMaybeEphemeral(
            args.runVerify ?? defaultRunVerify,
            cfg.verify,
            args.projectDir,
            unscopedEnv,
            args.lakebaseBranch,
            args.now ?? (() => new Date()),
          );
          if (full.passed) {
            const digest = verifyFailureDigest(verifyOutput);
            writeDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId, digest, {
              kind: "dependence",
              failureOutput: verifyOutput,
            });
            dependence = true;
          }
        }
      }
      // SIXTH signal – INTEGRATION (rebase-and-revise), FEATURE deploys only. The feature was just rebased
      // onto a parent tier that moved on (features/<F>/integration.json status "integrated"), so this full
      // suite is the FIRST run of this feature's code together with the features merged into the parent
      // since it forked. A failure here is an integration break (a test-data collision across features, or
      // a real behavior conflict), not a regression of either feature alone: route ONE Navigator assess +
      // Driver revise (product code allowed), then re-deploy. Runner-agnostic (digest, not pytest ids).
      let integration = false;
      if (!contamination && !superseded && !testSmell && !dependence && !args.storyId && reachableNow && cfg.verify && args.featureId) {
        const integ = readIntegrationMarker(consortDir, args.featureId);
        const prior = readDeployVerifyAssessMarker(consortDir, args.featureId, undefined);
        if (integ?.status === "integrated" && !prior?.assessed) {
          writeDeployVerifyAssessMarker(consortDir, args.featureId, undefined, verifyFailureDigest(verifyOutput), {
            kind: "integration",
            failureOutput: verifyOutput,
          });
          integration = true;
        }
      }
      // SEVENTH signal – TEST DESIGN, FEATURE deploys only. A genuine failure (none of the routes above) in a
      // test THIS feature authored can be a test that cannot own its state or rests on a false premise (an
      // E2E that locates "imported" rows the verify DB never holds), on a correct app. Spend ONE Navigator
      // assess: it re-authors a test only where the app is correct, and OMITS a genuine regression, which
      // then stays red and escalates on the re-deploy (the one-shot bound below).
      let testDesign = false;
      if (!contamination && !superseded && !testSmell && !dependence && !integration && !args.storyId && reachableNow && cfg.verify && args.featureId) {
        const prior = readDeployVerifyAssessMarker(consortDir, args.featureId, undefined);
        const digest = verifyFailureDigest(verifyOutput);
        const own = ((args.featureTestScope ?? featureTestFiles)(args.projectDir) ?? []).map((f) => f.split("/").pop() ?? f);
        const authored = digest.filter((line) => own.some((b) => line.includes(b)));
        if (!prior?.assessed && authored.length > 0) {
          writeDeployVerifyAssessMarker(consortDir, args.featureId, undefined, authored, {
            kind: "test-design",
            failureOutput: verifyOutput,
          });
          testDesign = true;
        }
      }
      if (!contamination && !superseded && !testSmell && !dependence && !integration && !testDesign) {
        // Carry FORENSICS into the terminal escalation — the case that needs a HUMAN. A CLIENT (vitest)
        // or Playwright failure yields no pytest-shaped node-id, so the self-heal block above was skipped
        // (failing.length===0) AND the record used to name no test; the kit's own blind output-tail then
        // scrolled the failure out behind later passing-file output, leaving the failing test's identity
        // UNRECOVERABLE at the HIL. verifyFailureDigest scans the WHOLE output for every runner's failure
        // markers, so the escalation names WHICH test(s) failed (+ a bounded tail as backstop). NOTE: the
        // vitest/Playwright self-heal classification itself is a separate, larger gap (parseFailedNodeIds
        // + an isolation re-run are pytest-only) — observability first, so the next occurrence is diagnosable.
        const digest = reachableNow ? verifyFailureDigest(verifyOutput) : [];
        const tail = verifyOutput.length > 3000 ? verifyOutput.slice(-3000) : verifyOutput;
        const captured =
          reachableNow && verifyOutput
            ? `failing tests (digest):\n${digest.length > 0 ? digest.join("\n") : "(no runner failure markers parsed — see output tail below)"}\n\n--- verify output (tail) ---\n${tail}`
            : undefined;
        writeEscalation(consortDir, {
          source: "deploy-verify",
          reason: `deploy of ${args.featureId}${args.storyId ? `/${args.storyId}` : ""} did not prove working software: ${
            reachableNow ? verify.summary ?? "verify failed" : `app not reachable at ${url}`
          }${reachableNow && digest.length > 0 ? ` [failing: ${digest.slice(0, 3).join(" | ")}${digest.length > 3 ? ` | +${digest.length - 3} more` : ""}]` : ""}`,
          feature_id: args.featureId,
          ...(args.storyId ? { story_id: args.storyId } : {}),
          ...(captured ? { captured_output: captured } : {}),
        });
      }
    } else if (args.featureId) {
      // The deploy verified. If a deploy-verify-assess marker exists, the
      // Navigator ASSESS + Driver SCOPE self-heal WORKED (the re-verify now
      // passes), so clear it – the story (or the feature ship) proceeds with a
      // clean slate. storyId undefined clears the feature-scope marker.
      clearDeployVerifyAssessMarker(consortDir, args.featureId, args.storyId);
    }
  }

  if (!reachableNow) {
    return {
      ok: false,
      pid,
      reason: `app not reachable at ${url} after ${cfg.readyTimeoutSeconds}s`,
      verify,
      evidencePath,
    };
  }
  return { ok: true, url, pid, verify, evidencePath };
}

export interface CycleVerifyArgs {
  projectDir: string;
  targetName?: string;
  /** Bind the run + verify to the cycle's experiment branch DB (LAKEBASE_BRANCH_ID). */
  lakebaseBranch?: string;
  /** The current cycle's test LAYER (E2E / API / Infra), threaded to run-tests.sh as
   *  CONSORT_CYCLE_LAYER so it runs the slow client Playwright E2E only when RELEVANT: on
   *  an E2E-layer cycle, or (unset) the deploy-verify gate. A non-E2E cycle skips the E2E
   *  suite. Omitted here (deploy feature-verify / whole-story refactor re-verify) => unset
   *  => run the full E2E (the fail-safe: only an explicit non-E2E layer skips it). */
  cycleLayer?: string;
  /** Tiered verify: whether THIS per-cycle GREEN touched a migration (an `alembic/versions/**` file
   *  or a `@pytest.mark.migration` test). The `migration`-marked reversibility pass runs on its own
   *  isolated ephemeral branch and is the slowest part of verify; a non-migration cycle (a behavior or
   *  client test) cannot change its outcome, so we skip it per-cycle and let the full migration pass
   *  run at the story-close REFACTOR + feature-deploy gates (which leave this `undefined`). FAIL-SAFE:
   *  only an explicit `false` skips it — `undefined` (refactor/deploy, or detection failed) runs it. */
  cycleTouchedMigrations?: boolean;
  /** Per-cycle SCOPE: the CURRENT story's test ids. When set (a per-cycle GREEN verify), the pytest
   *  conftest hook runs ONLY these ids (the story's own tests) instead of every feature's suite, so a
   *  cycle re-verifies its own story (intra-story regressions caught) and the full cross-story suite
   *  runs at the unscoped REFACTOR + feature-deploy gates. Undefined there => full run. */
  storyTestIds?: string[];
  /** Per-cycle server SCOPE (waste elimination): whether the CURRENT story has any client/component/e2e
   *  test. The uvicorn serving app is needed ONLY for the client Vitest (real backend over /api) + the
   *  Playwright E2E; the backend pytest passes run in-process (TestClient + direct DB). So when this is
   *  explicitly `false` (a pure backend/migration story, Python only) the per-cycle GREEN runs the
   *  backend passes alone and SKIPS the server start/poll/stop AND the client pass. FAIL-SAFE: only an
   *  explicit `false` skips — `undefined` (REFACTOR + feature-deploy gates, a client story, or a
   *  non-Python project) starts the server and runs the client pass as before. */
  storyHasClientTests?: boolean;
  startProcess?: (cmd: string, cwd: string, env?: NodeJS.ProcessEnv) => number;
  reachable?: (url: string) => Promise<boolean>;
  /** Inject for tests: read the backend's /health serve_id (foreign-port identity guard). */
  serveId?: (url: string) => Promise<string | undefined>;
  runVerify?: (cmd: string, cwd: string, env?: NodeJS.ProcessEnv) => boolean | { passed: boolean; output?: string };
  /** Stop the running local app (default stopLocal). Injectable for hermetic tests. */
  stop?: (projectDir: string, targetName: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Injectable Lakebase ops for the ephemeral verify-branch fork (hermetic tests).
   *  Omitted in production – withEphemeralVerifyBranch uses the real Lakebase CLI ops. */
  verifyBranchOps?: EphemeralVerifyOps;
}

/** Deterministic verify wall-clock, split by pass — the signal the tiered-verify
 *  optimization actually moves (LLM turn-time, which swamps the cycle-span total,
 *  is excluded here: these are pure test-run milliseconds). `reversibilityRan` is
 *  the direct tiered-verify observation: did the slow isolated-branch migration
 *  pass run this cycle, or did `cycleTouchedMigrations === false` skip it. */
export interface VerifyTiming {
  /** Sum of the verify passes that ran (main + migration-if-ran + client-if-ran).
   *  Excludes server start/poll/stop — just the test execution. */
  totalMs: number;
  /** The main (`not migration`, or the single non-Python) pass. */
  mainMs: number;
  /** The isolated-branch `@pytest.mark.migration` reversibility pass — present
   *  iff it RAN (reversibilityRan true); absent when tiered-verify skipped it. */
  migrationMs?: number;
  /** The client (`SFTDD_CLIENT_ONLY`) Vitest+E2E pass — present iff it ran. */
  clientMs?: number;
  /** Did the reversibility pass run this cycle (the tiered-verify decision)? */
  reversibilityRan: boolean;
}

export interface CycleVerifyResult {
  passed: boolean;
  reachable: boolean;
  summary: string;
  /** On a FAILED verify: the captured tail of the verify command's own output (failing
   *  node-ids + top error). Empty/absent when passed. Recorded into green-failure.json so the
   *  ASSESS turn starts from the real failure instead of re-scanning. Bounded in length. */
  failureOutput?: string;
  /** Deterministic per-pass verify wall-clock (verify.timing telemetry). */
  timing?: VerifyTiming;
}

/**
 * Honestly confirm a cycle is GREEN by running the project's verify suite against
 * the running app – deploy-during-build (follow-up): the per-cycle GREEN
 * used to be FAKED (`recordRunnerOutcome({passed:true})`), which shipped a
 * false-green to the deploy gate. This ensures the local app is up (idempotent:
 * reuses a reachable one, else starts it + polls), then runs the SAME verify
 * command the Release Engineer uses – so a cycle whose test breaks a sibling test
 * (a contradictory test list) fails here, at GREEN, not three roles later. Does
 * NOT write deploy-evidence (that is the Release Engineer's gate artifact); it
 * only returns pass/fail for the cycle recorder.
 */
export async function ensureDeployedAndVerify(args: CycleVerifyArgs): Promise<CycleVerifyResult> {
  const targetName = args.targetName ?? "local";
  const resolved = resolveDeployTarget(args.projectDir, targetName);
  if (resolved.kind !== "local") {
    return { passed: false, reachable: false, summary: `no local deploy target to verify GREEN against (${resolved.kind})` };
  }
  const cfg = resolved.config;
  if (!cfg.run) return { passed: false, reachable: false, summary: `target '${targetName}' has no run command` };
  if (!cfg.verify) {
    return { passed: false, reachable: false, summary: `target '${targetName}' has no verify command; cannot honestly confirm GREEN` };
  }
  const reachable = args.reachable ?? probeReachable;
  const start = args.startProcess ?? defaultStart;
  const runVerify = args.runVerify ?? defaultRunVerify;
  const stop = args.stop ?? ((pd, tn) => void stopLocal(pd, tn));
  const nowFn = args.now ?? (() => new Date());
  // Python projects split the verify across TWO isolated ephemeral branches: the
  // main pass runs `not migration`, then the `migration`-marked reversibility
  // tests run on their OWN fresh branch, so a `downgrade` cannot corrupt the
  // shared suite DB for its siblings (run-tests.sh honors SFTDD_PYTEST_MARKER and
  // treats "no tests matched" as pass). Other languages have no such marker, so
  // they keep the single full pass (no double run).
  const isPython =
    existsSync(join(args.projectDir, "pyproject.toml")) || existsSync(join(args.projectDir, "requirements.txt"));
  // Per-cycle server SCOPE (waste elimination): the uvicorn serving app is needed ONLY for the client
  // Vitest (real backend over /api) + the Playwright E2E — the backend pytest passes run in-process
  // (TestClient + direct DB, DATABASE_URL-pinned). So a per-cycle GREEN whose current story has NO
  // client/component/e2e test (storyHasClientTests === false) runs the backend passes alone and skips
  // the server start/poll/stop AND the client pass. ONLY for Python (where the backend is known
  // in-process); every other project, and an undefined flag (REFACTOR + feature-deploy gates, a client
  // story), starts the server and runs the full pass as before.
  const serveNeeded = !isPython || args.storyHasClientTests !== false;
  // One env flows to the served app AND the verify. BASE_URL/PORT are added only when a server is
  // started (the backend passes read DATABASE_URL, never BASE_URL); the per-cycle scope + branch vars
  // always flow. Per-cycle SCOPE (waste elimination): SFTDD_TEST_IDS makes run-tests.sh's conftest hook
  // run only THIS story's tests per cycle instead of every feature's suite; the story-close REFACTOR +
  // feature-deploy verify leave it unset => the FULL cross-story suite runs there.
  // DEFER cross-story supersession off the serial-first AC's verify. When the coordinator
  // marks this a deferred serial-first AC (CONSORT_DEFER_SUPERSESSION), the drop migration it
  // authored breaks the prior-story tests — and the migration pass runs them regardless of the
  // per-AC SFTDD_TEST_IDS scope (conftest always KEEPS untagged/cross-story items). Pass the
  // deterministic superseded-candidate FILES so conftest deselects them from BOTH passes: the AC
  // greens on its OWN tests, the coordinator's clearSupersession retargets them ONCE, and the
  // final feature-deploy verify (no defer) re-runs them retargeted. Only the serial-first AC sets
  // the env, so nothing else is affected.
  const deferFiles = (process.env.CONSORT_DEFER_SUPERSESSION ?? "").trim()
    ? [...new Set(supersededTestCandidates({ projectDir: args.projectDir }).candidates.map((c) => c.file))]
    : [];
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(args.lakebaseBranch ? { LAKEBASE_BRANCH_ID: args.lakebaseBranch } : {}),
    ...(args.cycleLayer ? { CONSORT_CYCLE_LAYER: args.cycleLayer } : {}),
    ...(args.storyTestIds && args.storyTestIds.length > 0 ? { SFTDD_TEST_IDS: args.storyTestIds.join(" ") } : {}),
    ...(deferFiles.length > 0 ? { SFTDD_DEFER_FILES: deferFiles.join(" ") } : {}),
  };
  let env: NodeJS.ProcessEnv = baseEnv;
  let serverReachable = false;
  if (serveNeeded) {
    // Deploy-during-build serves a FRESH app on THIS turn's code. Every build turn
    // overlays new code, so we do NOT reuse a running app (it would serve stale
    // code). Stop any prior instance first – that also frees the port, so a
    // `uvicorn --reload` caught mid-reload can't cause a double-bind race – then
    // start fresh, poll until reachable, run verify, and ALWAYS stop after, so
    // nothing lingers on the port between turns or after the run.
    stop(args.projectDir, targetName);
    // Reap any ORPHANED verify server a prior cycle leaked (its finally was skipped by a
    // mid-verify kill/crash, so the pidfile no longer points at it). This frees the ports
    // the free-port bump below would otherwise step over, and stops the 10+-server pile-up.
    // RETAINED (keep-open) servers are left running for reuse — only a final-close sweep stops those.
    reapOrphanServers(args.projectDir);
    // Then pick a FREE port: bump off any FOREIGN listener still holding the configured one
    // (a stale uvicorn/vite, another project) so a busy :8000 RELOCATES the build's verify
    // instead of halting it — the run-dev.sh / CI (E2E_BACKEND_PORT) rule, move-not-kill. One
    // port flows to the served app (PORT/E2E_BACKEND_PORT), the health poll, and the verify's
    // Playwright — the E2E AND the UX-adherence check both read BASE_URL.
    // Start from this project's PREFERRED port (a shared :8000 maps to a stable per-project
    // port), so two concurrent projects never contend; resolveServeBaseUrl still probes upward
    // from there for any residual collision.
    const serveId = projectServeId(args.projectDir);
    const serveIdProbe = args.serveId ?? probeServeId;
    const { baseUrl: serveUrl, port: servePort } = await resolveServeBaseUrl(
      cfg.baseUrl,
      reachable,
      preferredServePort(args.projectDir, portOfUrl(cfg.baseUrl)),
    );
    const url = serveUrl + cfg.healthPath;
    // CONSORT_SERVE_ID is echoed on /health so the identity check below (and the client e2e)
    // can confirm the backend is OURS, not a foreign process on the same port.
    env = {
      ...baseEnv,
      BASE_URL: serveUrl,
      PORT: String(servePort),
      E2E_BACKEND_PORT: String(servePort),
      CONSORT_SERVE_ID: serveId,
    };
    const pid = start(cfg.run, args.projectDir, env);
    const pf = pidFile(args.projectDir, targetName);
    mkdirSync(dirname(pf), { recursive: true });
    writeFileSync(pf, String(pid));
    // Register the server (EPHEMERAL) so a later cycle can reap it if this cycle's finally
    // is skipped. The reuse-guard (a later opt) promotes it to RETAINED to keep it open.
    recordServe(args.projectDir, servePort, pid);
    const poll = await pollUntil<boolean>({
      probe: async () => ((await reachable(url)) ? { done: true, value: true } : { done: false }),
      timeoutMs: cfg.readyTimeoutSeconds * 1000,
      intervalMs: 1000,
      sleep: args.sleep,
      now: args.now,
    });
    if (poll.outcome !== "done") {
      stop(args.projectDir, targetName);
      return {
        passed: false,
        reachable: false,
        summary: `app not reachable at ${url} after ${cfg.readyTimeoutSeconds}s; cannot run GREEN verify`,
      };
    }
    // Fail-loud foreign-backend guard: a serve_id that is not ours means a DIFFERENT project
    // holds this port — running the verify would test (and proxy the client e2e into) another
    // project's backend. Refuse. A missing serve_id (older scaffold) ⇒ cannot verify, proceed.
    const seenServeId = await serveIdProbe(url);
    if (seenServeId !== undefined && seenServeId !== serveId) {
      stop(args.projectDir, targetName);
      return {
        passed: false,
        reachable: false,
        summary: `GREEN verify aborted: the app at ${url} is a FOREIGN backend (serve_id "${seenServeId}", expected "${serveId}") — another project holds this port. Relocate this project's deploy-targets.yaml local base_url to a free port or stop the other server.`,
      };
    }
    serverReachable = true;
  }
  let passed: boolean;
  let migrationFailed = false;
  let clientFailed = false;
  // The combined output of whichever verify pass FAILED – the pytest/vitest failure lines
  // (failing node-ids + top error). Captured so the assess turn can start from the real
  // failure; empty when everything passed. Best-effort – only the failing pass's output.
  let failOut = "";
  // verify.timing telemetry: per-pass deterministic wall-clock. Bracket each
  // awaited pass with nowFn() (injectable clock) so the test-run time is captured
  // independently of the LLM turn-time it is folded into at the cycle layer.
  const elapsed = (from: Date): number => Math.max(0, nowFn().getTime() - from.getTime());
  let mainMs = 0;
  let migrationMs: number | undefined;
  let clientMs: number | undefined;
  let reversibilityRan = false;
  try {
    if (isPython) {
      const tMain = nowFn();
      let mainRun = await runVerifyMaybeEphemeral(
        runVerify,
        cfg.verify,
        args.projectDir,
        { ...env, SFTDD_PYTEST_MARKER: "not migration" },
        args.lakebaseBranch,
        nowFn,
        args.verifyBranchOps,
      );
      mainMs = elapsed(tMain);
      // AUTO-RESYNC an ORPHAN alembic stamp in the per-cycle verify (mirrors the deploy pre-serve migrate,
      // #15): the branch this verify migrates is stamped at an off-tree revision (a reopened story's
      // reverted migration — consort-reopen-story's dbResyncNeeded), so run-tests.sh's `alembic upgrade
      // head` cannot proceed. Reset the branch schema to base + re-run the verify ONCE; the next ephemeral
      // fork is cut from the clean base, so the migrate rebuilds to head. Bounded (one reset+retry) — a
      // repeat failure stands as a real defect. Branch DBs are disposable COW test substrate, so the drop is safe.
      if (!mainRun.passed && isOffTreeStampFailure(mainRun.output)) {
        const reset = buildBranchSchemaResetCommand(args.projectDir);
        if (reset) {
          process.stderr.write(
            `[verify] ORPHAN alembic stamp on branch ${args.lakebaseBranch ?? "(app DB)"} (off-tree revision); ` +
              `resetting the branch schema to base + re-running the verify (consort-reopen-story leaves this when a migration-bearing story is reverted).\n`,
          );
          runVerify(reset, args.projectDir, env);
          mainRun = await runVerifyMaybeEphemeral(
            runVerify,
            cfg.verify,
            args.projectDir,
            { ...env, SFTDD_PYTEST_MARKER: "not migration" },
            args.lakebaseBranch,
            nowFn,
            args.verifyBranchOps,
          );
        }
      }
      const mainPassed = mainRun.passed;
      if (!mainPassed) failOut = mainRun.output;
      // TIERED VERIFY: run the slow isolated-branch `migration` pass only when the main suite is green
      // AND this cycle could have changed a migration's outcome. A per-cycle GREEN that touched no
      // migration (cycleTouchedMigrations === false) skips it — the migration tests passed when the
      // migration was authored and nothing here changed them; the full migration pass still runs at the
      // REFACTOR + feature-deploy gates (which leave cycleTouchedMigrations undefined). Fail-safe: only
      // an explicit false skips; undefined runs it.
      const runMigrationPass = mainPassed && args.cycleTouchedMigrations !== false;
      reversibilityRan = runMigrationPass;
      let migRun: { passed: boolean; output: string };
      if (runMigrationPass) {
        const tMig = nowFn();
        migRun = await runVerifyMaybeEphemeral(
          runVerify,
          cfg.verify,
          args.projectDir,
          { ...env, SFTDD_PYTEST_MARKER: "migration" },
          args.lakebaseBranch,
          nowFn,
          args.verifyBranchOps,
        );
        migrationMs = elapsed(tMig);
      } else {
        migRun = { passed: true, output: "" };
      }
      const migPassed = migRun.passed;
      if (mainPassed && !migPassed) failOut = migRun.output;
      migrationFailed = mainPassed && !migPassed;
      const backendPassed = mainPassed && migPassed;
      // Finding 26: the marked pytest passes are BACKEND-ONLY (run-tests.sh's
      // SFTDD_PYTEST_MARKER early-exit short-circuits before its client Vitest block),
      // so build honest-GREEN would never run the client suite on a Python + client
      // scaffold, a false GREEN the deploy feature-verify (unmarked, so it reaches the
      // client block) later caught. Run the client suite ONCE here (SFTDD_CLIENT_ONLY:
      // run-tests.sh skips the backend and runs the client Vitest suite + the appended
      // client Playwright E2E block) so build GREEN gates on the SAME client tests.
      // ISOLATE on an ephemeral child branch, exactly like the backend passes above:
      // the client Vitest alone touches no DB, but the appended client Playwright E2E
      // block boots a real backend (migrate-before-serve, DATABASE_URL-pinned) and
      // exercises the DB. Run on the SHARED experiment branch, one build turn's e2e
      // writes bleed into the next turn's verify (cross-run state carried on the shared
      // branch), and a server started before a later story's migration serves a stale
      // schema. runVerifyMaybeEphemeral forks a throwaway child off the experiment branch
      // and points VERIFY_DATABASE_URL at it (run-tests.sh then exports
      // DATABASE_URL=childDsn, so alembic + the Playwright webServer both hit the fresh
      // child), then deletes it – every client-E2E pass gets a pristine DB at the
      // committed schema, matching the backend passes. (This isolates ACROSS verifies; a
      // suite that piles up rows WITHIN one run without per-test cleanup is the suite's
      // own concern, not this fork's.) Falls back in-place when there is no experiment
      // branch / instance to fork from (opt-out stays LAKEBASE_CONSORT_EPHEMERAL_VERIFY=0).
      // A failing client/E2E test refuses GREEN. Only when a client/ workspace exists.
      let clientRun: { passed: boolean; output: string };
      if (backendPassed && serveNeeded && hasClientWorkspace(args.projectDir)) {
        const tClient = nowFn();
        clientRun = await runVerifyMaybeEphemeral(
          runVerify,
          cfg.verify,
          args.projectDir,
          { ...(env ?? process.env), SFTDD_CLIENT_ONLY: "1" },
          args.lakebaseBranch,
          nowFn,
          args.verifyBranchOps,
        );
        clientMs = elapsed(tClient);
      } else {
        clientRun = { passed: true, output: "" };
      }
      const clientPassed = clientRun.passed;
      if (backendPassed && !clientPassed) failOut = clientRun.output;
      clientFailed = backendPassed && !clientPassed;
      passed = backendPassed && clientPassed;
    } else {
      // Non-Python projects have no `migration`/client marker split: one full pass.
      const tMain = nowFn();
      const run = await runVerifyMaybeEphemeral(
        runVerify,
        cfg.verify,
        args.projectDir,
        env,
        args.lakebaseBranch,
        nowFn,
        args.verifyBranchOps,
      );
      mainMs = elapsed(tMain);
      passed = run.passed;
      if (!passed) failOut = run.output;
    }
  } finally {
    stop(args.projectDir, targetName); // never leave the app on the port
  }
  const timing: VerifyTiming = {
    totalMs: mainMs + (migrationMs ?? 0) + (clientMs ?? 0),
    mainMs,
    ...(migrationMs !== undefined ? { migrationMs } : {}),
    ...(clientMs !== undefined ? { clientMs } : {}),
    reversibilityRan,
  };
  if (passed) {
    return {
      passed,
      reachable: serverReachable,
      summary: serveNeeded
        ? "GREEN verify passed against the running app"
        : "GREEN verify passed (backend-only story: no client/E2E tests, server not started)",
      timing,
    };
  }
  // The verify failed. Run the cheap, model-independent E2E regex lint so the
  // failure (and the HIL escalation it raises) names a known structural cause
  // precisely instead of the generic "verify FAILED": a Playwright matcher built
  // from a Python inline-flag regex can never match the browser. Best-effort,
  // only enriches the message.
  const regexLint = checkE2eRegexClean({ projectDir: args.projectDir });
  const base = migrationFailed
    ? "GREEN verify FAILED on the migration pass (the migration-marked reversibility test failed on its own isolated branch)"
    : clientFailed
      ? "GREEN verify FAILED on the client pass (the client Vitest suite failed; the backend suite passed)"
      : "GREEN verify FAILED against the running app";
  const summary = regexLint.clean
    ? base
    : `${base}: e2e-inline-regex-flag – ${summarizeE2eRegexViolations(regexLint.violations)}. ${E2E_REGEX_REMEDIATION}`;
  // Carry the failing pass's captured output (bounded) so the ASSESS turn starts from the real
  // failure lines. Tail-bounded: the last ~4000 chars hold the failing node-ids + top error.
  const failureOutput = failOut ? failOut.slice(-4000) : undefined;
  return { passed, reachable: serverReachable, summary, ...(failureOutput ? { failureOutput } : {}), timing };
}

/** Tear down a previously-deployed local target (kills its process group). */
export function stopLocal(projectDir: string, targetName: string): { stopped: boolean } {
  const pf = pidFile(projectDir, targetName);
  if (!existsSync(pf)) return { stopped: false };
  const pid = Number(readFileSync(pf, "utf8").trim());
  if (Number.isFinite(pid) && pid > 0) {
    try {
      process.kill(-pid); // process group
    } catch {
      try {
        process.kill(pid);
      } catch {
        /* already gone */
      }
    }
  }
  rmSync(pf, { force: true });
  return { stopped: true };
}
