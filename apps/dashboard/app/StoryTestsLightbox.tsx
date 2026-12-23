"use client";

import { useEffect, useState } from "react";
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { font, radius } from "@/lib/theme";
import type { DashboardState } from "@/lib/types";
import type { ActivityLine, ActivityTimeline } from "./AgentLogReplay";

// The per-story test lightbox: the tests the Navigator authored for a story, each a bubble coloured
// by its current status, in the authored order — so an operator can see at a glance which tests are
// passing (the Driver's work made them green), which are failing (RED, written but not yet passed),
// and which are still upcoming (pending). The data is the on-disk `test-list-per-story.json` the
// Navigator writes; the status field is updated as the build turns tests green, so this reflects the
// live state at HEAD. Dashboard-only: no new agent telemetry — see /api/story-tests.
//
// `TestBubbles` is a PURE render (no fetch/state) so it renders server-side in tests; the fetching +
// overlay live in `StoryTestsLightbox`.

// The authored/recorded statuses PLUS two DERIVED display states the playhead-aware fold computes
// (never emitted by the API): `superseded` = a test that NEVER greened and will not run again at the
// playhead (abandoned — dim RED + strikethrough); `supersededGreen` = a test that WAS green and has
// since regressed/been replaced (dim GREEN + strikethrough, shown only AFTER that transition). Before
// a test is superseded it renders in its live colour, never dimmed. See `testDisplayStateForStory`.
export type TestStatus = "pending" | "running" | "red" | "green" | "refactored" | "skipped" | "superseded" | "supersededGreen";

export interface StoryTest {
  id: string;
  description: string;
  ac_id: string;
  status: TestStatus;
  kind?: string; // behavior | fitness | client
  scenario_file?: string;
  invariant_id?: string;
  nfr_id?: string;
}

// status → the visual language. green & refactored both read as "passing" (green); red is written-
// but-failing; pending is upcoming (neutral, dashed); skipped is set aside (faint).
const STATUS_STYLE: Record<TestStatus, { bg: string; border: string; fg: string; dot: string; label: string; dashed?: boolean; strike?: boolean; dim?: boolean }> = {
  green: { bg: "var(--status-good-tint)", border: "var(--status-good)", fg: "var(--status-good-text)", dot: "var(--status-good)", label: "passing" },
  refactored: { bg: "var(--status-good-tint)", border: "var(--status-good)", fg: "var(--status-good-text)", dot: "var(--status-good)", label: "passing ♺" },
  running: { bg: "var(--status-warning-tint)", border: "var(--status-warning)", fg: "var(--status-warning-text)", dot: "var(--status-warning)", label: "running" },
  red: { bg: "var(--status-critical-tint)", border: "var(--status-critical)", fg: "var(--status-critical-text)", dot: "var(--status-critical)", label: "failing" },
  pending: { bg: "var(--surface-inset)", border: "var(--border-default)", fg: "var(--text-muted)", dot: "var(--text-faint)", label: "upcoming", dashed: true },
  skipped: { bg: "transparent", border: "var(--border-default)", fg: "var(--text-faint)", dot: "var(--text-faint)", label: "skipped", strike: true },
  // DERIVED (playhead-aware), both dim + strikethrough. `superseded` = never greened then abandoned
  // (keeps the RED hue so it never reads as a pass); `supersededGreen` = was green then replaced
  // (keeps the GREEN hue, struck to show it no longer counts). `dim` drops the whole tile's opacity.
  superseded: { bg: "var(--status-critical-tint)", border: "var(--status-critical)", fg: "var(--status-critical-text)", dot: "var(--status-critical)", label: "superseded", strike: true, dim: true },
  supersededGreen: { bg: "var(--status-good-tint)", border: "var(--status-good)", fg: "var(--status-good-text)", dot: "var(--status-good)", label: "superseded", strike: true, dim: true },
};

const STATUS_ORDER: TestStatus[] = ["green", "refactored", "running", "red", "pending", "supersededGreen", "superseded", "skipped"];

export function summarizeTests(items: StoryTest[]): {
  by: Record<string, number>;
  passing: number;
  superseded: number;
  total: number;
  pct: number;
} {
  const by: Record<string, number> = {};
  for (const t of items) by[t.status] = (by[t.status] ?? 0) + 1;
  const passing = (by.green ?? 0) + (by.refactored ?? 0);
  // Both superseded variants (never-greened + was-green-then-regressed) count as "superseded".
  const superseded = (by.superseded ?? 0) + (by.supersededGreen ?? 0);
  const total = items.length;
  return { by, passing, superseded, total, pct: total ? Math.round((passing / total) * 100) : 0 };
}

// The per-test status tail AS-OF the LINE playhead, SCOPED to one feature+story. Each test's
// status transition is a `test` line in the flattened stream; fold the lines revealed so far
// (idx < lineAt), last-revealed winning, so scrubbing flips bubbles one at a time in pass order.
//
// Scoping is load-bearing: test ids are per-story (T1,T2… recur in every story AND every feature),
// so an UNSCOPED fold (keyed by test id alone) leaked one story's statuses onto another story's
// same-id bubbles — F1's built T1-T22 lit up F2's still-pending T1-T22 all green. Mirrors the
// reducer's `${feature}|${story}` fold key; absent ids compare as "" so a null-feature corpus
// still matches a null-feature story.
export function testTailForStory(lines: ActivityLine[], lineAt: number, feature: string, story: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of lines) {
    if (l.kind !== "test" || !l.testId || l.idx >= lineAt) continue;
    if ((l.storyId ?? "") !== (story ?? "") || (l.featureId ?? "") !== (feature ?? "")) continue;
    m.set(l.testId, l.status ?? "");
  }
  return m;
}

