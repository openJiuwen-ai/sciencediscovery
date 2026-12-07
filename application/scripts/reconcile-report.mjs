#!/usr/bin/env node
// reconcile-report.mjs — compare a REAL user install against a reference run.
//
// WHY THIS EXISTS
//   The perf gate judges one machine against perf-budget.json. This is a
//   different question: given a run captured on a user's own machine and a
//   reference run captured here, do the two agree on the ARITHMETIC?
//
//   That distinction is the whole point. Absolute milliseconds differ between
//   machines and always will (different disks, different AV, different CPU) —
//   a difference there is not a defect. But the first-chat ledger has an
//   identity that must hold everywhere:
//
//       sum(parts) === window        (residual === 0)
//
//   If that identity holds on both runs, the measurement means the same thing
//   on both machines even when the numbers differ. If it holds on one and not
//   the other, the parser or the app is reading the same log shape two ways
//   and at least one of the readings is wrong.
//
//   So this tool reports three things, in increasing order of severity:
//     1. per-part absolute deltas      — expected to be non-zero; context only
//     2. which parts dominate the gap  — where the machine differs, for the record
//     3. IDENTITY AGREEMENT            — the actual verdict (must match)
//
// Usage:
//   node scripts/reconcile-report.mjs <reference-log> <user-log> [--json]
//
// Both logs are FOLDED judge logs (shell.log + api.log concatenated in wall-
// clock order — see perf-smoke-mac.sh's append_api_log_delta). Pass the same
// kind of artifact for both sides or the comparison is between two things that
// are not the same thing.
//
// Exit code:
//   0  both runs produce a complete ledger and both reconcile to residual 0
//   1  identity disagreement (one reconciles, the other does not) — a real finding
//   2  usage error, or either log has no first-chat session at all
//   3  both incomplete/inconclusive — nothing to compare, must not read as green
//
// Pure reading: never mutates either log, never writes a budget.
import { readFileSync } from "node:fs";
import { parsePerfTimeline, splitSessions, firstChatAccounting } from "./lib/parse-perf-timeline.mjs";

function usage() {
  console.log("usage: node scripts/reconcile-report.mjs <reference-log> <user-log> [--json]");
}

const argv = process.argv.slice(2);
const jsonOut = argv.includes("--json");
const positional = argv.filter((a) => !a.startsWith("--"));
if (positional.length !== 2) {
  console.error("reconcile-report: need exactly two log paths (reference, user)");
  usage();
  process.exit(2);
}
const [refPath, userPath] = positional;

/** Fold a judge log into its first-chat ledger, or explain why it has none. */
function ledgerOf(label, path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    console.error(`reconcile-report: cannot read ${label} log ${path}: ${e.message}`);
    process.exit(2);
  }
  const sessions = splitSessions(parsePerfTimeline(text));
  // A first-chat session is the one that saw the window open. Later (warm)
  // sessions repeat some of the same components, so picking "the session with
  // the most rows" would sometimes pick the warm one; the window's own start
  // event is the unambiguous key.
  const withWindow = sessions
    .map((s, i) => ({ session: s, index: i }))
    .filter(({ session }) =>
      session.some((e) => e.domain === "api" && e.event === "run-enqueue-enter"));
  if (withWindow.length === 0) {
    return { label, path, accounting: null, reason: "no first-chat session (no run-enqueue-enter)" };
  }
  // More than one first-chat session is possible (two launches folded into one
  // log). Compare the FIRST — it is the one a cold install produces, which is
  // the run the user was asked to reproduce.
  const first = withWindow[0];
  return {
    label,
    path,
    sessionIndex: first.index,
    sessionCount: withWindow.length,
    accounting: firstChatAccounting(first.session),
  };
}

const fmt = (ms) => (typeof ms === "number" ? `${ms}ms` : "—");
// residual is null on an incomplete ledger, so it needs the same guard as the
// parts — "nullms" printed in a verdict line is exactly the kind of
// looks-measured-means-nothing output this whole change exists to remove.
const fmtResidual = (ms) => (typeof ms === "number" ? `${ms}ms` : "—");
const ref = ledgerOf("reference", refPath);
const usr = ledgerOf("user", userPath);

for (const side of [ref, usr]) {
  if (!side.accounting) {
    console.error(`reconcile-report: ${side.label} log has ${side.reason}`);
    process.exit(2);
  }
}

const a = ref.accounting;
const b = usr.accounting;

// The identity is only meaningful when both ledgers are complete. An
// incomplete ledger carries null totals by design (a partial sum is never
// published as a total), so comparing nulls would be a comparison of nothing.
const comparable = a.complete && b.complete;

