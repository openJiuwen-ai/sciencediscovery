// Pins the shared artifact-name table — the ONE place the perf chain knows what
// each metric's file is called, for every reader and writer in four languages.
//
// WHY THIS SUITE EXISTS
// ---------------------
// The table was added to stop seven scripts hard-coding their own file name,
// and it is the reason a reader can find a metric whichever platform wrote it.
// That property is invisible when it holds: a dir of linux artifacts read on a
// mac laptop simply works, and a chain written by a win job is found by the
// mac job that follows it. So the cases below are the ones that break when the
// table stops being the single source:
//
//   1. platform tags — every platform a writer can run on is enumerable
//   2. writer       — the tag comes from the host, and SD_PERF_MACHINE only
//                     answers when the host cannot
//   3. read order   — new name before legacy, and EVERY platform tried
//   4. the D3 shape — Linux's ⑤ carries `sessions`, not this module's `rows`
//   5. the F6 gate  — a leftover legacy document never serves its stale rows
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

// pathToFileURL: import() takes a URL, and a bare `D:\...` path is not one on
// Windows, so the module would fail before its first case ran.
const moduleUrl = (f) => pathToFileURL(join(here, "scripts", "lib", f)).href;
const {
  PLATFORM_TAGS, METRIC_IDS, metricFileName, writerPlatform, readCandidates,
  readMetricDoc, readSessionsView, PROMPT_SIZE_COMPONENT, PROMPT_SIZE_PARTS, promptSizeRows,
} = await import(moduleUrl("perf-metrics-files.mjs"));

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "perf-metrics-files."));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- 1. platform tags ---------------------------------------------------------
test("every platform a writer can run on is a known tag", () => {
  // linux is the one that was added late: main's binary job writes
  // `perf-<id>-linux.json`, and a table that knows only win/mac makes every
  // one of those files invisible to every reader — a gate that measured
  // something reports as a gate that never ran.
  assert.deepEqual(PLATFORM_TAGS, ["win", "mac", "linux"]);
});

test("metricFileName rejects a platform it cannot place", () => {
  // Refusing is the point: a guessed tag writes a file no reader looks for,
  // which is the silent "measured nothing" this table exists to prevent.
  assert.throws(() => metricFileName("1-installer-size", "solaris"), /unknown platform/);
  assert.throws(() => metricFileName("not-a-metric", "win"), /unknown metric id/);
});

test("the file name is derived from the id, so the two can never drift", () => {
  for (const id of METRIC_IDS) {
    for (const p of PLATFORM_TAGS) {
      assert.equal(metricFileName(id, p), `perf-${id}-${p}.json`);
    }
  }
});

// --- 2. the writer's platform -------------------------------------------------
/** Call writerPlatform as if it ran on `host`, whatever this machine is. */
function asHost(host, env) {
  const saved = process.platform;
  Object.defineProperty(process, "platform", { value: host, configurable: true });
  try {
    return writerPlatform(env);
  } finally {
    Object.defineProperty(process, "platform", { value: saved, configurable: true });
  }
}

test("writerPlatform answers from the host, for every platform the chain runs on", () => {
  // process.platform is the authority, and it is asserted for ALL THREE hosts
  // rather than for whichever one this suite happens to run on: a suite that
  // derives its expectation from process.platform passes on a windows dev box
  // even after the linux branch is deleted, which is exactly the regression
  // that would crash the binary job's chain on ubuntu.
  assert.equal(asHost("win32", {}), "win");
  assert.equal(asHost("darwin", {}), "mac");
  assert.equal(asHost("linux", {}), "linux");

  // The env tag must NOT override a host that can answer — a file named `-mac`
  // written by a windows process would misstate where the measurement came from.
  assert.equal(asHost("win32", { SD_PERF_MACHINE: "macos-15-arm64" }), "win");
  assert.equal(asHost("darwin", { SD_PERF_MACHINE: "windows-latest-x64" }), "mac");
  assert.equal(asHost("linux", { SD_PERF_MACHINE: "macos-15-arm64" }), "linux");
});