const isGreenStatus = (s: string): boolean => s === "green" || s === "refactored";

// The display status for ONE test, from AUTHORITATIVE signals — never inferred from the (lossy)
// test.result trail. The rule, in priority order:
//
//   1. SUPERSEDED — the test id is in `supersededIds` (the Navigator's real `superseded-tests.json` /
//      a `regression-assessment.json{superseded:true}`; see /api/story-tests). This is the ONLY source
//      of supersession — it is never derived from a test going/staying red. Struck green if the authored
//      status is green (passed then replaced), else struck red.
//   2. SHIPPED story — when the viewed story's feature has shipped at the playhead, the story is DONE:
//      trust the authoritative per-story `test-list-per-story.json` status (passed = green). The
//      test.result trail is not consulted (it has capture gaps — a passed test can lack a green event).
//   3. ACTIVE story — a story still building at the playhead reveals its live red→green march from the
//      trail (`testTailForStory`): the last status ≤ the line playhead, or "pending" when unreached.
//      At the live edge a test with no trail line falls back to its authored (HEAD) status.
export function resolveTestDisplayStatus(args: {
  test: StoryTest;
  supersededIds: Set<string>;
  featureShipped: boolean;
  trail: Map<string, string>; // raw last-status ≤ line playhead, from testTailForStory
  haveTestLines: boolean;
  atLive: boolean;
}): TestStatus {
  const { test, supersededIds, featureShipped, trail, haveTestLines, atLive } = args;
  if (supersededIds.has(test.id)) return isGreenStatus(test.status) ? "supersededGreen" : "superseded";
  if (featureShipped) return test.status; // authoritative: the story shipped
  if (haveTestLines) return (trail.get(test.id) as TestStatus) ?? (atLive ? test.status : "pending");
  return atLive ? test.status : "pending";
}

function Legend({ by }: { by: Record<string, number> }) {
  const shown = STATUS_ORDER.filter((s) => (by[s] ?? 0) > 0);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 10, fontSize: "0.64rem", color: "var(--text-faint)" }}>
      {shown.map((s) => (
        <span key={s} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <span aria-hidden style={{ width: 8, height: 8, borderRadius: "50%", background: STATUS_STYLE[s].dot, display: "inline-block" }} />
          {STATUS_STYLE[s].label} · {by[s]}
        </span>
      ))}
    </div>
  );
}

// The true test type for display: `kind` gives behavior/fitness/client, but `client` conflates a
// Playwright E2E (`.spec.ts`, hits the DB through the app) with a Vitest component test (`.test.tsx`).
// Distinguish them so the table view can show contents (behavior/fitness/e2e) vs mark "no DB" (component).
export function testType(t: StoryTest): "behavior" | "fitness" | "e2e" | "component" {
  if (t.kind === "behavior") return "behavior";
  if (t.kind === "fitness") return "fitness";
  if (t.kind === "component") return "component"; // the dedicated component-analyst kind
  // kind === "client" (or anything unrecognized): a client test is a Playwright E2E by default
  // (it drives the app/DB through the browser) — the ONLY client exception is a Vitest component
  // test (`.test.tsx`). There is no bare "CLIENT" type: a `.spec.ts` / `/e2e/` / unlabeled client
  // test is E2E, a `.test.tsx` one is a component test.
  const f = t.scenario_file ?? "";
  if (/\.test\.tsx?$/.test(f)) return "component";
  return "e2e";
}

export function testHitsDb(t: StoryTest): boolean {
  const ty = testType(t);
  return ty === "behavior" || ty === "fitness" || ty === "e2e";
}

// The lakebase-branch chip label. The chip reports the LIVE current branch (Kind-1). When the viewed
// story IS the live one, it is plainly "lakebase branch". When it is NOT (pinned / scrubbed / a past
// feature), hard-label it as the LIVE run's and name the live feature, so it is never read as THIS
// story's branch.
export function branchChipLabel(viewedIsLive: boolean, liveFeature: string | null): string {
  return viewedIsLive ? "lakebase branch" : `live · ${liveFeature ?? "run"} · branch`;
}

// A pill decorating the test type (behavior / fitness / e2e / component) next to the T#. Each type
// gets its OWN category hue (a faint tint + saturated text) — distinct from the status green/amber/
// red/blue so it reads as "what KIND of test," never confused with pass/fail. Category literals
// (not status tokens) because these are a classification palette; the four read on both grounds.
const TYPE_PILL: Record<string, { fg: string; bg: string }> = {
  behavior: { fg: "#6366f1", bg: "rgba(99,102,241,0.13)" }, // indigo
  fitness: { fg: "#9333ea", bg: "rgba(147,51,234,0.13)" }, // violet
  e2e: { fg: "#0d9488", bg: "rgba(13,148,136,0.15)" }, // teal
  component: { fg: "#db2777", bg: "rgba(219,39,119,0.14)" }, // pink
  client: { fg: "var(--text-muted)", bg: "var(--surface-inset)" }, // fallback
};