// Align parts by key. Both sides run the same partition table, so a key
// present on one side and absent on the other is itself a finding (a version
// mismatch between the two builds, or a truncated log).
const keys = [];
for (const p of [...a.parts, ...b.parts]) if (!keys.includes(p.key)) keys.push(p.key);
const partRows = keys.map((key) => {
  const ra = a.parts.find((p) => p.key === key);
  const rb = b.parts.find((p) => p.key === key);
  const kind = (ra ?? rb)?.kind ?? "?";
  const da = ra?.ms ?? null;
  const db = rb?.ms ?? null;
  return {
    key,
    kind,
    referenceMs: da,
    userMs: db,
    deltaMs: typeof da === "number" && typeof db === "number" ? db - da : null,
  };
});

// The dominant gap is context, not a verdict: it answers "if the user's run is
// slower, WHERE did the extra time go" so the answer is a named part instead
// of a shrug. Only parts measured on both sides can participate.
const gapCandidates = partRows.filter((r) => typeof r.deltaMs === "number");
const dominant = gapCandidates.length
  ? gapCandidates.reduce((m, r) => (Math.abs(r.deltaMs) > Math.abs(m.deltaMs) ? r : m))
  : null;

const identityAgrees = comparable
  ? a.residualMs === 0 && b.residualMs === 0
  : null;

function ratio(referenceMs, userMs) {
  if (typeof referenceMs !== "number" || typeof userMs !== "number" || referenceMs === 0) return null;
  return Number((userMs / referenceMs).toFixed(3));
}

const report = {
  generatedAt: new Date().toISOString(),
  reference: {
    log: ref.path,
    sessionIndex: ref.sessionIndex,
    sessionsWithWindow: ref.sessionCount,
    windowMs: a.windowMs,
    sumMs: a.sumMs,
    residualMs: a.residualMs,
    complete: a.complete,
    missing: a.missing,
  },
  user: {
    log: usr.path,
    sessionIndex: usr.sessionIndex,
    sessionsWithWindow: usr.sessionCount,
    windowMs: b.windowMs,
    sumMs: b.sumMs,
    residualMs: b.residualMs,
    complete: b.complete,
    missing: b.missing,
  },
  identityAgrees,
  windowRatio: ratio(a.windowMs, b.windowMs),
  parts: partRows,
  dominantGap: dominant,
  nested: {
    reference: a.nested,
    user: b.nested,
  },
};

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const p = (s) => console.log(s);
  p("first-chat ledger: real install vs reference");
  p("");
  p(`  reference  ${ref.path}`);
  p(`             window ${fmt(a.windowMs)} = parts ${fmt(a.sumMs)} (residual ${fmtResidual(a.residualMs)}, complete=${a.complete})`);
  p(`  user       ${usr.path}`);
  p(`             window ${fmt(b.windowMs)} = parts ${fmt(b.sumMs)} (residual ${fmtResidual(b.residualMs)}, complete=${b.complete})`);
  if (report.windowRatio !== null) p(`  window ratio  ${report.windowRatio}x  (user / reference — machine speed, not a defect)`);
  p("");
  p("  part                          kind      reference      user       delta");
  for (const r of partRows) {
    const pad = (s, n) => String(s).padEnd(n);
    const num = (v) => (typeof v === "number" ? `${v}ms`.padStart(9) : "—".padStart(9));
    const d = typeof r.deltaMs === "number" ? `${r.deltaMs > 0 ? "+" : ""}${r.deltaMs}ms`.padStart(10) : "—".padStart(10);
    p(`  ${pad(r.key, 28)}  ${pad(r.kind, 8)}  ${num(r.referenceMs)}  ${num(r.userMs)}  ${d}`);
  }
  p("");
  if (dominant) {
    p(`  largest gap   ${dominant.key} (${dominant.deltaMs > 0 ? "+" : ""}${dominant.deltaMs}ms) — where the two machines differ`);
  }
  p(`  nested detail (never summed): reference ${a.nested.filter((n) => typeof n.ms === "number").length}/${a.nested.length} measured, user ${b.nested.filter((n) => typeof n.ms === "number").length}/${b.nested.length}`);
  p("");
  if (identityAgrees === null) {
    p("  VERDICT  inconclusive — at least one ledger is incomplete, so there is no identity to compare");
  } else if (identityAgrees) {
    p("  VERDICT  agree — both runs reconcile to residual 0 (sum of parts equals the window on each)");
  } else {
    p(`  VERDICT  DISAGREE — reference residual ${fmtResidual(a.residualMs)}, user residual ${fmtResidual(b.residualMs)}`);
  }
}

process.exit(
  !comparable ? 3 : identityAgrees ? 0 : 1,
);
