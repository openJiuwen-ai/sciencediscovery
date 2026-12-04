// Pins the perf-report-html CLI contract (v14, F19/F20/F21/F24 + v15.1
// F27/F28 fixes): the report's own deliverable must never claim a pass it
// did not measure.
//
//   F19  a directory missing sessions.json/uninstall.json (the documented
//        --skip-smoke shape, a dead smoke) must NOT render 六指标全部通过
//   F24  a size doc with a not-judged row (exit 3) must not wear a green
//        badge; a single-session doc must still render the ④ card; all six
//        metric groups always render, missing ones as not-run
//   F20   --out <path> before the directory must not swallow the directory
//   F21   a not-run card renders its reason (why the metric is missing)
//   F27  an all-skipped ⑤ (the no-chat smoke exemption — every local run
//        and every scheduled smoke) is NOT a measurement: the banner must
//        say 未测完, not 六指标全部通过, while the exemption is relayed
//   F28  the meta counters count each row ONCE — a session summary covers
//        the api rows too, and the ⑤ block counts those again; one hanging
//        api row must read "hang 1", never "hang 2"
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

// trend-fixture helper: build a local history layout — a parent dir with
// two timestamped stamp dirs (older runs) + the report's json dir itself.
// mkdtemp dirs never match ^\d{8}-\d{6}$ so the report's sibling scan can
// never pick up unrelated test dirs.
function trendFixture() {
  const parent = tmp();
  const dir = join(parent, "20261201-120000");
  mkdirSync(dir, { recursive: true });
  return { parent, dir };
}

function runReport(dir, args = []) {
  return spawnSync(
    process.execPath,
    [join(here, "scripts", "perf-report-html.mjs"), dir, ...args],
    { encoding: "utf8" },
  );
}

function tmp() {
  return mkdtempSync(join(tmpdir(), "report-html-test."));
}

const SIZE_OK = {
  machine: "ci-test", generatedAt: "t", kind: "size", installer: { mb: 554.2 },
  platform: "darwin", rows: [{ component: "installer", durationMs: 554.2, verdict: "ok", budget: 830, sessionKind: "size" }],
  summary: { hang: 0, regression: 0, ok: 1 }, exitCode: 0,
};
const INSTALL_OK = {
  machine: "ci-test", generatedAt: "t", kind: "install", installer: "/x.dmg",
  rows: [{ component: "install-dit", durationMs: 52000, verdict: "ok", budget: 180000, sessionKind: "install" }],
  exitCode: 0,
};