// Short pill labels so the type never crowds the T# + status on the tile's top row (the full type
// is in the hover title). behavior→BDD, fitness→FIT, e2e→E2E, component→COMP.
const TYPE_LABEL: Record<string, string> = {
  behavior: "BDD",
  fitness: "FIT",
  e2e: "E2E",
  component: "COMP",
  client: "CLIENT",
};

function TypePill({ type }: { type: string }) {
  const c = TYPE_PILL[type] ?? TYPE_PILL.client;
  return (
    <span
      title={`test type: ${type}`}
      style={{
        fontFamily: font.mono,
        fontSize: "0.5rem",
        fontWeight: 700,
        textTransform: "uppercase",
        letterSpacing: "0.06em",
        color: c.fg,
        background: c.bg,
        border: `1px solid ${c.bg}`,
        borderRadius: 999,
        padding: "1px 6px",
        lineHeight: 1.4,
        flex: "0 0 auto",
      }}
    >
      {TYPE_LABEL[type] ?? type}
    </span>
  );
}

function Bubble({ t, onSelect, selected }: { t: StoryTest; onSelect?: (id: string) => void; selected?: boolean }) {
  const st = STATUS_STYLE[t.status] ?? STATUS_STYLE.pending;
  const ty = testType(t);
  // A robust hover card: the tile is small + the description is clamped, so hovering surfaces the
  // FULL record (unclamped description + every field) in a fixed-position card. Fixed-position so an
  // overflow:hidden ancestor (the rail) can't clip it; anchored to the LEFT of the tile (the rail is
  // on the right edge) and clamped into the viewport. Position is captured client-side on enter, so
  // SSR (tip === null) never touches `window`.
  const [tip, setTip] = useState<{ top: number; right: number } | null>(null);
  const openTip = (e: ReactMouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const W = 300;
    const M = 12;
    setTip({
      top: Math.max(M, Math.min(r.top, window.innerHeight - 240)),
      right: Math.max(M, Math.min(window.innerWidth - r.left + 8, window.innerWidth - W - M)),
    });
  };
  return (
    <div
      data-status={t.status}
      onClick={onSelect ? () => onSelect(t.id) : undefined}
      onMouseEnter={openTip}
      onMouseMove={openTip}
      onMouseLeave={() => setTip(null)}
      role={onSelect ? "button" : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onKeyDown={
        onSelect
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(t.id);
              }
            }
          : undefined
      }
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        minWidth: 0,
        background: st.bg,
        border: `1px ${st.dashed ? "dashed" : "solid"} ${st.border}`,
        borderRadius: radius.panel,
        padding: "8px 10px",
        // A superseded test is dimmed so the eye skims past it to the live ones; the strikethrough
        // (on the description, below) says it no longer counts.
        opacity: st.dim ? 0.55 : 1,
        cursor: onSelect ? "pointer" : undefined,
        outline: selected ? "2px solid var(--status-play)" : undefined,
        outlineOffset: selected ? 1 : undefined,
      }}
    >
      {/* Top row wraps (rowGap) so the T#, type pill, and status never overlap on a narrow tile. */}
      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, rowGap: 3 }}>
        <span aria-hidden style={{ width: 9, height: 9, borderRadius: "50%", background: st.dot, flex: "0 0 auto" }} />
        <span style={{ fontFamily: font.mono, fontSize: "0.74rem", fontWeight: 700, color: "var(--text-strong)" }}>{t.id}</span>
        <TypePill type={ty} />
        <span style={{ marginLeft: "auto", fontSize: "0.46rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.03em", color: st.fg }}>
          {st.label}
        </span>
      </div>
      <div
        style={{
          fontSize: "0.68rem",
          color: "var(--text-body)",
          textDecoration: st.strike ? "line-through" : undefined,
          display: "-webkit-box",
          WebkitLineClamp: 2,
          WebkitBoxOrient: "vertical",
          overflow: "hidden",
        }}
      >
        {t.description}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 5, fontSize: "0.58rem", color: "var(--text-faint)", fontFamily: font.mono }}>
        <span>{t.ac_id}</span>
        {t.invariant_id ? <span>· {t.invariant_id}</span> : null}
        {t.nfr_id ? <span>· {t.nfr_id}</span> : null}
      </div>
      {tip ? <TestHoverCard t={t} ty={ty} st={st} top={tip.top} right={tip.right} /> : null}
    </div>
  );
}