test("writerPlatform falls back to SD_PERF_MACHINE only when the host cannot answer", () => {
  // A cross-platform driver knows which machine it collects for; the host
  // cannot. This is the one case the tag is allowed to decide.
  assert.equal(asHost("aix", { SD_PERF_MACHINE: "windows-latest-x64" }), "win");
  assert.equal(asHost("aix", { SD_PERF_MACHINE: "macos-15-arm64" }), "mac");
  assert.equal(asHost("aix", { SD_PERF_MACHINE: "linux-arm64" }), "linux");
  // Nothing to go on: refuse rather than write a file no reader can place.
  assert.throws(() => asHost("aix", { SD_PERF_MACHINE: "" }), /cannot tell which platform/);
  assert.throws(() => asHost("aix", { SD_PERF_MACHINE: "solaris-sparc" }), /cannot tell which platform/);
});

// --- 3. read order ------------------------------------------------------------
test("a reader tries every platform's new name before the legacy one", () => {
  // A dir downloaded on any machine can hold any platform's artifact, and a
  // NEW file is new regardless of who wrote it. The legacy name applies only
  // when no new file exists at all.
  const cands = readCandidates("1-installer-size");
  assert.deepEqual(cands, [
    "perf-1-installer-size-win.json",
    "perf-1-installer-size-mac.json",
    "perf-1-installer-size-linux.json",
    "size.json",
  ]);
});

test("readMetricDoc finds a metric written by another platform", (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "perf-1-installer-size-linux.json"), JSON.stringify({ kind: "size", rows: [] }));
  const hit = readMetricDoc(dir, "1-installer-size");
  assert.ok(hit, "a linux artifact must be readable from any host");
  assert.equal(hit.file, "perf-1-installer-size-linux.json");
  assert.equal(hit.legacy, false);
});

// --- 4. the D3 shape ----------------------------------------------------------
// Linux's api-only gate has no Electron shell session to slice at, so it groups
// by the chat window's own opening marker and files the D3 `sessions` array.
// The desktop gates file this module's flat `rows`. Both files are named
// `perf-5-first-chat-<plat>.json`, so a reader that knows one shape reports a
// measured ⑤ as 未运行.
test("a D3-shaped ⑤ under a new name is read, rows and ledger alike", (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "perf-5-first-chat-linux.json"), JSON.stringify({
    machine: "linux-x64",
    kind: "first-chat",
    sessions: [{
      kind: "first",
      rows: [
        { component: "run-enqueue", durationMs: 100, verdict: "ok", budget: 1000, sessionKind: "first" },
        { component: "first-chat-e2e", durationMs: 5000, verdict: "ok", budget: 180000, sessionKind: "first" },
      ],
      firstChat: { complete: true, windowMs: 5000, sumMs: 5000, residualMs: 0, parts: [], nested: [], missing: [] },
    }],
    accounting: { failed: [] },
    exitCode: 0,
  }));

  const view = readSessionsView(dir);
  assert.ok(view.doc, "the view must load");
  // The corrupt branch returns `{ parseError, path, kind: "corrupt" }`; the
  // success path returns `parseError: null`. Asserting the success shape is what
  // distinguishes "read fine" from "read a broken file and reported it".
  assert.equal(view.parseError, null);
  assert.equal(view.doc.parseError, undefined, "a readable document carries no parseError field");
  const rows = view.doc.sessions.flatMap((s) => s.rows);
  assert.equal(rows.length, 2, "both api rows must reach the renderer — a ⑤ with nine judged rows must not read as 0");
  assert.ok(rows.some((r) => r.component === "first-chat-e2e"), "the window row is ⑤'s own number");
  // The ledger is what lets the report reconcile the window against its parts;
  // dropping it makes the renderer print no accounting block at all.
  const owner = view.doc.sessions.find((s) => s.firstChat);
  assert.ok(owner, "the ledger must ride on the session that judged the chat");
  assert.equal(owner.firstChat.windowMs, 5000);
});

test("a D3-shaped ⑤ still carries its session kind onto every row", (t) => {
  // The two-strike key is machine/sessionKind/component. A row that lost its
  // sessionKind would key differently from the previous run's entry and the
  // second strike could never fire.
  const dir = tmp(t);
  writeFileSync(join(dir, "perf-5-first-chat-linux.json"), JSON.stringify({
    machine: "linux-x64",
    sessions: [{ kind: "warm", rows: [{ component: "run-enqueue", durationMs: 100, verdict: "ok" }] }],
    exitCode: 0,
  }));
  const view = readSessionsView(dir);
  const row = view.doc.sessions.flatMap((s) => s.rows)[0];
  assert.equal(row.sessionKind, "warm", "the session's own kind is stamped when the row carries none");
});