test("F19: a skip-smoke-shaped dir (size+install only) reads 未测完, never 六指标全部通过", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(html.includes("未测完"), "the headline must name the unmeasured groups");
    assert.ok(!html.includes("六指标全部通过"), "half the metrics were never measured — ALL-OK is the false-green F19 pins");
    assert.ok(html.includes("未测量 4/6"), "the meta line counts the unmeasured groups");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F19: an empty directory reports 未测量 6/6 and still renders all six cards", () => {
  const dir = tmp();
  try {
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(!html.includes("六指标全部通过"));
    assert.ok(html.includes("未测量 6/6"));
    for (const t of ["① 安装包大小", "② 安装时长", "③ 首次初始化", "④ 热启动", "⑤ 首对话", "⑥ 卸载残留"]) {
      assert.ok(html.includes(t), `group ${t} must always render`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F19: a corrupt gate JSON surfaces its parse error as the group's reason, not a green", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), "{ not valid json");
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(!html.includes("六指标全部通过"));
    assert.ok(html.includes("解析失败"), "the corrupt file's reason must be visible");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F24: a size doc carrying a not-judged row (exit 3) does not wear a green badge", () => {
  const dir = tmp();
  try {
    const exit3 = {
      ...SIZE_OK,
      rows: [
        { component: "installer", durationMs: 554.2, verdict: "ok", budget: 830, sessionKind: "size" },
        { component: "backend", durationMs: null, verdict: "not-judged", budget: 1430, sessionKind: "size", missing: "backend not in manifest piecesMB" },
      ],
      summary: { hang: 0, regression: 0, ok: 1, "not-judged": 1 },
      exitCode: 3,
    };
    writeFileSync(join(dir, "size.json"), JSON.stringify(exit3));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const sizeCard = html.split('<section class="card"').slice(1).find((s) => s.includes("① 安装包大小"));
    assert.ok(sizeCard, "the size card renders");
    // the CARD badge lives in the header — a row's own ok badge (installer
    // judged ok) is legitimate; the card-level verdict must carry the worst.
    const header = sizeCard.split("<table>")[0];
    assert.ok(header.includes("未测量"), "the card badge must be not-judged, not 通过");
    assert.ok(!header.includes(">通过</span>"), "F24: an exit-3 doc with a not-judged piece must not read green at card level");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F24: a single-session sessions.json still renders the ④ card as not-run with its reason", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 8 },
        rows: [
          { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first", note: "no chat in this session" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    // cards[0] is everything before the first card (doctype+css) and carries
    // later cards' text only via the page title — skip it explicitly
    const cards = html.split('<section class="card"').slice(1);
    const warmCard = cards.find((s) => s.includes("④ 热启动") && !s.includes("CI 体系总览"));
    assert.ok(warmCard, "F24: the ④ card must render even when the doc holds only a first session");
    assert.ok(warmCard.includes("无 warm 会话"), "F21: the not-run card states its reason");
    // ⑤ judged from the first session's api rows (skipped under the no-chat exemption)
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    assert.ok(chatCard.includes("no chat in this session") || chatCard.includes("无对话豁免"), "the exemption note is relayed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F20: --out <path> before the directory does not swallow the directory", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    const out = join(dir, "custom-report.html");
    const res = runReport(dir, ["--out", out]);
    // order swapped: --out <path> <dir> — the old parser resolved jsonDir to the out path
    const res2 = spawnSync(
      process.execPath,
      [join(here, "scripts", "perf-report-html.mjs"), "--out", out, dir],
      { encoding: "utf8" },
    );
    assert.equal(res2.status, 0, `stderr: ${res2.stderr}`);
    const html = readFileSync(out, "utf8");
    assert.ok(html.includes("① 安装包大小"), "the report was written from the right dir despite flag-before-positional");
    assert.ok(!html.includes("六指标全部通过"), "sanity: still honest about unmeasured groups");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the full six-metric shape (all files present, no hang/regression) is the ONLY way to 六指标全部通过", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [
        {
          kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 0 },
          rows: [
            { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
            // F27: the ⑤ metric is only measured when a chat was actually
            // sent — the green-label case MUST carry judged api rows, or it
            // would be pinning a shape that never measured ⑤ (the exact
            // false-green F27 removes).
            { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
            { component: "recording-done", durationMs: 2400, verdict: "ok", budget: 60000, sessionKind: "first" },
          ],
        },
        {
          kind: "warm", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 0 },
          rows: [{ component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" }],
        },
      ],
    }));
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 0,
      rows: [
        { component: "processes", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "ports", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "data-footprint", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(html.includes("六指标全部通过"), "all six groups judged with real api rows — the one shape that earns the label");
    assert.ok(html.includes("未测量 0/6"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F27: an all-skipped ⑤ (no-chat smoke shape) reads 未测完, never 六指标全部通过", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    // the author's own local-run shape: six files, sessions carry a first
    // session whose api rows are ALL skipped (no chat sent) — the headline
    // used to read 六指标全部通过 while the ⑤ card itself said 未测量.
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [
        {
          kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 8 },
          rows: [
            { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
            { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first", note: "no chat in this session" },
            { component: "recording-done", durationMs: null, verdict: "skipped", budget: 60000, sessionKind: "first", note: "no chat in this session" },
          ],
        },
        {
          kind: "warm", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 8 },
          rows: [{ component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" }],
        },
      ],
    }));
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 0,
      rows: [
        { component: "processes", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "ports", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "data-footprint", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(!html.includes("六指标全部通过"), "F27: ⑤ was exempted, not measured — ALL-OK is the false green");
    assert.ok(html.includes("未测完"), "the banner must name ⑤ as unmeasured");
    assert.ok(html.includes("未测量 1/6"), "the meta counts the exempted ⑤");
    assert.ok(html.includes("未发送对话（无对话豁免）"), "the exemption is relayed as the reason");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F27: the all-skipped ⑤ card badge reads 跳过（合理）, not 未测量 — relayed, not laundered", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 8 },
        rows: [
          { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first", note: "no chat in this session" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    const header = chatCard.split("<table>")[0];
    // the card is not-run (banner honest) but its rows were judged skipped —
    // the badge must relay the verdict layer's own label, not claim 未测量
    assert.ok(header.includes("跳过（合理）"), "F27: skipped maps to its own label in worstRowVerdict");
    assert.ok(chatCard.includes("未发送对话（无对话豁免）"), "the reason is rendered on the card");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F28: one hanging api row counts once — the meta reads hang 1, never hang 2", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 1,
      sessions: [{
        kind: "first",
        // the summary claims hang 1 — which covers the api row; the ⑤ block
        // used to count that same row again and render "hang 2"
        summary: { ok: 1, regression: 0, hang: 1, blocked: 0, skipped: 0 },
        rows: [
          { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: 60000, verdict: "hang", budget: 10000, sessionKind: "first", note: "stuck first chat" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    // the meta line: `hang N · regression N · 未测量 N/6`
    const m = html.match(/hang (\d+) · regression (\d+) · 未测量 (\d+)\/6/);
    assert.ok(m, "the meta line renders");
    assert.equal(m[1], "1", "F28: the single hanging api row counts ONCE (session-summary + ⑤-block used to double it)");
    assert.equal(m[2], "0");
    // the ⑤ card still owns the row's verdict
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    assert.ok(chatCard.includes("超时/超标"), "the hanging api row is judged inside the ⑤ card");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F29: the two-round smoke renders each ⑤ component ONCE — never duplicated", () => {
  const dir = tmp();
  try {
    // the normal two-round smoke shape: both first and warm sessions emit
    // the eight api pairs (all skipped without a chat) — the ⑤ table used
    // to pool them and render every component twice.
    const apiPair = (sessionKind) => ([
      { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind, note: "no chat in this session" },
      { component: "recording-done", durationMs: null, verdict: "skipped", budget: 60000, sessionKind, note: "no chat in this session" },
    ]);
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [
        {
          kind: "first", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 2 },
          rows: [{ component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" }, ...apiPair("first")],
        },
        {
          kind: "warm", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 2 },
          rows: [{ component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" }, ...apiPair("warm")],
        },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    const rowsHtml = chatCard.split("<tbody>")[1];
    const runEnqueueRows = (rowsHtml.match(/<tr>\s*<td>run-enqueue<\/td>/g) || []).length;
    assert.equal(runEnqueueRows, 1, "F29: run-enqueue appears exactly ONCE in the ⑤ table (pooling both rounds used to double it)");
    // the ⑤ rows come from ONE session only — the warm round's own
    // measurements must not leak into the ⑤ table
    assert.ok(!rowsHtml.includes("1547"), "the warm round's shell measurement must not leak into ⑤");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F31: all six files present but one not-judged size row reads 未测完, never 六指标全部通过", () => {
  const dir = tmp();
  try {
    // the F31 shape: an exit-3 size doc whose manifest lacks a piece — the
    // ① GROUP is judged (doc parsed) but carries a not-judged ROW; the
    // banner used to pass over the gap its own card badge names 未测量.
    const exit3 = {
      ...SIZE_OK,
      rows: [
        { component: "installer", durationMs: 554.2, verdict: "ok", budget: 830, sessionKind: "size" },
        { component: "backend", durationMs: null, verdict: "not-judged", budget: 1430, sessionKind: "size", missing: "backend not in manifest piecesMB" },
      ],
      summary: { hang: 0, regression: 0, ok: 1, "not-judged": 1 },
      exitCode: 3,
    };
    writeFileSync(join(dir, "size.json"), JSON.stringify(exit3));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [
        {
          kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 0 },
          rows: [
            { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
            { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
            { component: "recording-done", durationMs: 2400, verdict: "ok", budget: 60000, sessionKind: "first" },
          ],
        },
        {
          kind: "warm", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 0 },
          rows: [{ component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" }],
        },
      ],
    }));
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 0,
      rows: [
        { component: "processes", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "ports", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "data-footprint", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(!html.includes("六指标全部通过"), "F31: a judged group carrying an unmeasured row must not earn the green banner");
    assert.ok(html.includes("未测完"), "the banner names the partially-unmeasured group");
    assert.ok(html.includes("未测量 1/6"), "the meta counts the group with row-level gaps");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F30: a warm-round api hang never vanishes — merged into ⑤ and counted once", () => {
  const dir = tmp();
  try {
    // the F30 shape: first session judged a full ok chat, warm session's
    // run-enqueue is hang — the F29 one-session selection dropped the warm
    // verdict entirely (banner read 六指标全部通过, meta hang 0).
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 1,
      sessions: [
        {
          kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 0 },
          rows: [
            { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
            { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
          ],
        },
        {
          kind: "warm", summary: { ok: 1, regression: 0, hang: 1, blocked: 0, skipped: 0 },
          rows: [
            { component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" },
            { component: "run-enqueue", durationMs: 60000, verdict: "hang", budget: 10000, sessionKind: "warm", note: "stuck warm-round chat" },
          ],
        },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    // the measured hang is visible in the meta — counted ONCE
    const m = html.match(/hang (\d+) · regression (\d+) · 未测量 (\d+)\/6/);
    assert.ok(m, "the meta line renders");
    assert.equal(m[1], "1", "F30: the warm round's hang must survive the merge (the one-session selection dropped it)");
    assert.ok(!html.includes("六指标全部通过"), "a measured hang can never coexist with the green banner");
    // the ⑤ table shows the merged row ONCE with the worse verdict
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    const rowsHtml = chatCard.split("<tbody>")[1];
    const runEnqueueRows = (rowsHtml.match(/<tr>\s*<td>run-enqueue<\/td>/g) || []).length;
    assert.equal(runEnqueueRows, 1, "merged: one row per component");
    assert.ok(chatCard.includes("超时/超标"), "the hang verdict wins the merge");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maintainer-round: the warm round's no-chat skipped never buries the first round's real verdict", () => {
  const dir = tmp();
  try {
    // the maintainer's exact smoke shape after the fix: round 1 sends ONE
    // real chat (all 8 api rows judged ok), round 2 is a pure launch (the
    // warm-launch measurement is the point of the round — all 8 rows carry
    // the no-chat exemption). The pre-fix severity table (skipped 1 > ok 0)
    // let the warm round's exemption OUT-RANK the first round's real
    // measurement, so ⑤ collapsed back to all-skipped "未测量" — the exact
    // fake-unmeasured the maintainer rejected. The fix: skipped and
    // not-judged are NOT measurements; only measured verdicts compete.
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 0,
      rows: [
        { component: "processes", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "ports", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "data-footprint", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
      ],
    }));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [
        {
          kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 8 },
          rows: [
            { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
            { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
            { component: "recording-done", durationMs: 610, verdict: "ok", budget: 30000, sessionKind: "first" },
          ],
        },
        {
          kind: "warm", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 8 },
          rows: [
            { component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" },
            { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "warm", note: "no chat in this session (pure launch smoke) — first-chat segments not judged" },
            { component: "recording-done", durationMs: null, verdict: "skipped", budget: 30000, sessionKind: "warm", note: "no chat in this session (pure launch smoke) — first-chat segments not judged" },
          ],
        },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    // ⑤ is JUDGED: the first round's real ok survives the merge
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    const rowsHtml = chatCard.split("<tbody>")[1];
    const runEnqueueRows = (rowsHtml.match(/<tr>\s*<td>run-enqueue<\/td>/g) || []).length;
    assert.equal(runEnqueueRows, 1, "merged: one row per component");
    assert.ok(chatCard.includes("310"), "the first round's measured duration renders");
    assert.ok(chatCard.includes("first 轮判定（warm 轮 skipped）"), "the warm round's exemption is noted, not laundered into the verdict");
    // the banner does NOT name ⑤ as unmeasured — the real round judged it
    const m = html.match(/hang (\d+) · regression (\d+) · 未测量 (\d+)\/6/);
    assert.ok(m, "the meta line renders");
    assert.equal(m[3], "0", "⑤ is judged: the warm round's exemption cannot un-judge the first round's measurement");
    // the one shape that earns the green banner: ①②③④⑤⑥ all judged
    assert.ok(html.includes("六指标全部通过"), "a really-chatted round 1 keeps the all-green label earnable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- trend curves (the D8 follow-up: numbers-only tables cannot show the
// wobble — the report now curves every per-component metric across runs) --
test("trend: two sibling stamp dirs render sparkline curves for every measured row", () => {
  const { parent, dir } = trendFixture();
  try {
    // run 1 (older sibling): install 50s
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    writeFileSync(join(parent, "20261201-110000", "install.json"), JSON.stringify({
      ...INSTALL_OK, rows: [{ component: "install-dit", durationMs: 50000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    }));
    // run 2 (older sibling): install 60s
    mkdirSync(join(parent, "20261201-113000"), { recursive: true });
    writeFileSync(join(parent, "20261201-113000", "install.json"), JSON.stringify({
      ...INSTALL_OK, rows: [{ component: "install-dit", durationMs: 60000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    }));
    // current: install 55s (INSTALL_OK holds 52000)
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(html.includes("历史趋势曲线"), "the trend section renders");
    const sparkCount = (html.match(/<svg class="spark"/g) || []).length;
    assert.ok(sparkCount >= 1, "at least one sparkline renders (install row)");
    // the delta column: 52s current vs 60s previous → a down-delta renders
    assert.ok(html.includes("delta-down"), "the vs-previous delta renders for a falling value");
    // the run labels ride in the section header, oldest → newest, ALL as
    // dates. The x axis reads as a timeline: history stamps AND the current
    // run's own stamp render as "MM-DD HH:MM" (the word 当前 answered
    // neither "when was this measured" nor anything else); the raw stamps
    // survive as hover titles, and the FRESHEST tick is bolded.
    assert.ok(html.includes("12-01 11:00"), "the older run's label renders as a DATE (stamp 20261201-110000)");
    assert.ok(html.includes("12-01 12:00"), "the current run's label is ITS OWN date (stamp 20261201-120000), not the word 当前");
    assert.ok(!/→\s*当前|当前\s*）/.test(html), "the 当前 placeholder is gone from the label chain");
    assert.ok(/<title>20261201-110000<\/title>/.test(html), "the raw stamp survives as the hover title (traceability)");
    assert.ok(/font-weight="700"[^>]*>(?:<title>[^<]*<\/title>)?12-01 12:00/.test(html), "the freshest run's tick is bolded");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("trend: a no-history dir renders the one-point hint, never a curve section", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(html.includes("暂无可比历史 run"), "the one-point hint renders");
    assert.equal((html.match(/<svg class="spark"/g) || []).length, 0, "no curves without history");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trend: trend.json (CI chain) is authoritative when present — sibling stamp dirs are ignored", () => {
  const { parent, dir } = trendFixture();
  try {
    // a sibling that WOULD be picked up if the scan ran
    mkdirSync(join(parent, "20261201-100000"), { recursive: true });
    writeFileSync(join(parent, "20261201-100000", "install.json"), JSON.stringify(INSTALL_OK));
    // but a trend.json chain with its own history wins
    writeFileSync(join(dir, "trend.json"), JSON.stringify({
      history: [
        {
          runId: 4440000001, sha: "aaa", branch: "main", generatedAt: "2026-11-30T00:00:00Z",
          gates: [{ gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 40000, verdict: "ok" }] }],
          regressions: [], summary: { ok: 1, regression: 0, hang: 0, skipped: 0 },
        },
      ],
    }));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    // the trend label chain shows the DATE the trend.json run was measured
    // (generatedAt), NOT the run id and NOT the sibling stamp — a GitHub run
    // id is an opaque number on an axis. The run id survives as the hover
    // title for forensics.
    const trendHeader = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(trendHeader.includes("11-30 00:00"), "the trend.json generatedAt date is the history label");
    assert.ok(!/4440000001 →|→ 4440000001|：4440000001/.test(trendHeader), "the run id did not leak onto the axis chain");
    assert.ok(!trendHeader.includes("20261201-100000") && !trendHeader.includes("12-01 10:00"), "the sibling stamp dir did not leak into the CI chain (raw or as a date)");
    assert.ok(html.includes("run 4440000001"), "the run id survives as the hover title (traceability)");
    // current install (52s) vs trend.json previous (40s) → an up-delta
    assert.ok(html.includes("delta-up"), "the delta is computed against the trend.json point");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("trend: skipped rows leave gaps — an exemption is never a curve point", () => {
  const { parent, dir } = trendFixture();
  try {
    // run 1: shell-boot measured, run-enqueue measured (chat sent)
    mkdirSync(join(parent, "20261201-100000"), { recursive: true });
    writeFileSync(join(parent, "20261201-100000", "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 0 },
        rows: [
          { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
        ],
      }],
    }));
    // current: chat NOT sent — run-enqueue skipped, shell-boot still measured
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 1 },
        rows: [
          { component: "shell-boot", durationMs: 6400, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first", note: "no chat in this session" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    const firstCard = trend.split(`<details class="card trend"`).find((s) => s.includes("③ 首次初始化"));
    assert.ok(firstCard, "the ③ trend card renders");
    // shell-boot has 2 measured points → a polyline (curve) exists
    const shellBody = firstCard.split("<tbody>")[1];
    assert.ok(shellBody.includes("<polyline"), "shell-boot's two measured points connect as a line");
    // the ⑤ merge: previous run-enqueue ok(310ms) vs current skipped →
    // skipped (sev 0) never beats ok(2) — the ok point IS the curve's data
    const chatCard = trend.split(`<details class="card trend"`).find((s) => s.includes("⑤ 首对话"));
    if (chatCard) {
      const circles = (chatCard.match(/<circle /g) || []).length;
      const poly = (chatCard.match(/<polyline/g) || []).length;
      assert.ok(circles >= 1 || poly >= 1, "⑤ renders at least the historic ok point");
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- round-17 (F36/F37/F38): the trend chain is fed by CI artifacts, so it
// must survive what artifacts carry and never draw a run twice -------------
test("F36: a trend.json whose last entry IS the current run renders one current point and a real delta", () => {
  const { parent, dir } = trendFixture();
  try {
    // the CI shape: perf-two-strike appended THIS run's entry to the chain
    // before upload — the report used to append the dir again, drawing the
    // same measurement twice (delta 0, the 环比 column dead exactly where
    // the history is authoritative).
    writeFileSync(join(dir, "trend.json"), JSON.stringify({
      history: [
        { runId: 111, gates: [{ gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 40000, verdict: "ok" }] }] },
        { runId: 222, gates: [{ gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 52000, verdict: "ok" }] }] },
      ],
    }));
    writeFileSync(join(dir, "install.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", kind: "install", installer: "/x.dmg",
      rows: [{ component: "install-dit", durationMs: 52000, verdict: "ok", budget: 180000, sessionKind: "install" }],
      exitCode: 0,
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    // F36's own invariant: the current run is never drawn twice. Per-chart
    // counting: the metric-level curve and the row-level chart each carry
    // exactly the TWO run points (40s, 52s) — a duplicate append would make
    // one of them 3+.
    const chartCircles = (trend.match(/<svg class="(?:spark|bigchart)"[^>]*>[\s\S]*?<\/svg>/g) || [])
      .map((s) => (s.match(/<circle /g) || []).length);
    assert.ok(chartCircles.length >= 2, "the metric curve and the row chart both render");
    for (const n of chartCircles) {
      assert.equal(n, 2, "F36: every chart shows two DISTINCT points (40s, 52s) — the duplicate append is gone");
    }
    // the ② card: metric-level curve at the top (install-dit), component
    // rows folded in the nested details by default
    const installCard = (trend.split(`<details class="card trend"`).find((s) => s.includes("② 安装时长")) || "");
    assert.ok(installCard.includes("指标曲线"), "the metric-level curve renders at the card top");
    assert.ok(/<details class="trend-rows"[^>]*>\s*<summary>/.test(installCard), "the component rows live in a nested fold");
    assert.ok(!/<details class="trend-rows" open/.test(installCard), "the nested fold defaults CLOSED");
    assert.ok(trend.includes("delta-up"), "F36: the delta is computed against the PREVIOUS run (52s vs 40s), not against itself");
    assert.ok(trend.includes("12-01 12:00"), "the duplicate entry is relabeled with the current run's own date, never drawn twice");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("F37: the size card's delta wears MB, never ms", () => {
  const { parent, dir } = trendFixture();
  try {
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    writeFileSync(join(parent, "20261201-110000", "size.json"), JSON.stringify({
      machine: "t", kind: "size", installer: { mb: 560 }, platform: "darwin",
      rows: [{ component: "installer", durationMs: 560, verdict: "ok", budget: 830, sessionKind: "size" }],
    }));
    writeFileSync(join(dir, "size.json"), JSON.stringify({
      machine: "t", kind: "size", installer: { mb: 600 }, platform: "darwin",
      rows: [{ component: "installer", durationMs: 600, verdict: "ok", budget: 830, sessionKind: "size" }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(trend.includes("+40MB"), "F37: the delta wears the row's own unit");
    assert.ok(!trend.includes("+40ms"), "F37: a 40 MB growth must never read as a time");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("F38: a malformed trend.json degrades to no-history, never takes the report down", () => {
  const dir = tmp();
  try {
    // the maintainer's exact reproducer: gates is an object, not an array —
    // the old shape only checked the container, so this threw during module
    // evaluation and the six current cards were never written.
    writeFileSync(join(dir, "trend.json"), JSON.stringify({ history: [{ runId: 1, gates: {} }] }));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(html.includes("② 安装时长"), "the current run's cards still render");
    // same one level deeper: rows is an object inside a well-shaped gate
    writeFileSync(join(dir, "trend.json"), JSON.stringify({ history: [{ runId: 1, gates: [{ rows: {} }] }] }));
    const res2 = runReport(dir);
    assert.equal(res2.status, 0, `stderr: ${res2.stderr}`);
    const html2 = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(html2.includes("② 安装时长"), "the nested malformed shape also survives");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F42: a shrinking size keeps its minus sign and rounds — never a positive-looking number or a float tail", () => {
  const { parent, dir } = trendFixture();
  try {
    // the reviewers' exact reproducer: 600 → 554.2 MB. The F37 fix
    // (`sign = d > 0 ? "+" : ""` + Math.abs) printed a positive-looking
    // number, and fmtMB printed the float residue (54.200000000000045MB).
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    writeFileSync(join(parent, "20261201-110000", "size.json"), JSON.stringify({
      machine: "t", kind: "size", installer: { mb: 600 }, platform: "darwin",
      rows: [{ component: "installer", durationMs: 600, verdict: "ok", budget: 830, sessionKind: "size" }],
    }));
    writeFileSync(join(dir, "size.json"), JSON.stringify({
      machine: "t", kind: "size", installer: { mb: 554.2 }, platform: "darwin",
      rows: [{ component: "installer", durationMs: 554.2, verdict: "ok", budget: 830, sessionKind: "size" }],
    }));
    // a shrinking TIME row rides the same wrapper — pin its sign too
    writeFileSync(join(parent, "20261201-110000", "install.json"), JSON.stringify({
      machine: "t", kind: "install", installer: "/x.dmg",
      rows: [{ component: "install-dit", durationMs: 60000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    }));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(trend.includes("-45.8MB"), "F42: the MB shrink wears its minus and rounds to one decimal");
    assert.ok(!trend.includes("+45.8MB"), "F42: a shrink never reads as growth");
    assert.ok(!/[.]\d{2,}MB/.test(trend), "F42: no float residue on the MB delta");
    assert.ok(trend.includes("-8.0s"), "F42: a time shrink keeps its minus through the same wrapper");
    assert.ok(!trend.includes("（--"), "F42: the percent never double-signs");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- the collapsible trend UI: one card per metric folds away, each row
// expands a reading-size chart. The report must stay a single offline
// file — the interaction is inline, zero dependencies. --------------------
test("trend UI: cards fold (details/summary), rows expand big charts, the toggle script is inline", () => {
  const { parent, dir } = trendFixture();
  try {
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    writeFileSync(join(parent, "20261201-110000", "install.json"), JSON.stringify({
      machine: "ci-test", kind: "install", installer: "/x.dmg",
      rows: [{ component: "install-dit", durationMs: 40000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    }));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    // every trend card is a <details> (foldable) and defaults OPEN
    const cards = trend.match(/<details class="card trend"/g) || [];
    assert.ok(cards.length >= 1, "the trend cards render as <details>");
    assert.ok(/<details class="card trend" open/.test(trend), "cards default open — the curves are the point");
    assert.ok(trend.includes("<summary>"), "each card has a foldable summary");
    // each measured row carries an expander: data-t body row + hidden detail row
    assert.ok(/<tr class="trend-row" data-t="\d+-\d+"/.test(trend), "body rows carry the expander key");
    assert.ok(/<tr class="trend-detail" id="d-\d+-\d+" hidden>/.test(trend), "detail rows are hidden until clicked");
    // the detail row's id mirrors its body row's data-t (the JS pairs them)
    const bodyKey = (trend.match(/data-t="(\d+-\d+)"/) || [])[1];
    assert.ok(bodyKey, "a body row key exists");
    assert.ok(trend.includes(`id="d-${bodyKey}"`), "the detail row id mirrors the body row key");
    // the big chart carries axes + run labels + the budget line
    const big = (trend.match(/<svg class="bigchart"[\s\S]*?<\/svg>/) || [])[0] || "";
    assert.ok(big.includes('class="tick"'), "the big chart has axis ticks");
    assert.ok(big.includes("预算"), "the big chart labels the budget line");
    assert.ok(!big.includes("http://") && !big.includes("https://"), "no external URLs — offline single file");
    // the toggle lives inline: a script tag, no src, wired via delegation
    assert.ok(/<script>\s*\(function/.test(html), "the inline toggle script exists");
    assert.ok(!/<script[^>]+src=/.test(html), "no external script src — the report is self-contained");
    assert.ok(html.includes('closest("tr.trend-row[data-t]")'), "the toggle is event-delegated on the row");
    // a run with no history still renders the hint line, no foldable cards
    const res2solo = (() => {
      const soloDir = tmp();
      try {
        writeFileSync(join(soloDir, "install.json"), JSON.stringify(INSTALL_OK));
        const r = runReport(soloDir);
        const h = readFileSync(join(soloDir, "report.html"), "utf8");
        return { status: r.status, html: h };
      } finally {
        rmSync(soloDir, { recursive: true, force: true });
      }
    })();
    assert.equal(res2solo.status, 0, `solo stderr: ${res2solo.stderr}`);
    assert.ok(res2solo.html.includes("暂无可比历史 run"), "solo run keeps the no-history hint");
    const soloTrend = res2solo.html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(!soloTrend.includes('class="card trend"'), "no trend cards without history");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- ⑤ must never vanish silently: a history whose api rows are ALL
// skipped (the no-chat exemption) renders an honest placeholder card —
// the user cannot tell "not measured" apart from "not rendered" --------
test("trend UI: F49 — a measured chat anywhere in history keeps the ⑤ exemption banner OFF, the curve ON", () => {
  const { parent, dir } = trendFixture();
  try {
    // run 1: a real measured first-chat run
    mkdirSync(join(parent, "20261201-100000"), { recursive: true });
    writeFileSync(join(parent, "20261201-100000", "sessions.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first",
        rows: [
          { component: "shell-boot", durationMs: 6100, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: 300, verdict: "ok", budget: 10000, sessionKind: "first" },
          { component: "first-byte", durationMs: 4500, verdict: "ok", budget: 120000, sessionKind: "first" },
        ],
      }],
    }));
    // current: the no-chat exemption — api rows present but all skipped
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first",
        rows: [
          { component: "shell-boot", durationMs: 6400, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first" },
          { component: "first-byte", durationMs: null, verdict: "skipped", budget: 120000, sessionKind: "first" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    // the ⑤ card renders — with the MEASURED curve, never the exemption
    // banner: "any api row exists" is true for every chain that ever
    // measured a chat; the banner means "no api point anywhere is
    // measured" (F49 — a measured card must never wear 未测量).
    const chatCard = (trend.split(`<details class="card trend"`).find((s) => s.includes("⑤ 首对话")) || "");
    assert.ok(chatCard, "the ⑤ trend card renders");
    assert.ok(!chatCard.includes("chat-exempt"), "F49: no exemption banner when history measured a chat");
    assert.ok(!chatCard.includes("历史 run 均未发送对话"), "F49: the 全为 skipped claim is not printed over measured points");
    // and the run-1 measured points still ride the ⑤ curve
    assert.ok(chatCard.includes("<circle"), "run 1's measured api points still chart");
    // never a fake zero point for the skipped run
    assert.ok(!chatCard.includes("组件明细（0 个"), "no empty fold renders");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- ⑤'s small metrics stay VISIBLE when skipped: the 8 api rows render
// with the exemption note (not silence), and the model-call rows explain
// themselves both ways — skipped says "no real model call", measured
// wears the 模型调用 cost tag ------------------------------------------------
test("trend ⑤: skipped api rows render with reasons; model-call rows carry the callout both ways", () => {
  const { parent, dir } = trendFixture();
  try {
    // two runs, both no-chat: every ⑤ row is skipped
    mkdirSync(join(parent, "20261201-100000"), { recursive: true });
    writeFileSync(join(parent, "20261201-100000", "sessions.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first",
        rows: [
          { component: "shell-boot", durationMs: 6100, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first" },
          { component: "model-dispatch", durationMs: null, verdict: "skipped", budget: 60000, sessionKind: "first" },
          { component: "first-byte", durationMs: null, verdict: "skipped", budget: 120000, sessionKind: "first" },
        ],
      }],
    }));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first",
        rows: [
          { component: "shell-boot", durationMs: 6400, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first" },
          { component: "model-dispatch", durationMs: null, verdict: "skipped", budget: 60000, sessionKind: "first" },
          { component: "first-byte", durationMs: null, verdict: "skipped", budget: 120000, sessionKind: "first" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    const chatCard = (trend.split(`<details class="card trend"`).find((s) => s.includes("⑤ 首对话")) || "");
    assert.ok(chatCard, "the ⑤ card renders");
    // F49's other half: all api points skipped everywhere -> the exemption
    // banner DOES render (an honest placeholder, never silence)
    assert.ok(chatCard.includes("chat-exempt"), "F49: all-skipped chain keeps the exemption banner");
    assert.ok(chatCard.includes("无对话豁免"), "the banner explains the exemption");
    // the skipped row is VISIBLE with its reason
    assert.ok(chatCard.includes("skipped-row"), "skipped api rows render as rows");
    assert.ok(chatCard.includes("skip-note"), "the skip reason renders");
    assert.ok(chatCard.includes("真实模型调用未发生"), "the model-call skip reason names the model explicitly");
    // the pure scheduling skip reason is distinct
    assert.ok(chatCard.includes("未发送对话，此段未计时"), "non-model rows say the chat was not sent");

    // measured model rows: a run WITH a chat — the model cost wears its tag
    // dir2 follows the stamp-dir layout (parent + timestamped child) so the
    // sibling history scan stays INSIDE this fixture — a bare tmp() dir would
    // leak stamp dirs into the shared system temp dir and pollute other tests.
    const parent2 = tmp();
    const dir2 = join(parent2, "20261201-120000");
    mkdirSync(join(parent2, "20261201-100000"), { recursive: true });
    mkdirSync(dir2, { recursive: true });
    try {
      // history run: the chat happened — all 4 rows measured
      writeFileSync(join(parent2, "20261201-100000", "sessions.json"), JSON.stringify({
        machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
        sessions: [{
          kind: "first",
          rows: [
            { component: "shell-boot", durationMs: 6100, verdict: "ok", budget: 30000, sessionKind: "first" },
            { component: "run-enqueue", durationMs: 300, verdict: "ok", budget: 10000, sessionKind: "first" },
            { component: "model-dispatch", durationMs: 8000, verdict: "ok", budget: 60000, sessionKind: "first" },
            { component: "first-byte", durationMs: 4500, verdict: "ok", budget: 120000, sessionKind: "first" },
          ],
        }],
      }));
      // current run: also chatted — the latest model cost rides the rows
      writeFileSync(join(dir2, "sessions.json"), JSON.stringify({
        machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
        sessions: [{
          kind: "first",
          rows: [
            { component: "shell-boot", durationMs: 6400, verdict: "ok", budget: 30000, sessionKind: "first" },
            { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
            { component: "model-dispatch", durationMs: 9200, verdict: "ok", budget: 60000, sessionKind: "first" },
            { component: "first-byte", durationMs: 5100, verdict: "ok", budget: 120000, sessionKind: "first" },
          ],
        }],
      }));
      const r2 = runReport(dir2);
      assert.equal(r2.status, 0, `stderr: ${r2.stderr}`);
      const h2 = readFileSync(join(dir2, "report.html"), "utf8");
      const t2 = h2.split("历史趋势曲线")[1].split("CI 体系总览")[0];
      const chat2 = (t2.split(`<details class="card trend"`).find((s) => s.includes("⑤ 首对话")) || "");
      assert.ok(chat2, "the ⑤ card renders for measured runs");
      assert.ok(chat2.includes("模型调用"), "measured model rows wear the 模型调用 tag");
      assert.ok(chat2.includes("model-tag"), "the tag class is present");
      assert.ok(chat2.includes("9.2s"), "the latest model cost value renders");
      // F49 pins on the measured chain too: banner must stay OFF here
      assert.ok(!chat2.includes("chat-exempt"), "F49: measured chain never wears the exemption banner");
    } finally {
      rmSync(parent2, { recursive: true, force: true });
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- F44: the big chart's y-axis ticks are division products
// ((yMax/4)*k); the integer-ms fast path printed 0.30000000000000004ms
// into the SVG text. Ticks must round to one decimal — the axis is a
// reading aid, not a float showcase ----------------------------------------
test("trend UI: F44 — big-chart y-axis ticks never print float residue", () => {
  const { parent, dir } = trendFixture();
  try {
    // F50: the fixture must land in the residue zone or this test is green on
    // the code it is meant to catch. With a budget on the row, yMax is
    // budget-dominated (`max(maxV, budget) * 1.12`) and yMax/4 falls on whole
    // seconds — the pre-fix formatter already prints `0ms / 8.4s / 16.8s …`.
    // Dropping the budget on the dominant row makes yMax = maxV * 1.18, where
    // the quarter steps are fractions: 3 * 1.18 = 3.54 -> 0.885 / 1.77 /
    // 2.655 / 3.54, the classic residue zone for the old `(yMax/4)*k` +
    // integer fast path.
    mkdirSync(join(parent, "20261201-100000"), { recursive: true });
    writeFileSync(join(parent, "20261201-100000", "sessions.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first",
        rows: [
          // no budget on the dominant row: yMax comes from the data, not a budget
          { component: "shell-boot", durationMs: 3, verdict: "ok", sessionKind: "first" },
          { component: "run-enqueue", durationMs: 1, verdict: "ok", budget: 10000, sessionKind: "first" },
          { component: "model-dispatch", durationMs: 2, verdict: "ok", budget: 60000, sessionKind: "first" },
          { component: "first-byte", durationMs: 3, verdict: "ok", budget: 120000, sessionKind: "first" },
        ],
      }],
    }));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first",
        rows: [
          { component: "shell-boot", durationMs: 3, verdict: "ok", sessionKind: "first" },
          { component: "run-enqueue", durationMs: 2, verdict: "ok", budget: 10000, sessionKind: "first" },
          { component: "model-dispatch", durationMs: 2, verdict: "ok", budget: 60000, sessionKind: "first" },
          { component: "first-byte", durationMs: 2, verdict: "ok", budget: 120000, sessionKind: "first" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    // every big chart's tick texts: no long float trails anywhere
    const bigcharts = trend.match(/<svg class="bigchart"[\s\S]*?<\/svg>/g) || [];
    assert.ok(bigcharts.length > 0, "big charts render for this chain");
    for (const svg of bigcharts) {
      const ticks = svg.match(/<text[^>]*class="tick"[^>]*>([^<]*)<\/text>/g) || [];
      assert.ok(ticks.length > 0, "ticks render");
      for (const t of ticks) {
        const val = t.replace(/<[^>]*>/g, "");
        assert.ok(!/\d\.\d{3,}/.test(val), `F44: tick "${val}" carries float residue`);
      }
    }
    // F50: prove the fixture actually exercises the bug — the OLD formatter
    // (no rounding for non-integer ticks, `v + "ms"` string concat) must
    // print residue on these very numbers. Without this the test could go
    // green on the pre-fix code and pin nothing. maxV is 3 in BOTH runs, so
    // yMax = 3 * 1.18 = 3.54 and the quarter steps are 0.885 / 1.77 / 2.655 /
    // 3.54; (3.54/4)*3 in binary float is 2.6550000000000002, which the old
    // `v + "ms"` concat printed verbatim. maxV = 4 was the wrong pick: its
    // steps (1.18 / 2.36 / 3.54 / 4.72) all land clean.
    const yMax = 3 * 1.18;
    const oldFmt = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);
    const oldTicks = [0, 1, 2, 3, 4].map((k) => oldFmt((yMax / 4) * k));
    assert.ok(
      oldTicks.some((t) => /\d\.\d{3,}/.test(t)),
      `F50: the fixture must produce float residue under the old formatter, got ${oldTicks.join(" / ")}`,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- the local chain serves TWO machines (the user's mac and the user's
// win box run perf-local against the same shared/synced dir): a win run's
// durations are not comparable points on a mac curve (and vice versa) —
// a mixed chain fakes deltas between hardware. The chain filters to the
// CURRENT run's machine, SAYS what it dropped, and --machine-filter=off
// renders the full mixed chain ---------------------------------------------
test("trend machine split: a mixed mac/win chain curves only the current machine's runs, says so, and --machine-filter=off restores the full chain", () => {
  const parent = tmp();
  const dir = join(parent, "20261203-100000");
  mkdirSync(join(parent, "20261201-100000"), { recursive: true }); // mac history
  mkdirSync(join(parent, "20261202-100000"), { recursive: true }); // win history
  mkdirSync(dir, { recursive: true }); // current: mac
  try {
    const rows = (ms) => [
      { component: "shell-boot", durationMs: ms, verdict: "ok", budget: 30000, sessionKind: "first" },
      { component: "run-enqueue", durationMs: ms, verdict: "ok", budget: 10000, sessionKind: "first" },
    ];
    const mk = (machine, ms) => JSON.stringify({
      machine, generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows: rows(ms) }],
    });
    writeFileSync(join(parent, "20261201-100000", "sessions.json"), mk("mac-book", 1000));
    writeFileSync(join(parent, "20261202-100000", "sessions.json"), mk("win-box", 2222));
    writeFileSync(join(dir, "sessions.json"), mk("mac-book", 1100));
    // default (auto): the win run drops out of the curve chain
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(trend.includes("已过滤 1 个其他机器的 run"), "the filtered count is printed, never silent");
    assert.ok(trend.includes("mac-book"), "the current machine is named");
    // the win run's value must NOT ride any curve
    assert.ok(!trend.includes("2.2s"), "the win run's duration is not a curve point on the mac chain");
    assert.ok(trend.includes("1.1s"), "the current mac run's value charts");
    // the x-axis labels: mac history + 当前 only — the win stamp is gone
    assert.ok(!trend.includes("20261202-100000"), "the win stamp dir label is filtered out of the chain");
    assert.ok(trend.includes("20261201-100000"), "the mac history stamp stays");
    // --machine-filter=off: the full mixed chain renders (labels present)
    const res2 = runReport(dir, ["--machine-filter", "off"]);
    assert.equal(res2.status, 0, `stderr: ${res2.stderr}`);
    const html2 = readFileSync(join(dir, "report.html"), "utf8");
    const trend2 = html2.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(trend2.includes("20261202-100000"), "off mode: the win run's label is back in the chain");
    assert.ok(!trend2.includes("已过滤"), "off mode: no filter note");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- the Windows one-click chain (perf-local-metrics-win.ps1) shares the
// mac chain's contract from the report's side: it files the same D3 JSONs
// under the same perf-local/<stamp>/ layout, so its runs render through
// the SAME renderer and machine-split. Static contract pins (the .ps1
// cannot execute on macOS — the test asserts structure, not behavior) ----
test("win chain: perf-local-metrics-win.ps1 writes the same contract (D3 JSONs, stamp dir, machine tag, report step)", () => {
  const ps1 = readFileSync(join(here, "scripts", "perf-local-metrics-win.ps1"), "utf8");
  // the FIVE-step chain drives the win twins of the gates the CI win job
  // runs, plus the smoke the CI macOS job owns — the full six metrics
  assert.ok(ps1.includes("perf-install-gate-win.ps1"), "step 1: the win install gate (NSIS /S)");
  assert.ok(ps1.includes("perf-size-gate.mjs"), "step 2: the size gate (node, platform-shared)");
  assert.ok(ps1.includes("perf-smoke-win.ps1"), "step 3: the win smoke — the ③④⑤ session chain on real win hardware");
  assert.ok(ps1.includes("perf-uninstall-check-win.ps1"), "step 4: the win residue check — the user's explicit ask: win needs uninstall");
  assert.ok(ps1.includes("perf-report-html.mjs"), "step 5: the report renderer (one renderer for both platforms)");
  // the D3 collection contract: the same JSON dir + machine tag plumbing
  assert.ok(ps1.includes("SD_PERF_JSON_DIR"), "the D3 JSON dir env is set for every gate");
  assert.ok(ps1.includes("SD_PERF_MACHINE"), "the machine tag rides every JSON — the trend chain splits mac/win curves on it");
  assert.ok(/perf-local\\?\$?stamp/.test(ps1) || ps1.includes("perf-local"), "output lands under release/perf-local/<stamp> — the same sibling-scan chain");
  // the residue hand-off rides the smoke's smoke-paths.json (the mac
  // chain's exact flow) — the checker sweeps the smoke's throwaway paths
  // by reference, never the checker's own argv
  assert.ok(ps1.includes("smoke-paths.json"), "the residue check feeds off smoke-paths.json (the D7 hand-off)");
  assert.ok(/-PathsFrom/.test(ps1), "the residue check reads the hand-off via -PathsFrom (F16: the swept paths never ride argv)");
  // a gate failing never aborts the chain (the mac chain's contract)
  assert.ok(ps1.includes("chain continues"), "a red gate is recorded, the chain still runs");
  // the smoke is skippable (mock/validation runs on boxes without a
  // built installer) — and skipping also skips the residue check
  assert.ok(/SkipSmoke/.test(ps1), "-SkipSmoke keeps the ①②-only shape honest (residue check skipped too)");
  // the chain forwards the smoke's judged log as report evidence
  assert.ok(ps1.includes("SD_SMOKE_LOG_OUT"), "SD_SMOKE_LOG_OUT lands the judged delta in the report dir");
});

// --- the Windows smoke (perf-smoke-win.ps1) is the mac smoke's twin: the
// ③④⑤ measurement chain the win one-click runs between install and
// uninstall. The .ps1 cannot execute on macOS — the pins below assert
// STRUCTURE the win machine's first run will rely on. Every pin traces
// to a mac-smoke rail this file must keep honoring after edits. ------
test("win smoke: perf-smoke-win.ps1 keeps the mac smoke's rails and chat chain (static contract)", () => {
  const ps1 = readFileSync(join(here, "scripts", "perf-smoke-win.ps1"), "utf8");
  const mac = readFileSync(join(here, "scripts", "perf-smoke-mac.sh"), "utf8");

  // rail 1: wizard state backup/seed/restore — the real %APPDATA% user
  // state, seeded step=done + a throwaway dataDir, restored on every exit
  assert.ok(ps1.includes("wizard-state.json"), "rail 1: seeds the real userData wizard state");
  assert.ok(/Backups.*UserData.*Backup|UserData\s*=.*Backup/.test(ps1.replace(/\n/g, " ")), "rail 1: backup pairs recorded for restore");
  assert.ok(/Restore-Wizard/.test(ps1), "rail 1: restore runs in cleanup (mac's trap equivalent)");
  assert.ok(ps1.includes('step = "done"'), "rail 1: seed step=done skips the wizard UI");
  // PS 5.1: the seed JSON must be BOM-less (app-side Node JSON.parse)
  assert.ok(/UTF8Encoding\(\$false\)/.test(ps1), "rail 1: BOM-less writes via UTF8Encoding($false) — PS 5.1 utf8 writes a BOM");

  // rail 2: byte-offset delta judging, rotation-safe
  assert.ok(/Get-LogDelta/.test(ps1) && /offset/i.test(ps1), "rail 2: byte-offset delta reads (only the appended delta judged)");
  assert.ok(/size -lt \$Offset/.test(ps1), "rail 2: shrank-past-offset = rotation, whole file is the delta");
  // api.log fold: the ⑤ api pairs live in <dataDir>\logs\api.log
  assert.ok(/Fold-ApiDelta/.test(ps1) && /api\.log/.test(ps1), "rail 2b: api.log delta folds into the judged log");
  // F33 rail 2: the sent chat's run-enqueue done pair must land in the judged log
  assert.ok(/run-enqueue/.test(ps1) && /phase=done/.test(ps1), "F33 rail 2: run-enqueue done pair asserted in the judged log");

  // rail 3: single-instance preflight
  assert.ok(/Get-Process -Name "ScienceDiscovery"/.test(ps1), "rail 3: running-instance preflight (single-instance lock)");
  assert.ok(/SD_SMOKE_SKIP_LOCK/.test(ps1), "rail 3: SD_SMOKE_SKIP_LOCK=1 bypass for mock runs");

  // the chat chain (⑤'s own measurement): every mac step, win spelling
  // chat 1: the HEALTH-200 regex as written in the ps1 (dots escaped PS-style)
  assert.ok(/url=http:\/\/127\\\.0\\\.0\\\.1:\\d\+\/api\/health/.test(ps1), "chat 1: API origin from the run's HEALTH-200 evidence line");
  assert.ok(/secrets\\auth-token/.test(ps1), "chat 2: Bearer token from <dataDir>\\secrets\\auth-token");
  assert.ok(/sd-mock-model\.mjs/.test(ps1) && /listening on 127\\\.0\\\.0\\\.1/.test(ps1), "chat 3: the mock prints its kernel-bound port; smoke waits for the line");
  assert.ok(/openai-chat-completions/.test(ps1), "chat 4: the wire family the API requires (variant names rejected)");
  assert.ok(/effective\.modelId/.test(ps1) && /-ne \$model\.id/.test(ps1), "chat 4: settings PUT round-trip verification (F34 fixture-fault guard)");
  assert.ok(/"status":"\(completed\|failed\|cancelled\|interrupted\)"/.test(ps1), "chat 5: F40 terminal set matches the schema's own RunStatus values");
  assert.ok(/run-enqueue","run-schedule","agent-build","skills-list","skills-import","model-dispatch","first-byte","recording-done/.test(ps1), "chat 5: the eight api components' budgets sum bounds the drain (F39)");
  assert.ok(/CancellationTokenSource/.test(ps1), "chat 5: PS 5.1 HttpClient.Timeout does not cut a stalled stream — the CTS is the real bound");
  // bot round-20 F54/F55/F56: the budget file path rides ARGV, not the JS
  // source — in PowerShell "\\\\" is a TWO-character literal (an embedded
  // .Replace("\\\\", "/") never matches Join-Path's single backslashes, and
  // an embedded path reaches node as require("C:\\Users\\…") where \\U \\p \\t
  // are illegal escapes that throw into a silent fallback). The ms sum is
  // divided to seconds ONCE — a raw ms value in FromSeconds() bounds a
  // stalled stream at ~90 hours, not 325 s. An unreadable budget fails
  // LOUDLY — a silent 325 fallback would quietly shorten the F14-class
  // settle windows the mac twin derives from the same file.
  assert.ok(ps1.includes("require(process.argv[1])"), "chat 5: the budget path rides argv — an embedded Windows path throws on \\U \\p \\t escapes (F55)");
  assert.ok(!ps1.includes('Replace("\\\\", "/")'), "chat 5: the two-character \"\\\\\" Replace is gone — it never matched a single backslash (F55)");
  assert.ok(ps1.includes("$budgetS = [int]($budgetMsVal / 1000)"), "chat 5: the ms sum divides to seconds exactly once — FromSeconds wants seconds, a raw ms bounds ~90 h (F54)");
  assert.ok(ps1.includes("refusing the fallback"), "chat 5: an unreadable budget fails loudly — no silent 325 fallback (F54/F55)");
  assert.ok(ps1.includes("WARN: cannot read the warmup budget"), "warmup: a broken read falls to the 20s floor with a WARN — the floor exists for a broken number, not a broken read (F55)");
  // F56: an empty mock log must reach the graceful failure, not an
  // ArgumentNullException from [regex]::Match($null, …)
  assert.ok(ps1.includes("if ($txt) {"), "chat 3: Get-Content -Raw's $null on an empty log is guarded before [regex]::Match (F56)");

  // rounds: round 2 relaunches the same exe on the same dataDir, no chat
  assert.ok(/SD_SMOKE_ROUNDS/.test(ps1), "rounds: SD_SMOKE_ROUNDS env (default 2)");
  assert.ok(/round 2: relaunching the same exe on the same dataDir/i.test(ps1), "rounds: warm-session relaunch without a chat");

  // cleanup ordering + tree kills (the mac EXIT trap's ordering, win spelling)
  assert.ok(/Kill-AppTree/.test(ps1) && /taskkill \/PID .* \/T \/F/.test(ps1), "cleanup: taskkill /T tree-kill (mac BFS descendant kill, F22 shape)");
  const cleanupIdx = ps1.indexOf("function Cleanup");
  const restoreIdx = ps1.indexOf("Restore-Wizard", cleanupIdx);
  const wipeIdx = ps1.indexOf("Remove-Item -Recurse -Force $SmokeDir", cleanupIdx);
  assert.ok(cleanupIdx >= 0 && restoreIdx > cleanupIdx && wipeIdx > restoreIdx, "cleanup: app tree-kill → wizard restore → wipe, in order");
  // finally: cleanup runs on EVERY exit path (PS has no bash EXIT trap)
  const finallyIdx = ps1.indexOf("} finally {");
  const cleanupCallIdx = ps1.indexOf("Cleanup", finallyIdx);
  assert.ok(finallyIdx > 0 && cleanupCallIdx > finallyIdx, "cleanup wired through try/finally — runs on failure/Ctrl-C too");
  // the try opens BEFORE the wizard seeding: a copy failure must not
  // leave the user's real wizard-state pointing at a deleted throwaway.
  // (Search from the try onward — the header comment also says "rail 1".)
  const tryIdx = ps1.indexOf("try {");
  const seedIdx = ps1.indexOf("WriteAllText($existing", tryIdx);
  assert.ok(tryIdx >= 0 && seedIdx > tryIdx, "try opens before the wizard seeding — no mutation happens outside the guarded region");

  // evidence hand-offs the chain consumes
  assert.ok(/SD_SMOKE_LOG_OUT/.test(ps1), "SD_SMOKE_LOG_OUT: the judged delta copy the chain tees");
  assert.ok(/smoke-paths\.json/.test(ps1) && /appCopy/.test(ps1) && /dataDir/.test(ps1), "smoke-paths.json: {appCopy, dataDir} hand-off for the residue check (D7)");
  assert.ok(/SD_PERF_JSON_DIR/.test(ps1), "SD_PERF_JSON_DIR: sessions.json lands for the report");

  // exit codes: gate codes pass through; smoke-specific codes documented
  assert.ok(/exit \$LASTEXITCODE/.test(ps1), "the gate's exit code passes through untouched");
  for (const c of [2, 6, 7]) {
    assert.ok(new RegExp(`exit.*\\s${c}\\b|Die .* ${c}\\b|, ${c}\\b`).test(ps1), `exit code ${c} documented in the header and used`);
  }

  // the mac parity pins: what the mac smoke guarantees, the win twin keeps
  assert.ok(mac.includes("AGENT-READY") && ps1.includes("AGENT-READY"), "parity: both smokes wait on AGENT-READY");
  assert.ok(mac.includes("sd-mock-model.mjs") && ps1.includes("sd-mock-model.mjs"), "parity: both use the same one-file mock");
  assert.ok(mac.includes("perf-gate.mjs") && ps1.includes("perf-gate.mjs"), "parity: both judge through the same gate");
  assert.ok(mac.includes("warmup-done") && ps1.includes("warmup-done"), "parity: both settle by the warmup-done budget (F14)");
});

// --- round 2 settles too (F57). The warm session emits its own AGENT-READY
// and kicks off the same fire-and-forget warmup, so a smoke that kills on the
// first AGENT-READY of round 2 truncates the pair and the gate reads the warm
// round's warmup-done as MISSING -> HANG (exit 1). Round 1 had the settle from
// F14; round 2 was added later (D6) without it, so every run whose warmup took
// longer than the 2s poll gap went red on the warm round. A fast machine wins
// the race (real runs measured 614-863ms warmup-done), which is exactly why it
// read as "warmup never fires" rather than "the harness cuts it short".
//
// The pins are call-site counts, not text matches: one shared settle helper
// must be invoked from BOTH rounds. A future edit that drops either call, or
// inlines a second copy that drifts from the budget-derived window, fails here.
test("smoke rounds: both rounds settle for the warmup pair before killing the app (F57)", () => {
  const mac = readFileSync(join(here, "scripts", "perf-smoke-mac.sh"), "utf8");
  const ps1 = readFileSync(join(here, "scripts", "perf-smoke-win.ps1"), "utf8");

  // mac: one helper, called once per round
  assert.ok(/^settle_warmup\(\) \{/m.test(mac), "mac: settle_warmup is a single shared helper");
  const macCalls = [...mac.matchAll(/^\s*settle_warmup\s+"([^"]+)"/gm)].map(m => m[1]);
  assert.equal(macCalls.length, 2, `mac: settle_warmup runs in exactly two rounds (found: ${macCalls.join(", ")})`);
  assert.ok(/round 1/.test(macCalls.join()), "mac: round 1 settles");
  assert.ok(/round 2/.test(macCalls.join()), "mac: round 2 settles (the F57 fix)");

  // win: same shape, same two rounds
  assert.ok(/function Settle-Warmup/.test(ps1), "win: Settle-Warmup is a single shared helper");
  const winCalls = [...ps1.matchAll(/Settle-Warmup\s+"([^"]+)"/g)].map(m => m[1]);
  assert.equal(winCalls.length, 2, `win: Settle-Warmup runs in exactly two rounds (found: ${winCalls.join(", ")})`);
  assert.ok(winCalls.some(c => /round 2/.test(c)), "win: round 2 settles (the F57 fix)");

  // the window derives from the judged budget in both, not a literal
  assert.ok(/sessions\.warm\['warmup-done'\]\.hangMs/.test(mac), "mac: the window is the budget's own warmup-done hangMs");
  assert.ok(/sessions\.warm/.test(ps1) && /warmup-done/.test(ps1), "win: the window is the budget's own warmup-done hangMs");
  // and the settle precedes the kill: waiting AFTER the kill would be pointless
  for (const [name, src, callRe, killRe] of [
    ["mac", mac, /settle_warmup\s+"round 2"/, /kill_app_tree\s+"\$APP_PID"/],
    ["win", ps1, /Settle-Warmup\s+"round 2/, /Kill-AppTree\s+\$script:AppProc/],
  ]) {
    const callIdx = src.search(callRe);
    // the first tree-kill that follows the round-2 settle call
    const tail = src.slice(callIdx);
    const killIdx = tail.search(killRe);
    assert.ok(callIdx > 0 && killIdx > 0, `${name}: round-2 settle and the kill both exist`);
    assert.ok(killIdx > 0 && callIdx + killIdx > callIdx, `${name}: the round-2 settle runs before the kill`);
  }
});

// --- F58: the throwaway .app copy must NOT inherit com.apple.quarantine.
// A quarantined bundle launched outside /Applications stalls inside dyld's
// first-launch policy check: _dyld_start, ~32KB RSS, zero stdout, zero log
// delta until the AGENT-READY budget burns out -> exit 6, which reads
// exactly like a product hang. The copy is our own bytes, never a download,
// so ditto --noqtn is the honest transfer. Static pin: `cp -R` cannot strip
// the mark, so its return would silently re-open the stall.
test("smoke copy: the throwaway .app is de-quarantined at copy time (F58)", () => {
  const mac = readFileSync(join(here, "scripts", "perf-smoke-mac.sh"), "utf8");

  assert.ok(/ditto\s+--noqtn\s+"\$APP_SRC"/.test(mac),
    "mac: the .app copy goes through ditto --noqtn (cp -R inherits the quarantine bit)");
  // the regression this pins: cp -R must not come back as the transfer
  assert.ok(!/^\s*cp\s+-R\s+"\$APP_SRC"/m.test(mac),
    "mac: cp -R must not copy the .app (it carries com.apple.quarantine into the throwaway)");
  // ditto's destination semantics differ from cp -R's: ditto copies INTO an
  // existing dir, so the target must name the bundle or the copy lands flat
  // and BIN loses its executable — the -x check right after is the tripwire.
  assert.ok(/ditto\s+--noqtn\s+"\$APP_SRC"\s+"\$APP_DIR\/\$\(basename\s+"\$APP"\)"/.test(mac),
    "mac: ditto's target names the bundle itself (not the containing dir)");
  assert.ok(/\[ -x "\$BIN" \] \|\| die "copied \.app lost its executable/.test(mac),
    "mac: the executable check still guards the copy");
});

// --- the Windows uninstall checker grew the mac checker's -PathsFrom flow
// (the chain now sweeps the SMOKE's throwaway paths by reference, not the
// install gate's tree): {appCopy, dataDir} from smoke-paths.json, the
// wizard-state footprint re-proven, and the BOM-less JSON the node
// consumers require. Static pins — the .ps1 cannot run on macOS. -----
test("win uninstall checker: -PathsFrom sweeps the smoke's throwaway pair; the classic -InstallDir flow survives", () => {
  const ps1 = readFileSync(join(here, "scripts", "perf-uninstall-check-win.ps1"), "utf8");
  const mac = readFileSync(join(here, "scripts", "perf-uninstall-check-mac.sh"), "utf8");
  // the D7 hand-off: {appCopy, dataDir} — the exact keys the mac checker reads
  assert.ok(/PathsFrom/.test(ps1), "-PathsFrom accepts the smoke-paths.json hand-off");
  assert.ok(/appCopy/.test(ps1) && /dataDir/.test(ps1), "the checker reads the same {appCopy, dataDir} pair as the mac twin");
  assert.ok(mac.includes("--paths-from") && mac.includes("appCopy"), "mac parity: the same hand-off keys flow through both checkers");
  // the three residue classes: processes, ports, data footprint — with the
  // smoke flow's wizard-state shape (rail-1 restore re-proven)
  assert.ok(/processes/.test(ps1) && /ports/.test(ps1) && /data-footprint/.test(ps1), "the three S6 residue classes stay");
  assert.ok(/wizard-state\.json/.test(ps1), "S6.3: the smoke flow re-proves the wizard restore (mac's S6.3 shape)");
  // sweep set: install dir OR the smoke's pair — by reference either way
  assert.ok(/sweepRefs/.test(ps1), "the sweep references collect: install dir + appCopy + dataDir");
  // F16 both halves stay: env hand-off for the classic flow, self-tree exclusion
  assert.ok(/SD_INSTALL_DIR_RESIDUE/.test(ps1), "the classic flow keeps the env-var hand-off (F16)");
  assert.ok(/myTree/.test(ps1), "the self-tree exclusion keeps the checker out of its own sweep (F16)");
  // BOM-less D3 output: the node consumers (two-strike, report) bare-JSON.parse
  assert.ok(/UTF8Encoding\(\$false\)/.test(ps1), "uninstall.json is written BOM-less (PS 5.1 utf8 writes a BOM)");
});

// --- the static guard itself is now a shipped tool (ps1-static-guard.mjs):
// the win scripts cannot execute on macOS, so structural hazards (unbalanced
// quotes, .NET -f braces inside node source, BOM-unsafe JSON writes) must
// be caught HERE. Pin the guard passes on all four win scripts — and that
// the guard actually CATCHES each hazard class (a guard that never fires
// is green tape). -----------------------------------------------------
test("ps1 static guard: clean on the four win scripts, and fires on each hazard class", () => {
  const guard = join(here, "scripts", "ps1-static-guard.mjs");
  const winScripts = [
    "perf-smoke-win.ps1",
    "perf-local-metrics-win.ps1",
    "perf-uninstall-check-win.ps1",
    "perf-install-gate-win.ps1",
  ];
  // clean pass on the real scripts
  for (const s of winScripts) {
    const res = spawnSync(process.execPath, [guard, join(here, "scripts", s)], { encoding: "utf8" });
    assert.equal(res.status, 0, `${s}: ${res.stderr}`);
  }
  // each hazard class fires (write a file with exactly one hazard)
  const hazards = [
    { name: "unbalanced single quotes", body: "$x = 'abc\n" },
    { name: "BOM-unsafe json write", body: "Set-Content -Path x.json -Encoding utf8\n" },
    { name: "-f braces in node source", body: "node -e (\"console.log({0})\" -f 1)\n" },
    { name: "node -p double print", body: "node -p \"console.log(1)\"\n" },
  ];
  const dir = tmp();
  try {
    for (const h of hazards) {
      const p = join(dir, h.name.replace(/\W+/g, "-") + ".ps1");
      writeFileSync(p, h.body);
      const res = spawnSync(process.execPath, [guard, p], { encoding: "utf8" });
      assert.notEqual(res.status, 0, `hazard "${h.name}" must fire the guard`);
    }
    // brace balance: a valid block passes; a missing closer fires
    const okBlock = join(dir, "ok-block.ps1");
    writeFileSync(okBlock, "if ($true) {\n  Write-Host hi\n}\n");
    assert.equal(spawnSync(process.execPath, [guard, okBlock], { encoding: "utf8" }).status, 0);
    const badBlock = join(dir, "bad-block.ps1");
    writeFileSync(badBlock, "if ($true) {\n  Write-Host hi\n");
    assert.notEqual(spawnSync(process.execPath, [guard, badBlock], { encoding: "utf8" }).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- R-C16: the install card's metric-curve branch dereferences c.rows[0].
// HONEST SCOPE — read this before trusting the two tests below:
//   On this head the deref is UNREACHABLE through the CLI. The card-level
//   guard at :926 (`if (body.length === 0 && !chatExemptHtml) continue`)
//   fires first: `body` is only ever pushed from `c.rows`, and the only
//   non-row contributor (`chatExemptHtml`) is set for the ⑤ card alone, so
//   an install card with zero rows always exits before the curve block.
//   Measured: a two-sibling chain + `install.json {"rows": []}` writes
//   report.html and exits 0 on the PRE-patch code.
// So these tests do not reproduce a live crash; they pin the SECOND layer.
// Remove both guards in the same edit and the fixture above throws
// `TypeError: Cannot read properties of undefined (reading 'component')` —
// verified. Two guards, one defect: the branch must stay safe on its own
// terms, because the card guard is a rendering heuristic (it grows a
// "nothing measured here" placeholder exactly like ⑤ has) and the moment
// install grows one, the deref is live. The fixture therefore only has to
// reach the branch with a zero-row card; the fix is what keeps it a gap.
test("R-C16: an install card with zero rows is a gap — the report still renders", () => {
  const { parent, dir } = trendFixture();
  try {
    // two measured siblings: the >= 2-run gate is what lets the branch run
    for (const [stamp, ms] of [["20261201-110000", 50000], ["20261201-113000", 60000]]) {
      mkdirSync(join(parent, stamp), { recursive: true });
      writeFileSync(join(parent, stamp, "install.json"), JSON.stringify({
        ...INSTALL_OK,
        rows: [{ component: "install-dit", durationMs: ms, verdict: "ok", budget: 180000, sessionKind: "install" }],
      }));
    }
    // current run: the install gate produced no rows at all
    writeFileSync(join(dir, "install.json"), JSON.stringify({ ...INSTALL_OK, rows: [] }));
    // …but ⑥ measured, so the run is a realistic --skip-smoke / size-only shape
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", residueFiles: 0, residueMB: 0,
      rows: [{ component: "uninstall-residue", durationMs: 0, verdict: "ok", budget: 1, sessionKind: "uninstall" }],
      exitCode: 0,
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `R-C16: a zero-row install card must not crash the report\nstderr: ${res.stderr}`);
    assert.ok(!/TypeError/.test(res.stderr), "no unguarded c.rows[0] dereference reached");
    const html = readFileSync(join(dir, "report.html"), "utf8");
    assert.ok(html.includes("历史趋势曲线"), "the trend section still renders for the measured siblings");
    // the zero-row run is a GAP on the ② curve: the two measured siblings
    // keep their points, nothing is invented for the run that measured none
    const installCard = html.split(`<details class="card trend"`).find((s) => s.includes("② 安装时长"));
    assert.ok(installCard, "the ② trend card renders");
    assert.ok(!/install-dit[\s\S]{0,400}?NaN/.test(installCard), "a gap must never paint as NaN or a zero");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// R-C16, second half: the metric-curve label read c.rows[0].component too.
// Pinned separately because the series guard and the label fallback are two
// derefs in two places — fixing one leaves the other reachable (verified:
// with the :926 card guard removed, the series guard alone stops the throw
// but the label still interpolates `undefined`).
test("R-C16: the install metric-curve label falls back when the card has no rows", () => {
  const { parent, dir } = trendFixture();
  try {
    for (const [stamp, ms] of [["20261201-110000", 50000], ["20261201-113000", 60000]]) {
      mkdirSync(join(parent, stamp), { recursive: true });
      writeFileSync(join(parent, stamp, "install.json"), JSON.stringify({
        ...INSTALL_OK,
        rows: [{ component: "install-dit", durationMs: ms, verdict: "ok", budget: 180000, sessionKind: "install" }],
      }));
    }
    writeFileSync(join(dir, "install.json"), JSON.stringify({ ...INSTALL_OK, rows: [] }));
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", residueFiles: 0, residueMB: 0,
      rows: [{ component: "uninstall-residue", durationMs: 0, verdict: "ok", budget: 1, sessionKind: "uninstall" }],
      exitCode: 0,
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "report.html"), "utf8");
    // the label must not read "undefined（总时长）" — that is what the
    // unguarded template literal printed once the series guard let it through
    assert.ok(!/undefined（总时长）/.test(html), "the label never interpolates an undefined component");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