// The full-record hover card. Fixed-position (escapes the rail's overflow clip), shows the UNCLAMPED
// description + every populated field, so the tiny tile never hides information.
function TestHoverCard({
  t,
  ty,
  st,
  top,
  right,
}: {
  t: StoryTest;
  ty: string;
  st: { dot: string; fg: string; label: string };
  top: number;
  right: number;
}) {
  const field = (label: string, value?: string) =>
    value ? (
      <div style={{ display: "flex", gap: 6 }}>
        <span style={{ flex: "0 0 auto", width: 58, color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: "0.04em", fontSize: "0.56rem" }}>{label}</span>
        <span style={{ color: "var(--text-body)", fontFamily: font.mono, fontSize: "0.62rem", wordBreak: "break-all" }}>{value}</span>
      </div>
    ) : null;
  return (
    <div
      role="tooltip"
      style={{
        position: "fixed",
        top,
        right,
        width: 300,
        zIndex: 90,
        background: "var(--surface-card)",
        border: "1px solid var(--border-strong)",
        borderRadius: radius.panel,
        boxShadow: "0 12px 36px rgba(0,0,0,0.4)",
        padding: "10px 12px",
        display: "flex",
        flexDirection: "column",
        gap: 7,
        pointerEvents: "none",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <span aria-hidden style={{ width: 9, height: 9, borderRadius: "50%", background: st.dot, flex: "0 0 auto" }} />
        <span style={{ fontFamily: font.mono, fontSize: "0.78rem", fontWeight: 700, color: "var(--text-strong)" }}>{t.id}</span>
        <TypePill type={ty} />
        <span style={{ marginLeft: "auto", fontSize: "0.56rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.04em", color: st.fg }}>{st.label}</span>
      </div>
      <div style={{ fontSize: "0.72rem", color: "var(--text-body)", lineHeight: 1.45, textDecoration: STATUS_STYLE[t.status]?.strike ? "line-through" : undefined }}>
        {t.description}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 3, borderTop: "1px solid var(--border-default)", paddingTop: 6 }}>
        {field("Type", ty)}
        {field("AC", t.ac_id)}
        {field("Invariant", t.invariant_id)}
        {field("NFR", t.nfr_id)}
        {field("File", t.scenario_file)}
        {field("Kind", t.kind)}
      </div>
    </div>
  );
}

export function TestBubbles({
  items,
  onSelect,
  selectedId,
}: {
  items: StoryTest[];
  onSelect?: (id: string) => void;
  selectedId?: string | null;
}) {
  if (items.length === 0) {
    return <div style={{ fontSize: "0.78rem", color: "var(--text-faint)" }}>No tests authored for this story yet.</div>;
  }
  const s = summarizeTests(items);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <span style={{ fontSize: "0.8rem", fontWeight: 700, color: "var(--text-strong)", fontVariantNumeric: "tabular-nums" }}>
          {s.passing}/{s.total} passing <span style={{ color: "var(--text-faint)", fontWeight: 500 }}>({s.pct}%)</span>
          {/* Superseded tests are counted apart from passing/total so the fraction isn't read as "failing":
              a struck test no longer counts, it is just recorded history of the story's build. */}
          {s.superseded > 0 ? (
            <span style={{ color: "var(--text-faint)", fontWeight: 500, textDecoration: "line-through" }}> · {s.superseded} superseded</span>
          ) : null}
        </span>
        <Legend by={s.by} />
      </div>
      {/* Auto-fill wider columns (min 150px) instead of a fixed 3-up: on the ~360px rail that is 2
          roomier tiles rather than 3 cramped ones, so the top row reads without crushing. */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 8 }}>
        {items.map((t) => (
          <Bubble key={t.id} t={t} onSelect={onSelect} selected={selectedId === t.id} />
        ))}
      </div>
    </div>
  );
}