// --- 5. the F6 gate -----------------------------------------------------------
// `sessions.json` is the legacy name of ③④⑤ ALL THREE, and it carries a
// `sessions` array — so a D3 fallback that is not gated on a new-name hit
// resurrects the stale run's rows out of a leftover pre-rename file, which is
// exactly what the mixed-dir branch exists to prevent.
test("a leftover legacy ⑤ document never serves its rows next to a new-name file", (t) => {
  const dir = tmp(t);
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({
    machine: "old-run",
    sessions: [{
      kind: "first",
      rows: [{ component: "run-enqueue", durationMs: 999999, verdict: "ok", sessionKind: "first" }],
      firstChat: { complete: true, windowMs: 999999, sumMs: 999999, residualMs: 0 },
    }],
  }));
  writeFileSync(join(dir, "perf-3-cold-start-mac.json"), JSON.stringify({
    machine: "new-run",
    kind: "cold-start",
    rows: [{ component: "shell-boot", durationMs: 6167, verdict: "ok", sessionKind: "first" }],
  }));

  const view = readSessionsView(dir);
  const rows = view.doc.sessions.flatMap((s) => s.rows);
  assert.ok(rows.some((r) => r.durationMs === 6167), "the newer measurement must be served");
  assert.ok(!rows.some((r) => r.durationMs === 999999), "the stale legacy rows must not be resurrected");
  assert.ok(
    !view.doc.sessions.some((s) => s.firstChat && s.firstChat.windowMs === 999999),
    "the stale document's ledger belongs to the run that is not being reported",
  );
});

test("a purely pre-rename dir still reads its one legacy document whole", (t) => {
  // The other half of the same gate: the whole-document branch must SURVIVE
  // for a genuinely pre-rename dir, or the 14-day retention window breaks.
  const dir = tmp(t);
  const legacy = {
    machine: "old-run",
    sessions: [
      { kind: "first", rows: [{ component: "shell-boot", durationMs: 1111, verdict: "ok", sessionKind: "first" }] },
      { kind: "warm", rows: [{ component: "shell-boot", durationMs: 9999, verdict: "ok", sessionKind: "warm" }] },
    ],
  };
  writeFileSync(join(dir, "sessions.json"), JSON.stringify(legacy));
  const view = readSessionsView(dir);
  assert.equal(view.doc.machine, "old-run");
  assert.equal(view.doc.sessions.length, 2, "both sessions survive — a pre-rename pack still renders");
});

// --- [SD-PERF] 7th metric: prompt-size rows ----------------------------------
test("⑦ prompt-sizeRows: one headline row (chars) plus three breakdown rows that sum to it", () => {
  const rows = promptSizeRows({ chars: 4321, systemChars: 1234, historyChars: 2100, toolsChars: 987, messages: 3 });
  assert.equal(rows.length, 4, "headline + system/history/tools");
  const big = rows[0];
  assert.equal(big.component, PROMPT_SIZE_COMPONENT);
  assert.equal(big.durationMs, 4321, "durationMs carries the character count (same carrier as ①'s MB)");
  assert.equal(big.chars, 4321);
  assert.equal(big.systemChars, 1234);
  assert.equal(big.historyChars, 2100);
  assert.equal(big.toolsChars, 987);
  assert.equal(big.messages, 3);
  assert.equal(big.verdict, "observed", "phase 1 is observation only — no numeric line");
  assert.equal(big.budget, null, "no budget line");
  assert.match(big.note, /messages 3 条/);
  for (const r of rows) {
    assert.equal(r.verdict, "observed", `${r.component} is observation only`);
    assert.equal(r.budget, null, `${r.component} carries no budget`);
  }
  const parts = rows.slice(1);
  assert.deepEqual(parts.map((r) => r.component), PROMPT_SIZE_PARTS.map((p2) => p2.component));
  assert.deepEqual(parts.map((r) => r.durationMs), [1234, 2100, 987]);
  assert.equal(
    parts.reduce((n, r) => n + r.durationMs, 0),
    big.durationMs,
    "chars = systemChars + historyChars + toolsChars by construction",
  );
  // distinct components: the report's sub-metrics table and the row list agree
  assert.equal(new Set(rows.map((r) => r.component)).size, 4);
});