// The fetching overlay. Opens over the board (above the drill-down drawer), loads the story's
// test-list from /api/story-tests, and closes on ✕ / backdrop click / Escape.
export function StoryTestsLightbox({
  feature,
  story,
  lane,
  liveFeature,
  viewedIsLive,
  featureShipped,
  mode,
  atLive,
  atEventIndex,
  timeline,
  lineAt,
  state,
  selectedTestId,
  onSelectTest,
  onClose,
}: {
  feature: string;
  story: string;
  // When this story's feature is a parallel LANE, its authored tests live in the lane's mirrored
  // corpus, not the main project – pass the lane feature id so /api/story-tests reads from there.
  lane?: string | null;
  // The live run's feature (the ONE run position) + whether the viewed story IS the live one. When
  // it is NOT (pinned / scrubbed / a past feature), the branch chip + live pass/fail are the LIVE
  // run's, not this story's, so they are rendered under a hard LIVE label.
  liveFeature: string | null;
  viewedIsLive: boolean;
  // Has the viewed story's FEATURE shipped as of the playhead? When true the story is DONE — the panel
  // reads as shipped (survivors green, superseded tests struck) rather than a mid-build red/pending.
  featureShipped: boolean;
  mode: string | null;
  // The selected test is LIFTED to the page: clicking a bubble selects it here, and the table
  // capture for that test renders in the bottom dock (not an overlay panel inside this rail).
  selectedTestId: string | null;
  onSelectTest: (id: string | null) => void;
  // Timeline position: at the live edge the on-disk (HEAD) status is authoritative; for an actively-
  // building story scrubbed back, the per-test progression comes from the recorded `test.result` trail
  // folded as-of the LINE playhead, defaulting un-reached tests to "pending". A SHIPPED story ignores
  // the trail entirely (it has capture gaps) and trusts the authoritative per-story list.
  atLive: boolean;
  atEventIndex: number;
  // The agent-step timeline + the line playhead. Each test's status-TRANSITION is a `test` line in the
  // stream (placed in the turn it ran), so a bubble lights by LINE position — reveal a test's line and
  // it flips. Scrubbing forward lights tests one at a time in pass order, finer than any cycle event
  // and immune to the burst-collapse that wall-clock interpolation suffered.
  timeline: ActivityTimeline | null;
  lineAt: number;
  state: DashboardState;
  onClose: () => void;
}) {
  const [items, setItems] = useState<StoryTest[] | null>(null);
  // The REAL supersession set for this story — the test ids the Navigator flagged superseded (from
  // /api/story-tests, read off `superseded-tests.json` / `regression-assessment.json{superseded:true}`).
  // Empty unless a run actually superseded tests; never inferred from the test.result trail.
  const [supersededIds, setSupersededIds] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  // The Lakebase branch the tests run on + a console deep-link (header chip). Polled at the live
  // edge so it tracks the per-cycle experiment branch as the drive cuts/merges.
  const [branch, setBranch] = useState<{ branch: string; consoleUrl: string } | null>(null);
  // `selectedTestId` is a PROP now (lifted to the page): clicking a bubble selects the test whose
  // table capture renders in the bottom dock.

  useEffect(() => {
    let alive = true;
    setItems(null);
    setError(null);
    const q = new URLSearchParams({ feature, story });
    if (mode) q.set("mode", mode);
    if (lane) q.set("lane", lane);
    const poll = () => {
      fetch(`/api/story-tests?${q.toString()}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((d: { items?: StoryTest[]; superseded?: string[]; error?: string }) => {
          if (!alive) return;
          if (d.error) setError(d.error);
          else {
            setItems(d.items ?? []);
            setSupersededIds(new Set(d.superseded ?? []));
          }
        })
        .catch((e) => {
          if (alive) setError(e instanceof Error ? e.message : String(e));
        });
    };
    poll();
    // POLL at the LIVE edge. The per-story test-list is written mid-design (around the navigator step),
    // OFTEN AFTER the operator has already opened the story — a one-shot fetch then shows "No tests
    // authored for this story yet" until a rewind forces a re-read (the live-doesn't-reflect-disk defect).
    // Re-fetching on the 2s cadence (matching the StoryTables panel) surfaces newly-authored tests live.
    // A scrubbed playhead (atLive false) is a static moment — read once, no poll.
    const h = atLive ? setInterval(poll, 2000) : null;
    return () => {
      alive = false;
      if (h) clearInterval(h);
    };
  }, [feature, story, mode, atLive, lane]);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      fetch("/api/project-branch")
        .then((r) => r.json())
        .then((d: { available?: boolean; branch?: string; consoleUrl?: string }) => {
          if (alive) setBranch(d.available && d.branch ? { branch: d.branch, consoleUrl: d.consoleUrl ?? "" } : null);
        })
        .catch(() => {
          /* chip is best-effort */
        });
    };
    poll();
    // Only keep polling at the live edge (the branch can change as experiments cut/merge).
    const h = atLive ? setInterval(poll, 2000) : null;
    return () => {
      alive = false;
      if (h) clearInterval(h);
    };
  }, [atLive]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Per-test progression from the recorded trail, AS-OF the LINE playhead, scoped to THIS feature+story
  // (ids recur per story). Used ONLY for an actively-building story's red→green reveal; a shipped story
  // trusts the authoritative list and supersession comes only from `supersededIds`. See
  // `resolveTestDisplayStatus`.
  const trail = testTailForStory(timeline?.lines ?? [], lineAt, feature, story);
  const haveTestLines = (timeline?.lines ?? []).some((l) => l.kind === "test");
  const currentTestId = selectedTestId;

  // The rail is a FIXED-WIDTH right-edge column of test bubbles only — the table capture for the
  // selected test renders in the bottom dock, so the rail no longer extends wide for a table panel.
  // Matches the left Backlog/planning/status pane's width so the two side columns read as a pair.
  const LIST_W = 360;

  return (
    <div
      role="dialog"
      aria-label={`${feature} ${story} tests`}
      style={{
        // A RIGHT-edge test-list pane that is a FLEX SIBLING of the board (not a fixed overlay), so
        // opening it SHARES horizontal space — the board narrows rather than being covered, exactly
        // like the old event-log pane did. Bubbles ONLY — the table capture for a selected test
        // renders in the bottom dock. Scrubbing keeps it open (watch the bubbles relight). Close via
        // ✕ or Escape. Stretches to the board's height; its own body scrolls.
        flex: "none",
        alignSelf: "stretch",
        width: LIST_W,
        minWidth: 0,
        marginLeft: 16,
        background: "var(--surface-panel)",
        border: "1px solid var(--border-default)",
        borderRadius: radius.panel,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
      }}
    >
      {/* LEFT column: the test list (bubbles) + branch chip + driver activity. FIXED width so opening
          the table panel never resizes it. */}
      <div style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: "auto", padding: 20, display: "flex", flexDirection: "column", gap: 14 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
          <span style={{ fontFamily: font.mono, fontSize: "0.9rem", fontWeight: 700, color: "var(--text-strong)" }}>
            {feature} · {story}
          </span>
          <span style={{ fontSize: "0.72rem", color: "var(--text-faint)", textTransform: "uppercase", letterSpacing: "0.05em" }}>tests</span>
          {/* Shipped stories read as DONE: a chip states it outright so the panel is never mistaken for a
              mid-build view (where reds/pending would mean "still failing/upcoming" rather than history). */}
          {featureShipped ? (
            <span
              title="This story's feature shipped as of the playhead — its tests are history, not a live run."
              style={{ fontSize: "0.56rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em", color: "var(--status-good-text)", background: "var(--status-good-tint)", border: "1px solid var(--status-good)", borderRadius: radius.chip, padding: "1px 7px" }}
            >
              ✓ shipped
            </span>
          ) : null}
          <button
            onClick={onClose}
            aria-label="Close"
            title="Close (Esc)"
            style={{
              marginLeft: "auto",
              border: "1px solid var(--border-default)",
              background: "var(--surface-card)",
              color: "var(--text-muted)",
              borderRadius: radius.chip,
              padding: "2px 9px",
              fontSize: "0.8rem",
              cursor: "pointer",
            }}
          >
            ✕
          </button>
        </div>
        {branch ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.72rem", color: "var(--text-muted)" }}>
            <span aria-hidden>⎇</span>
            <span
              style={{
                textTransform: "uppercase",
                letterSpacing: "0.05em",
                fontSize: "0.58rem",
                // The branch chip is a LIVE/current-branch fact. When the viewed story is NOT the live
                // one (pinned/scrubbed/past), hard-label it as the LIVE run's + name the live feature,
                // so it is never read as THIS story's branch.
                color: viewedIsLive ? "var(--text-faint)" : "var(--status-play)",
                fontWeight: viewedIsLive ? 400 : 700,
              }}
            >
              {branchChipLabel(viewedIsLive, liveFeature)}
            </span>
            {branch.consoleUrl ? (
              <a
                href={branch.consoleUrl}
                target="_blank"
                rel="noreferrer"
                title="Open this branch in the Lakebase console"
                style={{ fontFamily: font.mono, fontWeight: 700, color: "var(--status-play)", textDecoration: "none" }}
              >
                {branch.branch} ↗
              </a>
            ) : (
              <span style={{ fontFamily: font.mono, fontWeight: 700, color: "var(--text-strong)" }}>{branch.branch}</span>
            )}
          </div>
        ) : null}
        {!atLive ? (
          <div style={{ fontSize: "0.68rem", color: "var(--status-play)", display: "flex", alignItems: "center", gap: 6 }}>
            <span aria-hidden>⏮</span> status as of event #{atEventIndex} — scrubbed back from the recorded trail
          </div>
        ) : null}
        {error ? (
          <div style={{ fontSize: "0.78rem", color: "var(--status-critical-text)" }}>Couldn&apos;t load tests: {error}</div>
        ) : items === null ? (
          <div style={{ fontSize: "0.78rem", color: "var(--text-faint)" }}>Loading tests…</div>
        ) : (
          // Status per test from AUTHORITATIVE signals (never inferred from the lossy trail): the real
          // supersession set wins (dim+strike), then a shipped story trusts the per-story list, else an
          // actively-building story reveals the recorded red→green progression by line. See
          // `resolveTestDisplayStatus`.
          <TestBubbles
            items={items.map((t) => ({
              ...t,
              status: resolveTestDisplayStatus({ test: t, supersededIds, featureShipped, trail, haveTestLines, atLive }),
            }))}
            onSelect={(id) => onSelectTest(currentTestId === id ? null : id)}
            selectedId={currentTestId}
          />
        )}
      </div>
      {/* The table capture for the selected test is NO LONGER here — it renders in the bottom dock
          (see <ActivityDock/>), so this rail stays a compact bubble column beside the live view. */}
    </div>
  );
}

interface TableData {
  name: string;
  columns: { name: string; type?: string; nullable?: boolean; description?: string }[];
  changes: { kind?: string; detail?: string }[];
  rows: Record<string, unknown>[];
  /** Parallel to `rows`: the T# that drove each row into this state (route attributeRows). */
  rowDrivers?: (string | null)[];
  /** Precise per-test interactions (app/consort_capture.py): exactly the rows THIS test read/wrote. */
  retrieved?: Record<string, unknown>[];
  stored?: Record<string, unknown>[];
  rowCount: number | null;
  capturedAt: string | null;
  isolated: boolean;
}

function fmtCell(v: unknown): string {
  if (v === null || v === undefined) return "·";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// The tables the story touches + their contents AS OF A TEST — a PURE READER of /api/story-tables
// (the corpus; the backend records each test's rows keyed by test_id). It follows `testId` (the
// running test at the live edge, or a pinned click); at the live edge it polls so the rows appear
// as the backend captures them. A `component` (Vitest) test never hits the DB, so it shows "no DB
// interaction" instead of tables.
export function StoryTables({
  feature,
  story,
  lane,
  atLive,
  atTs,
  testId,
  reached = true,
  idToType = {},
  pinned,
}: {
  feature: string;
  story: string;
  // Parallel LANE feature id (or null): routes /api/story-tables to the lane's mirrored captures.
  lane?: string | null;
  atLive: boolean;
  // The playhead's ISO timestamp when scrubbed back (empty at the live edge). Passed to the route so
  // the tables/records are SCRUBBER-FAITHFUL: a test's rows appear only once the playhead reaches when
  // it ran — not at an earlier position (the stale-at-HEAD bug: a test showed records before it ran).
  atTs: string;
  testId: string | null;
  // Has the scrubber reached this test's step yet? The `atTs` timestamp alone can't gate a verify
  // burst (every test shares ~one wall-clock instant, so the first pass unlocks them all), so the
  // page gates on the test's OWN line being revealed — the same line model that lights the bubble.
  // false → show the "hasn't run yet" note and do NOT fetch, so the table stays empty until its step.
  reached?: boolean;
  idToType?: Record<string, string>; // test id → kind, for the "drove" pill colour; optional (dock omits it)
  pinned: boolean;
}) {
  const [tables, setTables] = useState<TableData[] | null>(null);
  useEffect(() => {
    if (!testId || !reached) {
      setTables(null);
      return;
    }
    let alive = true;
    const poll = () => {
      const q = new URLSearchParams({ feature, story, testId });
      if (atTs) q.set("at", atTs);
      if (lane) q.set("lane", lane);
      fetch(`/api/story-tables?${q.toString()}`)
        .then((r) => r.json())
        .then((d: { available?: boolean; tables?: TableData[] }) => {
          if (alive) setTables(d.available && d.tables ? d.tables : []);
        })
        .catch(() => {
          /* best-effort */
        });
    };
    poll();
    const h = atLive ? setInterval(poll, 2000) : null;
    return () => {
      alive = false;
      if (h) clearInterval(h);
    };
  }, [feature, story, testId, atLive, atTs, reached, lane]);

  // The right panel always shows SOMETHING: a prompt when no test is current (nothing running, none
  // pinned), so the panel reads as "pick a test" rather than an empty void.
  if (!testId) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <span style={{ fontSize: "0.66rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", color: "var(--text-faint)" }}>
          table state
        </span>
        <span style={{ fontSize: "0.72rem", color: "var(--text-faint)", lineHeight: 1.5 }}>
          Click a test on the left (or wait for one to run) to see the tables as that test left them.
        </span>
      </div>
    );
  }

  const header = (
    <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
      <span style={{ fontSize: "0.66rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", color: "var(--text-faint)" }}>
        tables as of
      </span>
      <span style={{ fontFamily: font.mono, fontSize: "0.72rem", fontWeight: 700, color: "var(--status-play)" }}>{testId}</span>
      {pinned ? <span style={{ fontSize: "0.56rem", color: "var(--text-faint)" }}>📌 pinned — click again to unpin</span> : null}
    </div>
  );

  // Component (Vitest) tests are NOT special-cased away: the real-backend harness (no mocks) means a
  // component test's `/api` calls hit the live service against the paired-branch DB, and the Vitest
  // reporter captures that table state (captureTablesFromRoute) keyed by the test_id — exactly like
  // pytest/Playwright. So they flow through the same path and show their captured tables.
  // Empty = this test has no captured table state AS OF the playhead: it hasn't run yet at this
  // position (scrub forward), it makes no DB calls (a pure component test), or nothing is authored
  // yet. Render an explicit note — NEVER return null, which leaves the pulled-out panel an empty
  // `--surface-page` slab (reads as a black overlay in the dark theme).
  if (!tables || tables.length === 0) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10, borderTop: "1px solid var(--border-default)", paddingTop: 12 }}>
        {header}
        <span style={{ fontSize: "0.72rem", color: "var(--text-faint)", fontStyle: "italic", lineHeight: 1.5 }}>
          Nothing captured as of this point — this test hasn&apos;t run yet at the playhead (scrub forward), or it makes no database calls.
        </span>
      </div>
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, borderTop: "1px solid var(--border-default)", paddingTop: 12 }}>
      {header}
      {tables.map((t) => (
        <TableCard key={`${t.name}-${testId}`} t={t} idToType={idToType} testId={testId} />
      ))}
    </div>
  );
}

const TH: CSSProperties = { textAlign: "left", padding: "2px 10px 4px 0", color: "var(--text-faint)", borderBottom: "1px solid var(--border-default)", whiteSpace: "nowrap" };
const TD: CSSProperties = { padding: "2px 10px 2px 0", color: "var(--text-body)", whiteSpace: "nowrap", maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis" };

// A compact rows-over-columns table with an optional leading cell (e.g. the "drove" pill).
function MiniTable({
  cols,
  rows,
  leadHeader,
  leadCell,
}: {
  cols: string[];
  rows: Record<string, unknown>[];
  leadHeader?: string;
  leadCell?: (r: Record<string, unknown>, i: number) => ReactNode;
}) {
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ borderCollapse: "collapse", fontSize: "0.62rem", fontFamily: font.mono, width: "100%" }}>
        <thead>
          <tr>
            {leadCell ? <th style={TH}>{leadHeader ?? ""}</th> : null}
            {cols.map((c) => (
              <th key={c} style={TH}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, 50).map((r, ri) => (
            <tr key={ri}>
              {leadCell ? <td style={{ padding: "2px 10px 2px 0", whiteSpace: "nowrap" }}>{leadCell(r, ri)}</td> : null}
              {cols.map((c) => (
                <td key={c} style={TD}>
                  {fmtCell(r[c])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function drovePill(driver: string | null, idToType: Record<string, string>): ReactNode {
  if (!driver) return null;
  const pc = TYPE_PILL[idToType[driver] ?? "client"] ?? TYPE_PILL.client;
  return (
    <span
      title={`row driven by ${driver}`}
      style={{ display: "inline-block", fontFamily: font.mono, fontSize: "0.5rem", fontWeight: 700, letterSpacing: "0.04em", padding: "1px 5px", borderRadius: radius.chip, color: pc.fg, background: pc.bg }}
    >
      {driver}
    </span>
  );
}

function TableCard({ t, idToType, testId }: { t: TableData; idToType: Record<string, string>; testId: string }) {
  const cols = t.columns.map((c) => c.name);
  // RETRIEVED = the interaction READ capture (ORM `load` → the table-shaped rows this test read).
  const retrieved = t.retrieved ?? [];
  const pairs = t.rows.map((r, i) => ({ r, driver: t.rowDrivers?.[i] ?? null }));
  // STORED/CHANGED = the whole-table snapshot rows ATTRIBUTED to this test. A row's value first appears
  // in the snapshot of the test that produced OR changed it (the key is the full row), so a row this test
  // UPDATED lands here with its new value. This is the table-shaped source of "what this test wrote",
  // independent of the per-write interaction capture: a parameterized UPDATE's bound params
  // (`quantity_1`, `sku_1`, …) are NOT the row, so rendering `t.stored` showed blank cells. The snapshot
  // attribution is always the real row – covers INSERT and UPDATE, every test kind.
  const changed = pairs.filter((p) => p.driver === testId).map((p) => p.r);
  const filteredCount = changed.length + retrieved.length;
  // Default opens FILTERED to this test; flip to "all rows" for the whole snapshot.
  const [showAll, setShowAll] = useState(false);

  const toggleBtn = (lbl: string, active: boolean, on: () => void) => (
    <button
      onClick={on}
      aria-pressed={active}
      style={{ border: `1px solid ${active ? "var(--status-play)" : "var(--border-default)"}`, background: active ? "var(--surface-inset)" : "transparent", color: active ? "var(--text-strong)" : "var(--text-faint)", borderRadius: radius.chip, padding: "1px 8px", fontSize: "0.56rem", fontWeight: 700, cursor: "pointer" }}
    >
      {lbl}
    </button>
  );
  const groupHdr = (txt: string, tone: string) => (
    <div style={{ fontSize: "0.56rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.05em", color: tone }}>{txt}</div>
  );

  const nothingToShow = t.rows.length === 0;

  return (
    <div style={{ border: "1px solid var(--border-default)", borderRadius: radius.panel, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontFamily: font.mono, fontWeight: 700, fontSize: "0.8rem", color: "var(--text-strong)" }}>{t.name}</span>
        {t.rowCount != null ? (
          <span style={{ fontSize: "0.62rem", color: "var(--text-faint)", fontVariantNumeric: "tabular-nums" }}>
            {t.rowCount} row{t.rowCount === 1 ? "" : "s"}
          </span>
        ) : null}
        {t.changes.map((c, i) => (
          <span key={i} title={c.detail} style={{ fontSize: "0.58rem", color: "var(--text-faint)" }}>
            · {c.kind}
          </span>
        ))}
        {t.isolated ? (
          <span
            title="This test runs on its OWN isolated ephemeral branch and drops/recreates the table (migration round-trip), so these rows are from that branch, not the feature branch."
            style={{ fontSize: "0.56rem", color: "var(--status-warning-text)", fontWeight: 700 }}
          >
            · isolated branch (migration round-trip)
          </span>
        ) : null}
      </div>
      {nothingToShow ? (
        <span style={{ fontSize: "0.66rem", color: "var(--text-faint)" }}>No rows for this table as of this test.</span>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {toggleBtn(`filter by ${testId} (${filteredCount})`, !showAll, () => setShowAll(false))}
            {toggleBtn(`all rows (${pairs.length})`, showAll, () => setShowAll(true))}
          </div>
          {showAll ? (
            <MiniTable cols={cols} rows={t.rows} leadHeader="drove" leadCell={(_, i) => drovePill(t.rowDrivers?.[i] ?? null, idToType)} />
          ) : filteredCount > 0 ? (
            // Both sections ALWAYS render (consistent layout), each with its count; an empty one shows
            // "none" rather than vanishing, so changed/retrieved sit in the same place across tests.
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {([
                { title: "stored", tone: "var(--status-good-text)", rows: changed },
                { title: "retrieved", tone: "var(--status-play)", rows: retrieved },
              ] as const).map(({ title, tone, rows }) => (
                <div key={title} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  {groupHdr(`${title} · ${rows.length}`, tone)}
                  {rows.length > 0 ? (
                    <MiniTable cols={cols} rows={rows} />
                  ) : (
                    <span style={{ fontSize: "0.62rem", color: "var(--text-faint)", fontStyle: "italic" }}>none</span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <span style={{ fontSize: "0.66rem", color: "var(--text-faint)", lineHeight: 1.5 }}>
              {testId} neither changed nor read any rows in this table. Switch to “all rows” to see the table state.
            </span>
          )}
        </>
      )}
    </div>
  );
}
