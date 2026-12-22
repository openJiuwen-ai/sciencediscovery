// Pins the perf-report-html CLI contract (v14, F19/F20/F21/F24 + v15.1
// F27/F28 fixes): the report's own deliverable must never claim a pass it
// did not measure.
//
//   F19  a directory missing sessions.json/uninstall.json (the documented
//        --skip-smoke shape, a dead smoke) must NOT render 七指标全部通过
//   F24  a size doc with a not-judged row (exit 3) must not wear a green
//        badge; a single-session doc must still render the ④ card; all six
//        metric groups always render, missing ones as not-run
//   F20   --out <path> before the directory must not swallow the directory
//   F21   a not-run card renders its reason (why the metric is missing)
//   F27  an all-skipped ⑤ (the no-chat smoke exemption — every local run
//        and every scheduled smoke) is NOT a measurement: the banner must
//        say 未测完, not 七指标全部通过, while the exemption is relayed
//   F28  the meta counters count each row ONCE — a session summary covers
//        the api rows too, and the ⑤ block counts those again; one hanging
//        api row must read "hang 1", never "hang 2"
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

// Tag-stripped view of the report. Several assertions look for a PHRASE that
// the renderer wraps in inline markup (不是 sits inside a <b>), so matching
// against raw HTML fails on the tags between the words and would pass only
// because the sentence happened to be unformatted.
function stripTags(html) {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    // Component keys carry "->" (idle:enqueue->schedule) and the renderer
    // escapes the ">", so an unescaped view is what the text assertions need.
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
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
// [SD-PERF] 7th metric (prompt-size): the exact row shape
// perf-metrics-files.promptSizeRows() writes — big row (chars = system +
// history + tools) plus three part rows, every verdict observed, budget null.
const PROMPT_SIZE_OK = {
  machine: "ci-test", generatedAt: "t", kind: "prompt-size", exitCode: 0,
  rows: [
    { component: "prompt-size", durationMs: 12345, chars: 12345, systemChars: 2345, historyChars: 5000, toolsChars: 5000, messages: 2, verdict: "observed", budget: null, note: "首对话首轮任务请求发出前提示词字符数 = system + history + tools（messages 2 条）；仅 hyperbot 后端；一期仅观测，无数值线" },
    { component: "prompt-size-system", durationMs: 2345, chars: 2345, verdict: "observed", budget: null, note: "system prompt 字符数（最终 systemPrompt.length）" },
    { component: "prompt-size-history", durationMs: 5000, chars: 5000, verdict: "observed", budget: null, note: "history 字符数（消息列表 JSON.stringify 后的长度）" },
    { component: "prompt-size-tools", durationMs: 5000, chars: 5000, verdict: "observed", budget: null, note: "tools 字符数（工具定义 JSON.stringify 后的长度）" },
  ],
};
const writePromptSize = (dir) => writeFileSync(join(dir, "perf-7-prompt-size-win.json"), JSON.stringify(PROMPT_SIZE_OK));

test("F19: a skip-smoke-shaped dir (size+install only) reads 未测完, never 七指标全部通过", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("未测完"), "the headline must name the unmeasured groups");
    assert.ok(!html.includes("七指标全部通过"), "half the metrics were never measured — ALL-OK is the false-green F19 pins");
    assert.ok(html.includes("未测量 5/7"), "the meta line counts the unmeasured groups (③④⑤⑥⑦)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F19: an empty directory reports 未测量 7/7 and still renders all seven cards", () => {
  const dir = tmp();
  try {
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!html.includes("七指标全部通过"));
    assert.ok(html.includes("未测量 7/7"));
    for (const t of ["① 安装包大小", "② 安装时长", "③ 首次初始化", "④ 热启动", "⑤ 首对话", "⑥ 卸载残留", "⑦ 提示词数量"]) {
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!html.includes("七指标全部通过"));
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const sizeCard = html.split('<section class="card"').slice(1).find((s) => s.includes("① 安装包大小"));
    assert.ok(sizeCard, "the size card renders");
    // the CARD badge lives in the header — a row's own ok badge (installer
    // judged ok) is legitimate; the card-level verdict must carry the worst.
    const header = sizeCard.split("<table>")[0];
    // The badge is pinned by its COLOUR and by what it must NOT say — never by
    // the wording it happens to use. The property this test exists for is "an
    // exit-3 card must not read green", which the colour carries; the label is a
    // naming decision that has already changed once (未测量 -> 未判定, so the same
    // verdict key does not wear two names across the two reports). Asserting the
    // literal string would fail on that rename while the guarded property was
    // untouched — the same trap as F22, where asserting a variable's NAME
    // proved nothing about the behaviour behind it.
    //
    // There is deliberately NO assertion that the badge says 未判定: it would sit
    // ahead of the 未测量 one and mask it, so a regression to 未测量 would report
    // "names the verdict it reached" instead of the contradiction it is.
    assert.match(header, /<span class="badge" style="background:#94a3b8/,
      "the card badge must be the not-judged grey (#94a3b8), not 通过 green");
    assert.ok(!header.includes(">通过</span>"), "F24: an exit-3 doc with a not-judged piece must not read green at card level");
    // And the card must NOT claim the group was never measured: it has a
    // measured 554.2MB row under this header. 未测量 belongs to the meta line
    // (which counts whole unmeasured groups), never to a badge over real rows.
    assert.ok(!header.includes("未测量"),
      "a card carrying a measured row must not be labelled 未测量 — that is the F24 contradiction, card level");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // cards[0] is everything before the first card (doctype+css) and carries
    // later cards' text only via the page title — skip it explicitly
    const cards = html.split('<section class="card"').slice(1);
    const warmCard = cards.find((s) => s.includes("④ 热启动") && !s.includes("CI 体系总览"));
    assert.ok(warmCard, "F24: the ④ card must render even when the doc holds only a first session");
    assert.ok(warmCard.includes("未运行（单轮冒烟只测了首次初始化）"), "F21: the not-run card states its reason");
    // ⑤ judged from the first session's api rows (skipped under the no-chat exemption)
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    assert.ok(chatCard.includes("no chat in this session") || chatCard.includes("无对话豁免"), "the exemption note is relayed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the default output is win安装包性能报告.html, not report.html", () => {
  // The two reports live in different directories today, but they must not
  // share a FILENAME: a reader handed "report.html" cannot tell which of the
  // two they are looking at, and a script that copies one into the other's
  // directory silently replaces it. ① = automation (win安装包性能报告.html,
  // G7 rename 2026-12-16 — the Chinese name the owner asked for),
  // ② = real machine (real_report.html).
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, res.stderr);
    const names = readdirSync(dir).filter((f) => f.endsWith(".html"));
    assert.deepEqual(names, ["win安装包性能报告.html"], `default output must be win安装包性能报告.html, saw ${names.join(", ")}`);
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
    assert.ok(!html.includes("七指标全部通过"), "sanity: still honest about unmeasured groups");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the full six-metric shape (all files present, no hang/regression) is the ONLY way to 七指标全部通过", () => {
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
    writePromptSize(dir);
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("七指标全部通过"), "all seven groups judged with real api rows — the one shape that earns the label");
    assert.ok(html.includes("未测量 0/7"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F27: an all-skipped ⑤ (no-chat smoke shape) reads 未测完, never 七指标全部通过", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    // the author's own local-run shape: six files, sessions carry a first
    // session whose api rows are ALL skipped (no chat sent) — the headline
    // used to read 七指标全部通过 while the ⑤ card itself said 未测量.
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
    writePromptSize(dir);
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!html.includes("七指标全部通过"), "F27: ⑤ was exempted, not measured — ALL-OK is the false green");
    assert.ok(html.includes("未测完"), "the banner must name ⑤ as unmeasured");
    assert.ok(html.includes("未测量 1/7"), "the meta counts the exempted ⑤");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // the meta line: `hang N · 口径错误 N · regression N · 未测量 N/7`.
    // 口径错误 sits between hang and regression because perf-gate exits 1 on
    // it exactly as it does on hang — a banner that counted only hang would
    // read 全部通过 over a run the gate rejected.
    const m = html.match(/hang (\d+) · 口径错误 (\d+) · regression (\d+) · 未测量 (\d+)\/7/);
    assert.ok(m, "the meta line renders");
    assert.equal(m[1], "1", "F28: the single hanging api row counts ONCE (session-summary + ⑤-block used to double it)");
    assert.equal(m[2], "0", "no inverted pair in this fixture");
    assert.equal(m[3], "0");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    const rowsHtml = chatCard.split("<tbody>")[1];
    // The component cell now carries a gloss div after the name, so the row
    // no longer ends at `</td>` right after it. The assertion is about how
    // many ROWS carry the component, not about the cell's inner markup.
    const runEnqueueRows = (rowsHtml.match(/<tr>\s*<td>run-enqueue(?:<div class="row-gloss">.*?<\/div>)?<\/td>/g) || []).length;
    assert.equal(runEnqueueRows, 1, "F29: run-enqueue appears exactly ONCE in the ⑤ table (pooling both rounds used to double it)");
    // the ⑤ rows come from ONE session only — the warm round's own
    // measurements must not leak into the ⑤ table
    assert.ok(!rowsHtml.includes("1547"), "the warm round's shell measurement must not leak into ⑤");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F31: all six files present but one not-judged size row reads 未测完, never 七指标全部通过", () => {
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
    writePromptSize(dir);
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!html.includes("七指标全部通过"), "F31: a judged group carrying an unmeasured row must not earn the green banner");
    assert.ok(html.includes("未测完"), "the banner names the partially-unmeasured group");
    assert.ok(html.includes("未测量 1/7"), "the meta counts the group with row-level gaps");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F30: a warm-round api hang never vanishes — merged into ⑤ and counted once", () => {
  const dir = tmp();
  try {
    // the F30 shape: first session judged a full ok chat, warm session's
    // run-enqueue is hang — the F29 one-session selection dropped the warm
    // verdict entirely (banner read 七指标全部通过, meta hang 0).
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // the measured hang is visible in the meta — counted ONCE
    const m = html.match(/hang (\d+) · 口径错误 (\d+) · regression (\d+) · 未测量 (\d+)\/7/);
    assert.ok(m, "the meta line renders");
    assert.equal(m[1], "1", "F30: the warm round's hang must survive the merge (the one-session selection dropped it)");
    assert.equal(m[2], "0", "no inverted pair in this fixture");
    assert.ok(!html.includes("七指标全部通过"), "a measured hang can never coexist with the green banner");
    // the ⑤ table shows the merged row ONCE with the worse verdict
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    const rowsHtml = chatCard.split("<tbody>")[1];
    // The component cell now carries a gloss div after the name, so the row
    // no longer ends at `</td>` right after it. The assertion is about how
    // many ROWS carry the component, not about the cell's inner markup.
    const runEnqueueRows = (rowsHtml.match(/<tr>\s*<td>run-enqueue(?:<div class="row-gloss">.*?<\/div>)?<\/td>/g) || []).length;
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
    writePromptSize(dir);
    const res = runReport(dir);
    assert.equal(res.status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // ⑤ is JUDGED: the first round's real ok survives the merge
    const cards = html.split('<section class="card"').slice(1);
    const chatCard = cards.find((s) => s.includes("⑤ 首对话"));
    assert.ok(chatCard, "the ⑤ card renders");
    const rowsHtml = chatCard.split("<tbody>")[1];
    // The component cell now carries a gloss div after the name, so the row
    // no longer ends at `</td>` right after it. The assertion is about how
    // many ROWS carry the component, not about the cell's inner markup.
    const runEnqueueRows = (rowsHtml.match(/<tr>\s*<td>run-enqueue(?:<div class="row-gloss">.*?<\/div>)?<\/td>/g) || []).length;
    assert.equal(runEnqueueRows, 1, "merged: one row per component");
    assert.ok(chatCard.includes("310"), "the first round's measured duration renders");
    // T6: a round that never sent a chat (all skipped) is NOT a second
    // judgement — the note used to print "first 轮判定（warm 轮 skipped）",
    // which read like two verdicts disagreeing about the same component.
    // Only a round that actually judged competes for the note.
    assert.ok(!chatCard.includes("轮 skipped"), "a skipped (no-chat) round carries no judgement note");
    assert.ok(!/first 轮判定（warm 轮|warm 轮判定（first 轮/.test(chatCard), "one judged round only -> no cross-round note");
    // the banner does NOT name ⑤ as unmeasured — the real round judged it
    const m = html.match(/hang (\d+) · 口径错误 (\d+) · regression (\d+) · 未测量 (\d+)\/7/);
    assert.ok(m, "the meta line renders");
    assert.equal(m[4], "0", "⑤ is judged: the warm round's exemption cannot un-judge the first round's measurement");
    // the one shape that earns the green banner: ①②③④⑤⑥⑦ all judged
    assert.ok(html.includes("七指标全部通过"), "a really-chatted round 1 keeps the all-green label earnable");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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

// A single measured run DRAWS its point. This used to assert zero sparklines,
// which was the old `historyRuns.length >= 2` gate talking - and it contradicted
// sparklineSvg, whose own comment says "a lone point renders its dot" and which
// carries a `series.length === 1` branch for exactly that. One run is the point
// that answers "how far is this from its budget?", which is the first thing a
// reader looks for; refusing to draw it hid that answer to protect the word
// "trend". What must NOT happen with one point is the delta narrative: there is
// no prior measurement, so the column stays empty and the title says 本次测量
// (this measurement) rather than 趋势 (trend).
test("trend: a single measured run draws its point, and calls it a measurement not a trend", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    // The renderer writes win安装包性能报告.html on this branch, not
    // report.html: both reports land in the same snapshot directory, and two
    // files sharing a name would make "report 1" and "report 2" indistinguishable.
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // the point is drawn, with its budget line - the reason to draw at all
    const sparks = html.match(/<svg class="spark"/g) || [];
    assert.ok(sparks.length >= 1, `a lone measured point still renders (found ${sparks.length})`);
    assert.ok(html.includes("stroke-dasharray"), "the budget reference line is part of the single-point chart");
    assert.ok(/<circle[^>]+r="2\.2"/.test(html), "the measured value renders as a dot");
    // ...but it does not claim to be a series
    assert.ok(html.includes("本次测量（1 个数据点"), "one run is labelled a measurement, not a trend");
    assert.ok(!html.includes("暂无可比历史 run"), "the old no-history hint no longer fires for a measured run");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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

// The two label forms are sliced literally, never re-zoned: a stamp dir is
// machine-local time and a trend entry's ISO `generatedAt` is UTC. Put both on
// one axis and the points disagree by the UTC offset while claiming the same
// clock. The fixture below is exactly that shape — a stamp-named directory
// ("20261201-120000") that also carries a trend.json, which is what
// `perf-local-metrics.sh` produces once a CI chain is re-chained into it.
// Every tick must then come from the chain's clock (ISO/UTC), including the
// current run's, even though its directory could supply a local stamp.
test("trend: one axis never mixes the ISO/UTC chain clock with a local stamp clock", () => {
  const { parent, dir } = trendFixture(); // dir basename is "20261201-120000"
  try {
    // The current run's docs carry an ISO generatedAt that is NOT the same
    // instant as its directory name, so the two clocks are distinguishable in
    // the output: 2026-12-01T04:00Z vs the dir's 12:00 local reading.
    const currentDoc = { ...INSTALL_OK, generatedAt: "2026-12-01T04:00:00.000Z" };
    writeFileSync(join(dir, "install.json"), JSON.stringify(currentDoc));
    writeFileSync(join(dir, "trend.json"), JSON.stringify({
      history: [
        {
          runId: 4440000002, sha: "bbb", branch: "main", generatedAt: "2026-11-30T02:00:00Z",
          gates: [{ gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 40000, verdict: "ok" }] }],
          regressions: [], summary: { ok: 1, regression: 0, hang: 0, skipped: 0 },
        },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trendHeader = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];

    // The history point is on the chain clock (UTC as written).
    assert.ok(trendHeader.includes("11-30 02:00"), "the trend entry is labelled from its ISO generatedAt (UTC as written)");
    // The current point must also be on that clock: 04:00 (generatedAt),
    // NOT 12:00 (the directory's local stamp).
    assert.ok(
      trendHeader.includes("12-01 04:00"),
      `the current run is labelled from the same clock as the chain it joins: ${trendHeader}`,
    );
    assert.ok(
      !trendHeader.includes("12-01 12:00"),
      `the local stamp of the current directory must not appear on an ISO/UTC axis: ${trendHeader}`,
    );
    // And the hover title follows the same choice, so the reading stays
    // traceable to the value it came from.
    assert.ok(
      !/title="20261201-120000"/.test(trendHeader),
      "the current point's title names the ISO generatedAt, not the local stamp",
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// F70 (first fallback): the rule above said "one clock per axis", but its own
// fallback broke it. When the current run had no parseable `generatedAt`, the
// label chain fell through to `stampDateLabel(dirname)` — a machine-local
// hour — and drew it on an axis whose other ticks came from UTC. That is the
// same lie in a new place: the tick claims a clock it is not on. A run with no
// reading must say so (当前) instead of borrowing the OTHER clock's.
test("trend: an ISO axis never borrows the local stamp when the current run has no generatedAt", () => {
  const { parent, dir } = trendFixture(); // dir basename is "20261201-120000"
  try {
    // no generatedAt at all — the unstamped local run
    const { generatedAt, ...noStamp } = INSTALL_OK;
    writeFileSync(join(dir, "install.json"), JSON.stringify(noStamp));
    writeFileSync(join(dir, "trend.json"), JSON.stringify({
      history: [{
        runId: 4440000003, sha: "ddd", branch: "main", generatedAt: "2026-11-30T02:00:00Z",
        gates: [{ gate: "install", machine: "ci-test", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 40000, verdict: "ok" }] }],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trendHeader = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];

    assert.ok(trendHeader.includes("11-30 02:00"), "the chain point is on the ISO clock");
    // The local stamp "12-01 12:00" must NOT appear: that reading is on the
    // other clock, and putting it here is exactly the bug.
    assert.ok(
      !trendHeader.includes("12-01 12:00"),
      `F70: a run without generatedAt must not be dated from its local directory stamp on an ISO axis: ${trendHeader}`,
    );
    // It degrades to the clockless placeholder instead — and the raw stamp
    // still rides the title, so the tick stays traceable to its directory.
    assert.ok(trendHeader.includes("当前"), "the current run falls back to 当前 (a point claiming no clock)");
    assert.ok(
      /<title>20261201-120000<\/title>/.test(trendHeader),
      "the directory stamp survives as the hover title — 当前 is not information loss",
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// F70 (second fallback): a legacy chain entry with no parseable timestamp used
// to render its bare runId in the slot every other tick fills with
// "MM-DD HH:MM". "999888777" sitting between two dates reads as a reading of
// the same kind, and on an axis whose whole point is "when" it is noise.
test("trend: a chain entry with no timestamp is not labelled with its run id", () => {
  const { parent, dir } = trendFixture();
  try {
    writeFileSync(join(dir, "install.json"), JSON.stringify({ ...INSTALL_OK, generatedAt: "2026-12-01T04:00:00.000Z" }));
    writeFileSync(join(dir, "trend.json"), JSON.stringify({
      history: [
        {
          runId: 4440000004, sha: "eee", generatedAt: "2026-11-29T01:00:00Z",
          gates: [{ gate: "install", machine: "ci-test", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 38000, verdict: "ok" }] }],
        },
        {
          // legacy shape: an id, no generatedAt
          runId: 999888777, sha: "fff",
          gates: [{ gate: "install", machine: "ci-test", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 41000, verdict: "ok" }] }],
        },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trendHeader = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];

    assert.ok(trendHeader.includes("11-29 01:00"), "the dated entry keeps its date");
    assert.ok(
      !/>999888777</.test(trendHeader),
      `F70: a run id must never be rendered where the axis shows dates: ${trendHeader}`,
    );
    assert.ok(trendHeader.includes("无时间戳"), "the timestamp-less entry says so on the axis");
    // ...and the id it DOES have stays available, just not as an axis reading.
    assert.ok(
      /<title>run 999888777[^<]*<\/title>/.test(trendHeader),
      "the run id survives in the hover title (traceability without polluting the axis)",
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("trend: skipped rows leave gaps — an exemption is never a curve point", () => {
  const { parent, dir } = trendFixture();
  try {
    // run 1: runner-ready measured, run-enqueue measured (chat sent).
    // runner-ready, not shell-boot: the trend lists only the big number's own
    // row and its listed small metrics, and shell-boot is not one (it is a
    // segment of agent-ready). See SUBMETRIC_OF in perf-report-html.mjs.
    mkdirSync(join(parent, "20261201-100000"), { recursive: true });
    writeFileSync(join(parent, "20261201-100000", "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first", summary: { ok: 2, regression: 0, hang: 0, blocked: 0, skipped: 0 },
        rows: [
          { component: "runner-ready", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
        ],
      }],
    }));
    // current: chat NOT sent — run-enqueue skipped, runner-ready still measured
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 1 },
        rows: [
          { component: "runner-ready", durationMs: 6400, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first", note: "no chat in this session" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    const firstCard = trend.split(`<details class="card trend"`).find((s) => s.includes("③ 首次初始化"));
    assert.ok(firstCard, "the ③ trend card renders");
    // shell-boot has 2 measured points → a polyline (curve) exists
    const shellBody = firstCard.split("<tbody>")[1];
    assert.ok(shellBody.includes("<polyline"), "runner-ready's two measured points connect as a line");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    // F36's own invariant: the current run is never drawn twice. Per-chart
    // counting: every rendered curve carries exactly the TWO run points
    // (40s, 52s) — a duplicate append would make one of them 3+.
    // (F65 later removed the ② card's folded duplicate chart, so on this
    // single-row fixture the surviving chart is the card-top curve alone;
    // the per-chart equality below is what F36 actually pins and it holds.)
    const chartCircles = (trend.match(/<svg class="(?:spark|bigchart)"[^>]*>[\s\S]*?<\/svg>/g) || [])
      .map((s) => (s.match(/<circle /g) || []).length);
    assert.ok(chartCircles.length >= 2, "the metric curve and the row sparkline both render");
    for (const n of chartCircles) {
      assert.equal(n, 2, "F36: every chart shows two DISTINCT points (40s, 52s) — the duplicate append is gone");
    }
    // the ② card: the metric-level curve is the VISIBLE one (F65 dropped the
    // folded copy of the very same line), component rows below it.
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

// --- F1 (bot review): ⑦ rows in the chain + the report's current-run dedup ---
// A CI artifact dir carries the chain (perf-history-*.json) whose last entry
// IS the current run, plus the current perf-7-prompt-size-*.json. Before the
// chain collected ⑦, the dedup compared unequal row sets and drew the current
// run twice on EVERY curve (F1). These two cases pin both shapes: a chain that
// already carries the ⑦ rows (the fixed writer) and a pre-⑦ chain entry
// (compat window).
const PROMPT_SIZE_CHAIN_ROWS = PROMPT_SIZE_OK.rows.map((r) => ({
  component: r.component, sessionKind: r.sessionKind, durationMs: r.durationMs, verdict: r.verdict,
}));

test("F1: a chain whose last entry IS the current run (with ⑦ rows) draws one current point — html renderer", () => {
  const { parent, dir } = trendFixture();
  try {
    // Previous run: install 40s + an earlier ⑦ sample (10000 chars).
    // Current run: install 52s + the four ⑦ rows (12345 chars).
    const earlierPs = PROMPT_SIZE_CHAIN_ROWS.map((r) => (r.component === "prompt-size" ? { ...r, durationMs: 10000 } : r));
    writeFileSync(join(dir, "perf-history-win.json"), JSON.stringify({
      history: [
        {
          runId: 111, generatedAt: "2026-12-01T10:00:00Z",
          gates: [
            { gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 40000, verdict: "ok" }] },
            { gate: "7-prompt-size", machine: "ci", rows: earlierPs },
          ],
        },
        {
          runId: 222, generatedAt: "2026-12-01T12:00:00Z",
          gates: [
            { gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 52000, verdict: "ok" }] },
            { gate: "7-prompt-size", machine: "ci", rows: PROMPT_SIZE_CHAIN_ROWS },
          ],
        },
      ],
    }));
    writeFileSync(join(dir, "install.json"), JSON.stringify({
      ...INSTALL_OK, machine: "ci", generatedAt: "2026-12-01T12:00:00Z",
      rows: [{ component: "install-dit", durationMs: 52000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    }));
    writePromptSize(dir);
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    // Every curve holds exactly the TWO runs (40s, 52s) — never a third point
    // from appending the current dir again.
    const chartCircles = (trend.match(/<svg class="(?:spark|bigchart)"[^>]*>[\s\S]*?<\/svg>/g) || [])
      .map((s) => (s.match(/<circle /g) || []).length);
    assert.ok(chartCircles.length >= 2, "the ② curve and ⑦ curve both render");
    for (const n of chartCircles) {
      assert.equal(n, 2, "F1: every curve shows exactly two runs — the duplicate append is gone");
    }
    // The ⑦ card is in the trend section and keeps the current point (12345
    // chars) with a real delta against the chain's earlier point.
    const psCard = trend.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("⑦ 提示词数量"));
    assert.ok(psCard, "⑦ keeps a trend card");
    assert.ok(psCard.includes("12345 chars"), "the current ⑦ value is plotted");
    // The ⑦ curve holds exactly two points (10000 → 12345 chars), never three:
    // the current run is not appended a second time.
    const psCircles = (psCard.match(/<svg class="bigchart"[^>]*>[\s\S]*?<\/svg>/g) || [])
      .map((s) => (s.match(/<circle /g) || []).length);
    assert.ok(psCircles.length >= 1, "the ⑦ metric curve renders");
    for (const n of psCircles) assert.equal(n, 2, "F1: the ⑦ curve holds the two distinct runs (10000, 12345)");
    assert.ok(trend.includes("delta-up"), "the 环比 column is alive (12345 vs 10000, not compared against itself)");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("F1 (compat): a pre-⑦ chain entry that IS the current run still dedups, and grafts this run's ⑦ rows", () => {
  const { parent, dir } = trendFixture();
  try {
    // The chain's last entry is this run but predates ⑦ (no prompt-size gate).
    writeFileSync(join(dir, "perf-history-win.json"), JSON.stringify({
      history: [
        { runId: 111, generatedAt: "2026-12-01T10:00:00Z", gates: [{ gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 40000, verdict: "ok" }] }] },
        { runId: 222, generatedAt: "2026-12-01T12:00:00Z", gates: [{ gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 52000, verdict: "ok" }] }] },
      ],
    }));
    writeFileSync(join(dir, "install.json"), JSON.stringify({
      ...INSTALL_OK, machine: "ci", generatedAt: "2026-12-01T12:00:00Z",
      rows: [{ component: "install-dit", durationMs: 52000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    }));
    writePromptSize(dir);
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    // ①–⑥ curves still have 2 points, not 3: dedup holds across the compat window.
    const installCard = trend.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("② 安装时长"));
    const circles = (installCard.match(/<svg class="(?:spark|bigchart)"[^>]*>[\s\S]*?<\/svg>/g) || [])
      .map((s) => (s.match(/<circle /g) || []).length);
    for (const n of circles) assert.equal(n, 2, "F1 compat: the install curve shows the two runs, not three");
    // ...and ⑦ is grafted onto the current entry so its point is drawn (not lost).
    const psCard = trend.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("⑦ 提示词数量"));
    assert.ok(psCard, "⑦ still has a trend card");
    assert.ok(psCard.includes("12345 chars"), "the current ⑦ point is grafted onto the deduped entry");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- F2 (bot review): ⑦'s trend card must not vanish when the doc is absent ---
test("F2: a run with no prompt-size doc renders a ⑦ not-run placeholder card in 历史趋势曲线", () => {
  const { parent, dir } = trendFixture();
  try {
    // The six-metric run shape (jiuwenswarm backend / stub / old package): all
    // of ①–⑥ present, only perf-7-prompt-size-*.json absent.
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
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
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    const psCard = trend.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("⑦ 提示词数量"));
    assert.ok(psCard, "F2: ⑦ keeps a card in 历史趋势曲线 even when no sample exists");
    assert.ok(psCard.includes("not-run-strip"), "F2: the placeholder is the honest not-run strip, not a fabricated curve");
    assert.ok(psCard.includes("未测量"), "F2: the badge says 未测量");
    assert.ok(/perf-7-prompt-size-.*\.json 不存在|无 chars 数值行/.test(psCard), "F2: the not-run reason is carried");
    assert.ok(!/本次测量（1 个数据点/.test(psCard), "F2: a placeholder claims no data point");
    // the current table and the trend section agree: 未测量 1/7 for this dir
    assert.ok(html.includes("未测量 1/7"), "the meta line counts ⑦ as unmeasured");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("F3 (zhaozhaozz / bot): a history-only ⑦ (earlier chain point, no ⑦ doc this run) still renders the ⑦ card with its history curve", () => {
  const { parent, dir } = trendFixture();
  try {
    // The current dir has no perf-7-prompt-size-*.json, but an earlier chain
    // entry carries a numeric ⑦ point (10000 chars). The card must NOT be
    // skipped by the empty guard: it renders the card-top metric curve with a
    // gap for the current run, plus the "本次未测量" note explaining the gap.
    const earlierPs = PROMPT_SIZE_CHAIN_ROWS.map((r) => (r.component === "prompt-size" ? { ...r, durationMs: 10000 } : r));
    writeFileSync(join(dir, "perf-history-win.json"), JSON.stringify({
      history: [
        {
          runId: 111, generatedAt: "2026-12-01T10:00:00Z",
          gates: [
            { gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 40000, verdict: "ok" }] },
            { gate: "7-prompt-size", machine: "ci", rows: earlierPs },
          ],
        },
        {
          runId: 222, generatedAt: "2026-12-01T12:00:00Z",
          gates: [
            { gate: "install", machine: "ci", rows: [{ component: "install-dit", sessionKind: "install", durationMs: 52000, verdict: "ok" }] },
          ],
        },
      ],
    }));
    writeFileSync(join(dir, "install.json"), JSON.stringify({
      ...INSTALL_OK, machine: "ci", generatedAt: "2026-12-01T12:00:00Z",
      rows: [{ component: "install-dit", durationMs: 52000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    }));
    // no writePromptSize(dir): the current run has no ⑦ doc
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    const psCard = trend.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("⑦ 提示词数量"));
    assert.ok(psCard, "F3: ⑦ keeps its trend card when only an earlier run has a ⑦ point");
    assert.ok(psCard.includes("10000 chars"), "F3: the history curve keeps the earlier ⑦ point");
    assert.ok(psCard.includes("not-run-strip"), "F3: the gap for the current run is explained by a strip");
    assert.ok(psCard.includes("本次未测量"), "F3: the strip says this run was not measured (not a zero)");
    assert.ok(!psCard.includes("未运行（1 个 run 均无 ⑦ 采样）"), "F3: it is not the all-runs-not-run placeholder");
    // the card-top metric curve draws the one history point (gap at the current run)
    const psCircles = (psCard.match(/<svg class="bigchart"[^>]*>[\s\S]*?<\/svg>/g) || [])
      .map((s) => (s.match(/<circle /g) || []).length);
    assert.ok(psCircles.length >= 1 && psCircles.every((n) => n === 1), `F3: the ⑦ curve holds the single history point, got ${JSON.stringify(psCircles)}`);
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("② 安装时长"), "the current run's cards still render");
    // same one level deeper: rows is an object inside a well-shaped gate
    writeFileSync(join(dir, "trend.json"), JSON.stringify({ history: [{ runId: 1, gates: [{ rows: {} }] }] }));
    const res2 = runReport(dir);
    assert.equal(res2.status, 0, `stderr: ${res2.stderr}`);
    const html2 = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    // F65 removed the expander from single-row cards (① ②): there the fold
    // held a second copy of the card-top curve. The expander's real home is a
    // multi-row card, so the session fixture below is what exercises it.
    const sess = (boot, ui) => JSON.stringify({
      machine: "m", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows: [
        { component: "shell-boot", durationMs: boot, verdict: "ok", budget: 30000, sessionKind: "first" },
        { component: "shell-ui", durationMs: ui, verdict: "ok", budget: 10000, sessionKind: "first" },
      ] }],
    });
    writeFileSync(join(parent, "20261201-110000", "sessions.json"), sess(6000, 2800));
    writeFileSync(join(dir, "sessions.json"), sess(6500, 3000));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    // a solo run keeps the SAME foldable card (its point is worth drawing) but
    // must not present itself as a trend chain - one point has no direction.
    const res2solo = (() => {
      const soloDir = tmp();
      try {
        writeFileSync(join(soloDir, "install.json"), JSON.stringify(INSTALL_OK));
        const r = runReport(soloDir);
        const h = readFileSync(join(soloDir, "win安装包性能报告.html"), "utf8");
        return { status: r.status, html: h };
      } finally {
        rmSync(soloDir, { recursive: true, force: true });
      }
    })();
    assert.equal(res2solo.status, 0, `solo stderr: ${res2solo.stderr}`);
    const soloTrend = res2solo.html.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(soloTrend.includes('class="card trend"'), "a solo run still folds its measurement into a card");
    assert.ok(/本次测量（1 个数据点/.test(soloTrend), "the solo card is titled a measurement, not a trend");
    assert.ok(!soloTrend.includes("暂无可比历史 run"), "the no-history hint does not fire when a point exists");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
      const h2 = readFileSync(join(dir2, "win安装包性能报告.html"), "utf8");
      const t2 = h2.split("历史趋势曲线")[1].split("CI 体系总览")[0];
      const chat2 = (t2.split(`<details class="card trend"`).find((s) => s.includes("⑤ 首对话")) || "");
      assert.ok(chat2, "the ⑤ card renders for measured runs");
      assert.ok(chat2.includes("模型调用"), "measured model rows wear the 模型调用 tag");
      assert.ok(chat2.includes("model-tag"), "the tag class is present");
      // model-dispatch is nested inside first-byte, so only first-byte is a listed
      // small metric (SUBMETRIC_OF); the model cost the trend shows is its row.
      assert.ok(chat2.includes("5.1s"), "the latest model cost value renders");
      assert.ok(!chat2.includes("9.2s"), "the nested model-dispatch row is not charted on its own");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    const html2 = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
  assert.ok(ps1.includes("perf-2-install-duration-win.ps1"), "step 1: the win install gate (wizard-driven, installer-timed)");
  assert.ok(ps1.includes("perf-1-installer-size.mjs"), "step 2: the size gate (node, platform-shared)");
  assert.ok(ps1.includes("perf-smoke-win.ps1"), "step 3: the win smoke — the ③④⑤ session chain on real win hardware");
  assert.ok(ps1.includes("perf-6-uninstall-residue-win.ps1"), "step 4: the win residue check — the user's explicit ask: win needs uninstall");
  assert.ok(ps1.includes("perf-report-html.mjs"), "step 5: the report renderer (one renderer for both platforms)");
  // the D3 collection contract: the same JSON dir + machine tag plumbing
  assert.ok(ps1.includes("SD_PERF_JSON_DIR"), "the D3 JSON dir env is set for every gate");
  assert.ok(ps1.includes("SD_PERF_MACHINE"), "the machine tag rides every JSON — the trend chain splits mac/win curves on it");
  assert.ok(/perf-local\\?\$?stamp/.test(ps1) || ps1.includes("perf-local"), "output lands under release/perf-local/<stamp> — the same sibling-scan chain");
  // the residue hand-off rides the smoke's scan-targets file (the mac
  // chain's exact flow) — the checker sweeps the smoke's throwaway paths
  // by reference, never the checker's own argv
  assert.ok(ps1.includes("perf-6-residue-scan-targets-win.json"), "the residue check feeds off the scan-targets hand-off (D7)");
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
  // rail 3 is sliced out by several assertions below, so the slice is taken in
  // one place — a second copy of the same indexOf pair could drift from the
  // first and quietly assert against a different region.
  const rail3For = (src) => src.slice(src.indexOf("# --- rail 3"), src.indexOf("# --- throwaway dirs"));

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

  // rail 3, what it must NOT do: treat the installer's own detached probes as a
  // running app. installer.nsh launches this very exe in ELECTRON_RUN_AS_NODE
  // mode (probe 3 at :749, probe 5 at :816, install_prewarm_sentinel.ps1:90), and
  // D5 exits on the installer PROCESS while they live on — so the first Windows
  // CI job that ever reached this step died on "a ScienceDiscovery instance is
  // already running (pid 7848)" (run 48703667908). A name-only match is the
  // defect; these pin that the probes are told apart from a real instance.
  //
  // The classification is deliberately one-sided. Probe 5's own script name is
  // the only argv that is safely a probe: probe 3 and the sentinel launch the
  // BARE exe, which is exactly what a user double-clicking the app produces, so
  // "bare exe" must keep counting as real — letting it through would reintroduce
  // the launch losing the single-instance lock, which is the thing rail 3 exists
  // to prevent. Unreadable command lines count as real for the same reason.
  assert.ok(/frozen-verify-probe\\\.cjs/.test(ps1),
    "rail 3: the installer's frozen-verify probe is recognised by its own script argument");
  assert.ok(/Get-CimInstance Win32_Process/.test(ps1),
    "rail 3: the probe's argv is read from Win32_Process (a parent cannot read a child's environment)");
  assert.ok(/SD_SMOKE_PROBE_WAIT_MS/.test(ps1),
    "rail 3: the wait for the detached probes is bounded and configurable");
  // F22: the env var's NAME being present says nothing about whether the wait is
  // still bounded — the name also appears in the file's own header docs and in
  // the TryParse, so deleting the comparison outright left every suite green
  // (measured: 95/95 on this head). What makes the wait bounded is the
  // comparison INSIDE the loop, and only that can be asserted. Without it a
  // same-named process that never exits polls every 2s until the job times out,
  // instead of failing after 180s with a message that names the pid.
  const waitLoop = rail3For(ps1).slice(rail3For(ps1).indexOf("while ($true)"));
  assert.match(waitLoop, /UtcNow\s+-ge\s+\$probeDeadline/,
    "rail 3: the probe wait must compare the clock against $probeDeadline INSIDE the while loop — the bound, not just its name");
  // The branch body may carry statements before the break (F26 records that the
  // bound expired), so this matches "break somewhere in the branch" rather than
  // "break immediately after the condition". What must not regress is a
  // deadline that is only COMPUTED: that leaves the loop polling until the job
  // times out instead of leaving after 180s.
  assert.match(waitLoop, /UtcNow\s+-ge\s+\$probeDeadline\s*\)\s*\{[^}]*?\bbreak\b/,
    "rail 3: reaching the deadline must break the loop, not merely be computed");
  // F26: the bound expiring is a real outcome — the smoke launches anyway and
  // the probe may still be hashing inside metric 3. The comment used to claim
  // the wait "keeps the probes' IO off metric 3" flatly, which is more than the
  // code delivers. The code now says so at runtime: the deadline branch records
  // that it fired, and that flag drives a line naming the contention, so a
  // reader can tell a cold start that carried a probe's IO from one that did not.
  assert.match(waitLoop, /UtcNow\s+-ge\s+\$probeDeadline\s*\)\s*\{\s*\$hitDeadline\s*=\s*\$true/,
    "rail 3: taking the deadline branch must record that it fired — the contention note is driven by this flag");
  assert.match(rail3For(ps1), /if \(\$hitDeadline\)\s*\{[\s\S]{0,600}?Write-Host[^\n]*metric 3/,
    "rail 3: a run whose probe wait hit its bound must print that metric 3 may carry the probe's disk contention");
  assert.ok(!/It also keeps the probes' IO off metric 3:/.test(ps1),
    "rail 3: the comment must not state the IO guarantee unconditionally — the deadline branch is exactly the case where it does not hold");
  // A bare exe must NOT be classified as a probe: no rule may treat "no
  // arguments" as safe. Every `continue` that skips a process has to be one of
  // exactly two kinds, and each has to be gated on what it claims:
  //
  //   1. the frozen-verify-probe one, gated on that script name;
  //   2. the F23 one, gated on TWO independent reads agreeing the pid is gone.
  //
  // Counting continues alone is no longer the property — an ungated third
  // `continue` anywhere in rail 3 would let a real instance through, which is
  // the thing rail 3 exists to prevent.
  const rail3 = rail3For(ps1);
  assert.ok(rail3.length > 0, "rail 3 block must be locatable");
  const continues = rail3.match(/continue/g) ?? [];
  assert.equal(continues.length, 2,
    "rail 3: exactly two skips are allowed — the frozen-verify probe and the confirmed-exited pid; any other lets a real instance through");
  assert.ok(/frozen-verify-probe\\\.cjs'\)\s*\{[\s\S]{0,400}?continue/.test(rail3),
    "rail 3: the probe skip must be gated on the frozen-verify-probe script name");
  // F23's skip must not be reachable on a single signal. $null from WMI means
  // both "the process is gone" and "this query could not read it", and the
  // second must stay fail-closed — so the skip requires Get-Process to agree.
  assert.match(rail3, /\$null\s+-eq\s+\$cim[\s\S]{0,400}?Get-Process\s+-Id[\s\S]{0,200}?\$null\s+-eq\s+\$still[\s\S]{0,200}?\$gone\s*=\s*\$true/,
    "rail 3: a pid may only be dropped as exited when WMI AND Get-Process both fail to see it");
  assert.ok(!/\$null\s+-eq\s+\$cim\s*\)\s*\{\s*\$gone\s*=\s*\$true/.test(rail3),
    "rail 3: a single $null from WMI must never be enough to drop a process — an unreadable command line is not an exited one");
  // F25: the two fail-closed paths the F23 commit MESSAGE claims were never
  // pinned. Measured on this head: `catch { $gone = $true }` left all four win
  // suites green (69/12/7/6), and so did setting $gone inside the non-null $cim
  // branch. Both would let a real instance through — a WMI query that throws, or
  // a process whose command line cannot be read, is exactly what rail 3 exists
  // to catch. A commit message asserting a behaviour is not a test of it.
  //
  // The catch body must stay empty: a query that THROWS is an unreadable
  // command line, which counts as real.
  assert.match(rail3, /\}\s*catch\s*\{\s*\}/,
    "rail 3: the catch body must stay empty — a WMI query that throws is an unreadable command line, which counts as real");
  // And the non-null $cim branch must only read CommandLine, never conclude the
  // process is gone: $cim existing means WMI saw it.
  //
  // The branch is located by LINE, not by a brace-matching regex: a lazy
  // `[\s\S]*?\}\s*else` stops at the FIRST `}` it meets, which is the inner
  // `if ($null -eq $still) { ... }` — so it captured that block's tail and
  // reported the wrong region. Reading lines from the `} else {` that follows
  // the $cim test up to the closing brace at the same indent cannot drift that
  // way, and it fails loudly if the shape changes.
  const rail3Lines = rail3.split("\n");
  const cimTestAt = rail3Lines.findIndex((l) => /\$null\s+-eq\s+\$cim/.test(l));
  assert.ok(cimTestAt >= 0, "rail 3: the $cim null test must be locatable");
  const elseAt = rail3Lines.findIndex((l, i) => i > cimTestAt && /^\s*\}\s*else\s*\{\s*$/.test(l));
  assert.ok(elseAt > cimTestAt, "rail 3: the non-null $cim branch must be an `else` of the $cim test");
  // F27: this used to read a FIXED 3-line window (`slice(elseAt + 1, elseAt + 4)`),
  // which pinned the property only for a branch that happens to be that short.
  // Measured: two comment lines + `$cmdline = $cim.CommandLine` + `$gone = $true`
  // on the 4th line left all 69 tests green, so "WMI seeing the process must
  // never mark it gone" was silently lost the moment anyone extended the branch.
  // The property belongs to the WHOLE branch, so the window is now the branch
  // itself: scan to its own closing brace by depth, and fail loudly rather than
  // quietly narrowing to whatever fits.
  const elseIndent = /^\s*/.exec(rail3Lines[elseAt])[0];
  let depth = 1; // the `{` that ends the `} else {` line
  let closeAt = -1;
  for (let i = elseAt + 1; i < rail3Lines.length; i += 1) {
    const line = rail3Lines[i];
    depth += (line.match(/\{/g) ?? []).length;
    depth -= (line.match(/\}/g) ?? []).length;
    if (depth === 0) { closeAt = i; break; }
  }
  assert.ok(closeAt > elseAt,
    "rail 3: the non-null $cim branch must have a locatable closing brace — a branch whose extent cannot be read must not be asserted over a guessed window");
  assert.equal(/^\s*/.exec(rail3Lines[closeAt])[0], elseIndent,
    "rail 3: the branch must close at the same indent it opened at, or this scan is reading the wrong block");
  const cimNonNull = rail3Lines.slice(elseAt + 1, closeAt).join("\n");
  assert.ok(!/\$gone\s*=\s*\$true/.test(cimNonNull),
    "rail 3: WMI seeing the process must never mark it gone — only the two-read path may");
  assert.match(cimNonNull, /\$cmdline\s*=\s*\$cim\.CommandLine/,
    "rail 3: a readable $cim contributes its command line to the probe check");

  // ③ must measure the shape the owner timed by hand, and the owner's own
  // number decides what that shape is: full hash 30579 ms, stat+size fast tier
  // 219 ms, owner's no-data cold start 18 s. 18 s is LESS than the hash alone,
  // so the span that was timed cannot contain it -- the stamp was present. On
  // Windows probe 5 writes it during the install (measured: 29 s after the
  // install section finished), so a real first launch takes the fast tier too.
  // Deleting it therefore measured a launch no Windows user has.
  //
  // The two assertions this replaces only checked that the STRINGS
  // ".frozen-verified" / ".frozen-verified.inflight" appear somewhere in the
  // file, which stays true as long as the opt-in branch exists. Mutation proof
  // (scripts/tmp-mutate-stamp.mjs, M1): with the whole deletion branch removed,
  // both still passed. A string-presence check cannot tell "the default keeps
  // the stamp" from "the default deletes the stamp".
  //
  // What is asserted instead is the DEFAULT's behaviour, read off the control
  // flow rather than the vocabulary: the deletion is reachable only through a
  // guard that is false unless SD_SMOKE_FORCE_FULL_HASH=1, and the default path
  // waits for the probe to settle instead.
  assert.ok(/\$forceFullHash = \$env:SD_SMOKE_FORCE_FULL_HASH -eq "1"/.test(ps1),
    "win smoke: the stamp deletion is gated on an opt-in env var, so the default keeps the stamp");
  const stampDeleteBlock = ps1.slice(
    ps1.indexOf("optionally drop the install-time probe's stamps"),
    ps1.indexOf("# rail 2: the smoke's copied install logs"),
  );
  assert.ok(stampDeleteBlock.length > 0, "the stamp-deletion block must be locatable");
  const deleteGuardAt = stampDeleteBlock.indexOf("if ($forceFullHash)");
  assert.ok(deleteGuardAt >= 0,
    "win smoke: the deletion must sit inside `if ($forceFullHash)` — outside it, the default run deletes a stamp a real first launch has");
  const afterGuard = stampDeleteBlock.slice(deleteGuardAt);
  const removeAt = afterGuard.indexOf("Remove-Item");
  assert.ok(removeAt >= 0, "the guarded branch must actually contain the removal");
  assert.ok(!/Remove-Item[\s\S]{0,200}\.frozen-verified/.test(stampDeleteBlock.slice(0, deleteGuardAt)),
    "win smoke: no .frozen-verified removal may precede the $forceFullHash guard — that would run on every launch");
  assert.ok(!/installRoot/.test(stampDeleteBlock),
    "the cleanup must touch only the smoke's COPY ($targetRoot), never the D5 install tree ($installRoot)");
  assert.ok(/\$targetRoot/.test(stampDeleteBlock), "the cleanup operates on the copy's root");
  // And the default waits for the probe to settle rather than forcing a shape,
  // so which marker the copy carries is decided by the install, not by the
  // smoke -- and a probe that never settles is reported, not hidden.
  assert.ok(/\$stampSettled/.test(ps1) && /Start-Sleep -Seconds 2/.test(ps1),
    "win smoke: the default waits for the install probe to settle before copying, instead of forcing a shape");
  assert.ok(/install probe did not settle within/.test(ps1),
    "win smoke: a probe that never settles is REPORTED — a silent wait would hide why ③ differs");

  // [SD-PERF-③④] THE COPY + WARM PASS IS GONE — the smoke now launches the
  // INSTALLED tree directly, the way metric 2 and the owner do. The owner's
  // tree had been read end to end by the installer's probe 5 during the
  // INSTALL (outside the timed span); a robocopy copy had been read by nobody,
  // so ③ paid a cold read the owner's launch never paid. The fix was not
  // another compensation pass — it was to stop measuring a tree no user has.
  // Default is direct run; SD_SMOKE_DIRECT_RUN=0 keeps the old copy path for a
  // cross-platform comparison, and it is named in the log.
  assert.ok(/\$directRun = \$env:SD_SMOKE_DIRECT_RUN -ne "0"/.test(ps1),
    "win smoke: direct run of the installed tree is the DEFAULT");
  assert.ok(/DIRECT RUN: launching the installed exe/.test(ps1),
    "win smoke: the direct run is reported, so a run that took the copy path is visible rather than silently different");
  assert.ok(ps1.includes("no copy, no warm pass"),
    "win smoke: the direct run says it does no copy and no warm pass — the compensation was removed with the copy it compensated for");
  // The warm pass must be GONE from the default path: reviving it would put a
  // pass back that only ever existed to repair the copy shape.
  assert.ok(!/warm the copy's file set BEFORE any timed launch/.test(ps1),
    "win smoke: the copy-only warm pass must not come back — the installed tree is already warm from the install probe");
  // The launch must not inherit this shell's Node/Electron session state. A user
  // double-clicking the exe has none of these, and ELECTRON_RUN_AS_NODE=1 turns
  // the packaged Electron into plain Node (no window, app undefined, Node
  // parses argv) — measured here: --remote-debugging-port rejected as a bad
  // option and the process gone within 6 s, which is why an earlier round
  // produced no log delta at all.
  const envBlock = ps1.slice(
    ps1.indexOf("the launch must not inherit this shell's Node/Electron session state"),
    ps1.indexOf("# rail 2: the smoke's copied install logs"),
  );
  assert.ok(envBlock.length > 0, "the session-environment block must be locatable");
  for (const name of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS"]) {
    assert.ok(envBlock.includes(`"${name}"`) && envBlock.includes("Remove-Item"),
      `win smoke: ${name} must be removed before launch — a double-clicked launch does not have it`);
  }
  assert.ok(/cleared inherited session environment/.test(envBlock),
    "win smoke: the cleared variables are REPORTED, so a run that needed them is visible rather than silently different");

  // the chat chain (⑤'s own measurement): every mac step, win spelling
  // chat 1: the HEALTH-200 regex as written in the ps1 (dots escaped PS-style)
  assert.ok(/url=http:\/\/127\\\.0\\\.0\\\.1:\\d\+\/api\/health/.test(ps1), "chat 1: API origin from the run's HEALTH-200 evidence line");
  // chat 1, which match: a relaunched or reconnecting app emits a SECOND
  // HEALTH line on a new port, so the first match is a dead address. Both
  // platforms must therefore take the LAST one — the mac smoke always has
  // (`tail -1`), and the win twin used `[regex]::Match` (first match) until
  // this assertion existed. Pin the choice on both sides, and pin that the
  // win code does not silently fall back to the single-match form.
  assert.ok(
    /grep -o 'url=http:\/\/127\.0\.0\.1:\[0-9\]\*\/api\/health' \| tail -1/.test(mac),
    "chat 1 (mac): the API origin is the LAST HEALTH line in the delta",
  );
  assert.ok(
    /\[regex\]::Matches\(\$delta/.test(ps1) && /\$hits\[\$hits\.Count - 1\]/.test(ps1),
    "chat 1 (win): the API origin is the LAST HEALTH line in the delta, not the first match",
  );
  assert.ok(
    !/\[regex\]::Match\(\$delta/.test(ps1),
    "chat 1 (win): the single-match form is gone — it took the first, possibly dead, origin",
  );
  assert.ok(/secrets\\auth-token/.test(ps1), "chat 2: Bearer token from <dataDir>\\secrets\\auth-token");
  assert.ok(/sd-mock-model\.mjs/.test(ps1) && /listening on 127\\\.0\\\.0\\\.1/.test(ps1), "chat 3: the mock prints its kernel-bound port; smoke waits for the line");
  assert.ok(/openai-chat-completions/.test(ps1), "chat 4: the wire family the API requires (variant names rejected)");
  assert.ok(/effective\.modelId/.test(ps1) && /-ne \$model\.id/.test(ps1), "chat 4: settings PUT round-trip verification (F34 fixture-fault guard)");
  assert.ok(/"status":"\(completed\|failed\|cancelled\|interrupted\)"/.test(ps1), "chat 5: F40 terminal set matches the schema's own RunStatus values");
  // F71b: the budget reader moved out of an inline `node -e` into
  // scripts/read-perf-budget.cjs, because PS 5.1 strips the single quotes
  // before the native call and node then parses the remains as ESM. The
  // segment list and the argv-path rule now live in THAT file — asserting
  // them against perf-smoke-win.ps1 would keep passing on the comment text
  // the move left behind, so a regression in the reader would stay green
  // (review P2 on this head). Pin the real source, and keep one assertion
  // that the .ps1 actually invokes it at both call sites.
  //
  // chat 5, the drain bound: the END-TO-END window budget, not a sum of the
  // eight segment budgets. The old assertion pinned the sum, which was the
  // wrong arithmetic — the segments are nested (agent-build wraps the two
  // skills segments, first-byte contains model-dispatch, recording-done sits
  // in the tail), so summing them counted the same milliseconds more than
  // once and bounded nothing the product actually spends. Both facts are
  // true at once after F71b: the reader keeps the segment list for the
  // callers that still want it, and the .ps1 asks it the WINDOW question.
  // Pin both, and pin that the sum shape cannot bound the drain again.
  const reader = readFileSync(join(here, "scripts", "read-perf-budget.cjs"), "utf8");
  assert.ok(
    /"run-enqueue",\s*"run-schedule",\s*"agent-build",\s*"skills-list",\s*"skills-import",\s*"model-dispatch",\s*"first-byte",\s*"recording-done"/.test(reader),
    "chat 5: the eight api components' list still lives in read-perf-budget.cjs (the F71b move)",
  );
  assert.ok(
    /read-perf-budget\.cjs/.test(ps1) && /first-chat-bound/.test(ps1),
    "chat 5: the drain is bounded by the end-to-end window budget (F39), read through the F71b reader",
  );
  assert.ok(
    !/"chat-bound"\s*\$budgetPath/.test(ps1),
    "chat 5: the eight-segment sum must not bound the drain — it double-counts",
  );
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
  assert.ok(
    reader.includes("process.argv") && /readFileSync\(budgetPath/.test(reader),
    "chat 5: the budget path rides argv — an embedded Windows path throws on \\U \\p \\t escapes (F55); pinned in the reader",
  );
  assert.ok(!ps1.includes('Replace("\\\\", "/")'), "chat 5: the two-character \"\\\\\" Replace is gone — it never matched a single backslash (F55)");
  assert.ok(ps1.includes("$budgetS = [int]($budgetMsVal / 1000)"), "chat 5: the ms sum divides to seconds exactly once — FromSeconds wants seconds, a raw ms bounds ~90 h (F54)");
  assert.ok(ps1.includes("refusing the fallback"), "chat 5: an unreadable budget fails loudly — no silent 325 fallback (F54/F55)");
  // ... and the .ps1 must still reach the reader, at EVERY site. This stays
  // an EXACT set, not a "contains" check: review P2 on this head was that a
  // contract moved out of the .ps1 while the assertions stayed behind, so a
  // site silently appearing or disappearing must turn the test red rather
  // than pass on prose. The third site is Settle-Jw's jw-ready window (F72),
  // which takes a session kind between the mode and the path — the regex
  // captures the mode only, which is all this pin is about. The fourth is
  // Settle-Sidecars' component budget (Issue #2646), which takes the session
  // kind and component name before the path.
  const readerCalls = [...ps1.matchAll(/& node \$budgetReader "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    readerCalls.sort(),
    ["first-chat-bound", "jw-ready", "sidecar-ready", "warmup-done"],
    `chat 5: the smoke reads the budget through read-perf-budget.cjs at every site (found: ${readerCalls.join(", ") || "none"})`,
  );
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
  // the try opens BEFORE every wizard-state mutation: a copy failure must not
  // leave the user's real wizard-state pointing at a deleted throwaway.
  //
  // This used to pin one inline statement (`WriteAllText($existing`). The smoke
  // now sets the two cold starts' preconditions apart, so the mutation lives in
  // helpers — Seed-WizardDone for rounds 1/2, Clear-WizardState for round 0 —
  // called from two different places. The old pin asserted that a particular
  // inline statement exists, which says nothing about the OTHER mutation sites,
  // and it went red on a refactor that moved the statement into a helper WITHOUT
  // moving it outside the try. What the property needs is stated directly: the
  // backup pair is recorded inside the guarded region, and EVERY occurrence of
  // the mutating helpers — definition and call alike, since a call is the only
  // thing that can move above the try — sits after the try opens.
  //
  // The guarded region is anchored on rail 1's own marker, NOT on the first
  // `try {` in the file: the preflight and the log helpers above it open their
  // own try blocks, so `indexOf("try {")` points at a helper's try roughly 120
  // lines above the real one. Measured: a mutant that hoisted Seed-WizardDone
  // above the main try survived that version of this pin, because the call still
  // sat after the helper's try.
  // Both coordinates must live in the SAME string. Stripping comments
  // shortens the text, so an offset taken from the stripped copy cannot be
  // compared against one taken from the raw file — doing that put the helper
  // DEFINITIONS (which sit inside the try) "before" the try and failed the
  // whole suite. The strip exists only to keep a pin from passing on a
  // comment; it must never be mixed with a raw offset.
  const ps1Code = ps1
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const rail1Idx = ps1Code.indexOf("$script:utf8NoBom = New-Object");
  assert.ok(rail1Idx > 0, "rail 1's own first statement is present");
  const tryIdx = ps1Code.lastIndexOf("try {", rail1Idx);
  assert.ok(tryIdx > 0, "the guarded region opens before rail 1");
  const backupIdx = ps1Code.indexOf("$script:Backups +=");
  assert.ok(backupIdx > tryIdx,
    "rail 1: the wizard-state backup pair is recorded inside the guarded region");
  const mutators = ["Seed-WizardDone", "Clear-WizardState"];
  for (const name of mutators) {
    const sites = [...ps1Code.matchAll(new RegExp(name, "g"))].map((m) => m.index);
    assert.ok(sites.length > 0, `rail 1: ${name} exists (the smoke still mutates wizard-state)`);
    for (const at of sites) {
      assert.ok(at > tryIdx,
        `rail 1: every ${name} site is inside the guarded region — a mutation outside the try is not restored on failure`);
    }
    // Being inside the try is not the same as being CALLED. The loop above is
    // satisfied by the helper's own DEFINITION, which sits inside the try, so a
    // mutant that commented out the single call site kept it green — and a
    // smoke that never seeds step=done runs rounds 1 and 2 through the wizard,
    // measuring neither cold start while the gate reports both. (Measured.)
    const calls = [...ps1Code.matchAll(new RegExp(`^\\s*${name}\\b`, "gm"))].map((m) => m.index);
    assert.ok(calls.length > 0,
      `rail 1: ${name} is actually CALLED — a defined-but-uncalled seeder leaves the rounds on the wizard screen`);
    for (const at of calls) {
      assert.ok(at > tryIdx, `rail 1: the ${name} call is inside the guarded region`);
    }
  }

  // evidence hand-offs the chain consumes
  assert.ok(/SD_SMOKE_LOG_OUT/.test(ps1), "SD_SMOKE_LOG_OUT: the judged delta copy the chain tees");
  // SD_SMOKE_DATA_DIR changes the MEASUREMENT PREMISE (warm vs fresh data
  // dir), so it must be documented where a reader looks for the switches,
  // and the chain's own header must mention it too — review P3: the switch
  // shipped in code and was absent from both headers.
  assert.ok(
    /SD_SMOKE_DATA_DIR/.test(ps1) && /SD_SMOKE_DATA_DIR[\s\S]{0,400}?warm/i.test(ps1),
    "SD_SMOKE_DATA_DIR: documented in the smoke's Environment header, not only in the code",
  );
  assert.ok(
    /SD_SMOKE_DATA_DIR/.test(readFileSync(join(here, "scripts", "perf-local-metrics-win.ps1"), "utf8")),
    "SD_SMOKE_DATA_DIR: named in the one-click chain's Environment header too",
  );
  assert.ok(
    /perf-6-residue-scan-targets-win\.json/.test(ps1) && /appCopy/.test(ps1) && /dataDir/.test(ps1),
    "perf-6-residue-scan-targets-win.json: {appCopy, dataDir} hand-off for the residue check (D7)",
  );
  assert.ok(/SD_PERF_JSON_DIR/.test(ps1), "SD_PERF_JSON_DIR: the session docs land for the report");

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

  // Windows Hyperbot packages have no bundled Hyperbot — the smoke must start
  // sd-mock-hyperbot and inject SCIENCE_AGENT_HYPERBOT_* before launch, and
  // must preserve first-chat-sse.log on Die (Package 48001338203 lost it).
  assert.ok(ps1.includes("sd-mock-hyperbot.mjs"), "win hyperbot: smoke starts sd-mock-hyperbot.mjs for external headless");
  assert.ok(/Start-HyperbotFixture/.test(ps1), "win hyperbot: Start-HyperbotFixture before app launch");
  assert.ok(ps1.includes("SCIENCE_AGENT_HYPERBOT_URL"), "win hyperbot: injects SCIENCE_AGENT_HYPERBOT_URL into the app process");
  assert.ok(ps1.includes("SCIENCE_AGENT_HYPERBOT_MODEL"), "win hyperbot: fixed-route MODEL matches the smoke mock model id");
  assert.ok(/Preserve-Evidence/.test(ps1) && ps1.includes("first-chat-sse.log"), "win evidence: Preserve-Evidence copies first-chat-sse.log out of the throwaway dir");
  assert.ok(/try \{ Preserve-Evidence \} catch/.test(ps1), "win evidence: Die calls Preserve-Evidence before exit");

  // [SD-PERF] G7: the smoke records which backend the package carries and which
  // Hyperbot fixture answered the run, and rides both on the scan-targets
  // hand-off the report already reads — so a stub-backed measurement is never
  // read as a bundled-runtime one.
  assert.ok(/function Read-AgentBackend/.test(ps1), "G7: Read-AgentBackend reads resources\\version.json agentBackend");
  assert.ok(ps1.includes("$script:HyperbotFixture = \"stub\""), "G7: the mock stub branch records fixture=stub");
  assert.ok(ps1.includes("$script:HyperbotFixture = \"bundled-runtime\""), "G7: the bundled runtime branch records fixture=bundled-runtime");
  assert.ok(ps1.includes("$script:HyperbotFixture = \"external\""), "G7: an external Hyperbot URL records fixture=external");
  assert.ok(/agentBackend\s*=\s*\$\(if \(\$script:AgentBackend\)/.test(ps1) && /fixture\s*=\s*\$script:HyperbotFixture/.test(ps1),
    "G7: the scan-targets hand-off carries agentBackend + fixture keys");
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
  // win: the read itself lives in read-perf-budget.cjs (F71b); `sessions.warm`
  // survives in the .ps1 only inside the settle-warmup comments, so asserting
  // it there would pin prose, not the read (review P2). Pin the reader's
  // warmup-done branch, and that the .ps1 asks for that mode.
  const readerWarm = readFileSync(join(here, "scripts", "read-perf-budget.cjs"), "utf8");
  assert.ok(
    /sessions\.warm/.test(readerWarm) && /warmup-done/.test(readerWarm),
    "win: the window is the budget's own warmup-done hangMs — pinned in read-perf-budget.cjs",
  );
  assert.ok(ps1.includes('"warmup-done"'), "win: Settle-Warmup asks the reader for the warmup-done budget");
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

// --- F72: warmup-done does NOT imply jw finished. The gate derives jw-ready
// from spawn-jw-app -> IS-UP (lib/parse-perf-timeline.mjs:238), and IS-UP is
// emitted by start-stack.mjs's DETACHED background task that only reaches
// jw-bg-start-settled AFTER the TCP probe loop wins. AGENT-READY and the
// warmup pair come off the app's own api/health path and depend on none of
// that, so a settle keyed on warmup alone can return while jw is still probing
// — killing the tree there truncates the pair and the gate reads jw-ready as a
// HANG that never happened.
//
// Measured on the first Windows run that ever reached round 2 (run 48502664299,
// 2026-12-10): round 2 logged AGENT-READY 08:52:42.758, warmup-done
// 08:52:42.774 (settle returned), gateway-first-tcp 08:52:43.815 — jw finished
// 1.04s AFTER the warmup settle had already returned, so IS-UP never reached the
// judged log. Round 1 escaped only because its first chat takes tens of seconds,
// which incidentally covers the probe loop; round 2 is a pure launch smoke with
// no such tail. The mac twin has NO jw settle at all (settle_warmup is its only
// rail), which is why this pin is win-only — the mac smoke is not in scope of
// this fix and must not be edited to satisfy a win-side assertion.
test("win smoke: Settle-Jw waits for the jw IS-UP pair in BOTH rounds before killing (F72)", () => {
  const ps1 = readFileSync(join(here, "scripts", "perf-smoke-win.ps1"), "utf8");

  // one shared helper, never a per-round inlined copy that can drift
  assert.ok(/function Settle-Jw/.test(ps1), "win: Settle-Jw is a single shared helper");
  const calls = [...ps1.matchAll(/Settle-Jw\s+"([^"]+)"\s+"([^"]+)"/g)].map((m) => ({
    label: m[1],
    kind: m[2],
  }));
  assert.equal(calls.length, 2, `win: Settle-Jw runs in exactly two rounds (found: ${calls.map((c) => c.label).join(", ")})`);
  // the session kind must match the round, or the window is the wrong budget:
  // round 1 judges the FIRST session, round 2 the WARM one.
  assert.deepEqual(
    calls.map((c) => [c.label.replace(/^round\s*/, ""), c.kind]).sort(),
    [["1", "first"], ["2", "warm"]],
    "win: round 1 settles on the first session's jw-ready budget, round 2 on the warm one",
  );

  // The pair it waits for is the one the gate judges by. IS-UP only exists once
  // the probe loop won, so it is the ONLY signal that can close the pair.
  //
  // Everything below is asserted against the Settle-Jw BODY, not the whole
  // .ps1: Settle-Warmup shares the HasExited guard and the 20s floor, so a
  // file-wide match would pass on the warmup helper and silently stop pinning
  // anything about jw.
  const fnIdx = ps1.indexOf("function Settle-Jw");
  const fnEnd = ps1.indexOf("\n  }", fnIdx);
  const body = ps1.slice(fnIdx, fnEnd);
  assert.ok(fnIdx > 0 && fnEnd > fnIdx, "win: Settle-Jw's body can be isolated");
  assert.ok(
    /\\\[SD-PERF\\\] jw IS-UP/.test(body),
    "win: Settle-Jw waits for IS-UP — the event that closes the pair parse-perf-timeline reads jw-ready from",
  );
  assert.ok(
    /\\\[SD-PERF\\\] jw spawn-jw-app/.test(body),
    "win: Settle-Jw checks spawn-jw-app too — a round that never spawned jw has nothing to wait for and must return at once",
  );
  // A round that never spawned jw must NOT burn the whole window: otherwise
  // every SD_SMOKE_NO_CHAT / no-jw run pays the full hang budget for nothing.
  assert.ok(
    /-notmatch\s+"\\\[SD-PERF\\\] jw spawn-jw-app"\)\s*\{\s*return \$true/.test(body),
    "win: no spawn-jw-app in the delta returns immediately — the window is for a pair in flight, not a pair that never started",
  );
  // An exited app must return FALSE, not true: returning true there would
  // mask a genuine jw crash as a healthy settle.
  assert.ok(
    /AppProc\.HasExited\)\s*\{\s*return \$false/.test(body),
    "win: a dead app returns false — a real jw failure stays the gate's verdict instead of being waited out",
  );

  // the window is jw-ready's OWN hang budget, read through the reader (F71b),
  // not a literal: a genuine jw hang must still be reported as a HANG by the
  // gate rather than something the harness silently waits out.
  const reader = readFileSync(join(here, "scripts", "read-perf-budget.cjs"), "utf8");
  assert.ok(
    /mode === "jw-ready"/.test(reader) && /\["jw-ready"\]/.test(reader),
    "win: the reader grows a jw-ready mode that reads sessions.<kind>.jw-ready.hangMs",
  );
  // ... and it must take the path from argv[2], because jw-ready alone is
  // (mode, kind, path). Resolving by "last argument" is the same class of
  // silent misread F71b moved this file out of inline `node -e` to avoid.
  assert.ok(
    /argv\[2\]/.test(reader),
    "win: jw-ready resolves the budget path at argv[2] — the session kind sits between mode and path",
  );
  // a broken read falls to a floor LOUDLY, mirroring Settle-Warmup (F55/F61):
  // the floor exists for a broken NUMBER, not for a broken READ. The WARN
  // string is unique to jw, but the floor line is not — Settle-Warmup has the
  // same shape with $warmupBudget, so scope it to the body.
  //
  // F7: pin the COMPARISON, not just the message. [int]::TryParse writes 0 to
  // the out parameter when parsing fails (measured on PS 5.1), so the original
  // `-lt 0` guard could never be true — the WARN line was unreachable and this
  // message-text assertion passed on a line that could never execute, which is
  // the exact failure mode this test's own comment says it guards against. Every
  // value the reader can legitimately return is > 0, so `-le 0` is the guard
  // that actually fires. Asserting the operator is what makes removing it red.
  assert.ok(
    /if \(\$jwBudget -le 0\)/.test(body),
    "win: a failed read is detected by `-le 0` — `-lt 0` can never fire, because a failed TryParse leaves 0 (F7)",
  );
  assert.ok(
    !/if \(\$jwBudget -lt 0\)/.test(body),
    "win: the unreachable `-lt 0` guard is gone (F7)",
  );
  assert.ok(
    body.includes("WARN: cannot read the jw-ready budget"),
    "win: an unreadable jw-ready budget falls to the 20s floor with a WARN (F55/F61 contract)",
  );
  assert.ok(
    /if \(\$jwBudget -lt 20000\) \{ \$jwBudget = 20000 \}/.test(body),
    "win: the 20s floor applies to a sub-floor number too, not only to a failed read",
  );
  // Settle-Warmup carries the identical idiom and had the same dead branch.
  const warmIdx = ps1.indexOf("function Settle-Warmup");
  const warmEnd = ps1.indexOf("\n  }", warmIdx);
  const warmBody = ps1.slice(warmIdx, warmEnd);
  assert.ok(
    /if \(\$warmupBudget -le 0\)/.test(warmBody),
    "win: Settle-Warmup's copy of the same guard is fixed too — a dead branch there is the same silent 20s (F7)",
  );
  assert.ok(
    !/if \(\$warmupBudget -lt 0\)/.test(warmBody),
    "win: Settle-Warmup's unreachable `-lt 0` guard is gone (F7)",
  );

  // ORDER: the jw settle must run BEFORE the kill, in both rounds. Waiting
  // after the kill would be pointless — the tree is already gone and the
  // delta can no longer grow.
  for (const [label, callRe] of [
    ["round 1", /Settle-Jw\s+"round 1"/],
    ["round 2", /Settle-Jw\s+"round 2"/],
  ]) {
    const callIdx = ps1.search(callRe);
    const tail = ps1.slice(callIdx);
    const killIdx = tail.search(/Kill-AppTree \$script:AppProc/);
    assert.ok(callIdx > 0 && killIdx > 0, `win: ${label} jw settle and the kill both exist`);
    assert.ok(killIdx > 0, `win: ${label} jw settle runs before the kill`);
  }
  // and round 2's jw settle must come AFTER its warmup settle: warmup-done is
  // the cheaper signal and usually already satisfied, so ordering them this way
  // returns at once on the common path.
  const r2WarmIdx = ps1.search(/Settle-Warmup\s+"round 2/);
  const r2JwIdx = ps1.search(/Settle-Jw\s+"round 2"/);
  assert.ok(r2WarmIdx > 0 && r2JwIdx > r2WarmIdx, "win: round 2 settles warmup first, then jw");
});

// --- F71b: read-perf-budget.cjs is the executable replacement for the
// inline `node -e` the PS 5.1 argument parser used to mangle. The static
// pins above prove its SOURCE carries the right segment list and takes the
// path from argv; this one proves it BEHAVES — that the number the smoke
// hands `FromSeconds` is the budget's own sum, so a changed segment, a
// dropped component or a mode typo fails here instead of silently rebounding
// the drain window on a Windows machine we cannot run. (review P2 on this
// head: the contract had moved out of the .ps1 while the assertions stayed
// behind, so nothing exercised the reader at all.)
test("read-perf-budget.cjs: the modes the smoke asks for return the budget's own numbers (F71b)", () => {
  const scriptsDir = join(here, "scripts");
  const readerPath = join(scriptsDir, "read-perf-budget.cjs");
  const budgetPath = join(scriptsDir, "perf-budget.json");
  const run = (...args) =>
    spawnSync(process.execPath, [readerPath, ...args], { encoding: "utf8" });

  // the budget this repo ships, read straight from the file — the expected
  // values are DERIVED, not literals, so a recalibrated budget does not
  // fail the test while a reader regression still does.
  const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
  const SEGMENTS = [
    "run-enqueue", "run-schedule", "agent-build", "skills-list",
    "skills-import", "model-dispatch", "first-byte", "recording-done",
  ];
  const expectedChatBound = SEGMENTS.reduce(
    (sum, c) => sum + (((budget.sessions.first || {})[c] || {}).hangMs || 0),
    0,
  );
  const expectedWarmup =
    ((budget.sessions.warm || {})["warmup-done"] || {}).hangMs || 0;

  // chat-bound = the eight api components' hangMs, summed. This is the value
  // the smoke divides to seconds ONCE and hands to FromSeconds as the drain
  // bound (F54: a raw ms value bounds a stalled stream at ~90 hours).
  const chat = run("chat-bound", budgetPath);
  assert.equal(chat.status, 0, `chat-bound exits 0 (stderr: ${chat.stderr.trim()})`);
  assert.equal(
    chat.stdout.trim(),
    String(expectedChatBound),
    "chat-bound is the sum of the eight api components' hangMs",
  );

  // warmup-done = the warm session's settle window
  const warmup = run("warmup-done", budgetPath);
  assert.equal(warmup.status, 0, `warmup-done exits 0 (stderr: ${warmup.stderr.trim()})`);
  assert.equal(
    warmup.stdout.trim(),
    String(expectedWarmup),
    "warmup-done is the warm session's warmup-done hangMs",
  );

  // first-chat-bound is ABSENT on a budget predating issue #2131's window
  // marker — it must read 0 (the caller decides what that implies), never
  // crash and never invent a bound.
  const firstChat = run("first-chat-bound", budgetPath);
  assert.equal(firstChat.status, 0, `first-chat-bound exits 0 on an absent key (stderr: ${firstChat.stderr.trim()})`);
  assert.equal(
    firstChat.stdout.trim(),
    String((((budget.sessions.first || {})["first-chat-e2e"] || {}).hangMs) || 0),
    "first-chat-bound reads the window budget, absent -> 0",
  );

  // jw-ready (F72) reads the named session kind's own hang budget. It is the
  // settle window the smoke waits on before killing the tree, so it must be
  // the SAME number the gate would judge a genuine hang by.
  for (const kind of ["first", "warm"]) {
    const jw = run("jw-ready", kind, budgetPath);
    assert.equal(jw.status, 0, `jw-ready ${kind} exits 0 (stderr: ${jw.stderr.trim()})`);
    assert.equal(
      jw.stdout.trim(),
      String((((budget.sessions[kind] || {})["jw-ready"] || {}).hangMs) || 0),
      `jw-ready ${kind} is that session kind's own jw-ready hangMs`,
    );
    assert.notEqual(jw.stdout.trim(), "0", `jw-ready ${kind} is a real window on the shipped budget, not a silent 0`);
  }

  // jw-ready's argv shape is (mode, kind, path): a session kind that is not
  // first|warm must be LOUD, never a silent 0 that would collapse the settle
  // window and let the harness kill the tree mid-pair (the F72 race itself).
  const badKind = run("jw-ready", "lukewarm", budgetPath);
  assert.equal(badKind.status, 2, "an unknown session kind exits 2 — a silent 0 would collapse the settle window");
  assert.match(badKind.stderr, /unknown session kind/, "the unknown-session-kind failure names the problem");

  // sidecar-ready (Issue #2646) is session-aware and component-aware: the
  // smoke waits before killing each launch round by the same number the gate
  // judges that session's memory-graph-ready/evolve-ready rows by.
  for (const kind of ["first", "warm"]) {
    for (const component of ["memory-graph-ready", "evolve-ready"]) {
      const sidecar = run("sidecar-ready", kind, component, budgetPath);
      assert.equal(sidecar.status, 0, `sidecar-ready ${kind} ${component} exits 0 (stderr: ${sidecar.stderr.trim()})`);
      assert.equal(
        sidecar.stdout.trim(),
        String((((budget.sessions[kind] || {})[component] || {}).hangMs) || 0),
        `sidecar-ready ${kind} ${component} is that session kind's own component hangMs`,
      );
      assert.notEqual(sidecar.stdout.trim(), "0", `sidecar-ready ${kind} ${component} is a real window on the shipped budget`);
    }
  }
  // The shipped sidecars carry the 45 s budgets the harness settles by; read
  // through the reader they must be those exact values, not a fallback.
  for (const kind of ["first", "warm"]) {
    for (const component of ["memory-graph-ready", "evolve-ready"]) {
      assert.equal(
        (((budget.sessions[kind] || {})[component] || {}).hangMs),
        45000,
        `shipped budget: ${kind} ${component} is the 45 s sidecar window`,
      );
    }
  }
  // sidecar-ready's argv shape is (mode, kind, component, path): missing a
  // positional must be a usage error, and an unknown kind must stay loud.
  const sidecarBadKind = run("sidecar-ready", "lukewarm", "memory-graph-ready", budgetPath);
  assert.equal(sidecarBadKind.status, 2, "sidecar-ready rejects an unknown session kind");
  assert.match(sidecarBadKind.stderr, /unknown session kind/, "and names the bad session kind");
  const sidecarNoComponent = run("sidecar-ready", "first", budgetPath);
  assert.equal(sidecarNoComponent.status, 2, "sidecar-ready without a component+path exits 2");
  assert.match(sidecarNoComponent.stderr, /usage:/, "and shows the sidecar-ready usage line");

  // ... and a missing session kind must not fall through to reading argv[1]
  // as the budget path, which would be a different error for a different
  // reason. Missing kind is a usage error with the usage line.
  const noKind = run("jw-ready", budgetPath);
  assert.equal(noKind.status, 2, "jw-ready without a session kind exits 2");
  assert.match(noKind.stderr, /usage:/, "the missing-session-kind failure shows how to call it");

  // a mode typo must be LOUD: exit 2, not a silent 0 that would zero the
  // bound and let a stalled stream pass.
  const bogus = run("no-such-mode", budgetPath);
  assert.equal(bogus.status, 2, "an unknown mode exits 2 — a silent 0 would zero the bound");
  assert.match(bogus.stderr, /unknown mode/, "the unknown-mode failure names the problem");

  // an unreadable budget is a usage error too — the smoke turns this into
  // its loud "refusing the fallback", so the reader must not swallow it.
  const missing = run("chat-bound", join(scriptsDir, "no-such-budget.json"));
  assert.equal(missing.status, 2, "an unreadable budget exits 2 (the smoke's loud failure)");
  assert.match(missing.stderr, /cannot read/, "the unreadable-budget failure names the path");

  // no args at all is the usage line, also exit 2
  const noArgs = spawnSync(process.execPath, [readerPath], { encoding: "utf8" });
  assert.equal(noArgs.status, 2, "no arguments exits 2 with the usage line");
  assert.match(noArgs.stderr, /usage:/, "the usage line says how to call it");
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
// install gate's tree): {appCopy, dataDir} from the scan-targets file, the
// wizard-state footprint re-proven, and the BOM-less JSON the node
// consumers require. Static pins — the .ps1 cannot run on macOS. -----
test("win uninstall checker: -PathsFrom sweeps the smoke's throwaway pair; the classic -InstallDir flow survives", () => {
  const ps1 = readFileSync(join(here, "scripts", "perf-6-uninstall-residue-win.ps1"), "utf8");
  const mac = readFileSync(join(here, "scripts", "perf-6-uninstall-residue-mac.sh"), "utf8");
  // the D7 hand-off: {appCopy, dataDir} — the exact keys the mac checker reads
  assert.ok(/PathsFrom/.test(ps1), "-PathsFrom accepts the scan-targets hand-off");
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
  assert.ok(/UTF8Encoding\(\$false\)/.test(ps1), "the residue JSON is written BOM-less (PS 5.1 utf8 writes a BOM)");
});

// --- the static guard itself is now a shipped tool (ps1-static-guard.mjs):
// the win scripts cannot execute on macOS, so structural hazards (unbalanced
// quotes, .NET -f braces inside node source, BOM-unsafe writes, non-ASCII in
// a BOM-less file, a clobbered $LASTEXITCODE) must be caught HERE. Pin the
// guard passes on all four win scripts — and that the guard actually CATCHES
// each hazard class (a guard that never fires is green tape). ---------------
test("ps1 static guard: clean on every win script, and fires on each hazard class", () => {
  const guard = join(here, "scripts", "ps1-static-guard.mjs");
  const winScripts = [
    "perf-smoke-win.ps1",
    "perf-local-metrics-win.ps1",
    "perf-6-uninstall-residue-win.ps1",
    "perf-2-install-duration-win.ps1",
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
    // rule 3 covers the WRITE VERB, not the filename: a .log written this way
    // is worse than a .json because the gate's session splitter is ^-anchored
    // and drops the first line, reporting "no perf sessions" (exit 2) for a
    // healthy build. Measured on this machine before the fix.
    { name: "BOM-unsafe log write (Set-Content)", body: "Set-Content -Path smoke-shell.log -Value $d -Encoding utf8\n" },
    { name: "BOM-unsafe log write (Out-File)", body: "$o | Out-File -FilePath $p -Encoding utf8\n" },
    // run 47843509654 (perf-uninstall-check-win): a bare "$name:" inside
    // a double-quoted string is a scope/drive qualifier to PowerShell and
    // a hard ParseError — the D7 step never ran at all
    { name: "bare dollar-colon in dq", body: "Write-Host \"cannot parse $PathsFrom: bad\"\n" },
    // same run, same file: a comma after the last param() entry (with a
    // comment block between the comma and the closing paren) is a
    // ParseError too
    { name: "trailing comma in param", body: "param(\n  [string]$A = \"\",\n  [string]$B = \"\",\n  # comment\n)\nWrite-Host hi\n" },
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
    // rule 7 false-positive guards: the three legal neighbours of a
    // colon inside a double-quoted string must NOT fire
    const okColon = join(dir, "ok-colon.ps1");
    writeFileSync(okColon, "Write-Host \"a ${b}: c $env:TEMP port $p:8080\"\n");
    assert.equal(spawnSync(process.execPath, [guard, okColon], { encoding: "utf8" }).status, 0, "legal colon forms must pass rule 7");
    // rule 8 false-positive guard: a param list without a trailing comma
    // (comment inside, comma between entries only) must NOT fire
    const okParam = join(dir, "ok-param.ps1");
    writeFileSync(okParam, "param(\n  [string]$A = \"\",\n  [string]$B = \"\"\n  # comment before close\n)\nWrite-Host hi\n");
    assert.equal(spawnSync(process.execPath, [guard, okParam], { encoding: "utf8" }).status, 0, "legal param list must pass rule 8");

    // rule 3's NEGATIVE cases — the shapes that must NOT be flagged, because
    // a rule that fires on the correct form is worse than no rule (it would
    // push authors back onto Set-Content). Add-Content does not write a BOM
    // on PS 5.1 (measured: first bytes stay 32 30 32 36), and WriteAllText +
    // UTF8Encoding($false) is the prescribed replacement.
    const clean = [
      { name: "add-content append", body: "Add-Content -Path $p -Value $delta\n" },
      { name: "writealltext no bom", body: "[System.IO.File]::WriteAllText($p, $y, $script:utf8NoBom)\n" },
      { name: "set-content without encoding", body: "Set-Content -Path $p -Value $y\n" },
      { name: "utf8nobom (ps7)", body: "Set-Content -Path $p -Value $y -Encoding utf8NoBOM\n" },
      // rule 9's NEGATIVE cases — the prescribed $LASTEXITCODE shapes. A guard
      // that flagged these would push authors away from the correct form. Both
      // of these are real lines in the shipped scripts (Tee-Run, and the
      // real-chat script's gate step); the first version of rule 9 used a
      // multi-line back-scan and flagged the second one as a defect.
      { name: "pipeline then read (next line)", body: "$out = & $Block 2>&1 | Out-String\n$rc = $LASTEXITCODE\n" },
      { name: "tee-object then read", body: "& node $Gate $JudgeLog 2>&1 | Tee-Object -FilePath $log\n$rc = $LASTEXITCODE\n" },
      // rule 9's widening must stay anchored at COMMAND POSITION. An
      // unanchored `.exe` / `python` token matched inside quoted data and
      // flagged these two correct lines — recorded here because a guard that
      // fires on the prescribed shape is worse than no guard (the same defect
      // rule 9's first version had).
      {
        name: "a .exe inside a quoted string is data, not a call",
        body: '$out = & $Block 2>&1 | Out-String; $note = "see setup.exe for details"; $rc = $LASTEXITCODE\n',
      },
      {
        name: "the word python in a later message",
        body: '$out = & $Block 2>&1 | Out-String\n$rc = $LASTEXITCODE\nWrite-Host "python 3.11 is required"\n',
      },
    ];
    for (const c of clean) {
      const p = join(dir, "clean-" + c.name.replace(/\W+/g, "-") + ".ps1");
      writeFileSync(p, c.body);
      const res = spawnSync(process.execPath, [guard, p], { encoding: "utf8" });
      assert.equal(res.status, 0, `"${c.name}" must NOT fire the guard: ${res.stderr}`);
    }

    // rule 9 POSITIVE cases: a native call interposed between the pipeline and
    // the read. Measured on PS 5.1: this reads the SECOND command's code, so a
    // gate that exits 8 is recorded as 0 and the chain continues past a failure.
    // One line on purpose — the single-line form is the one a back-scan cannot
    // confuse with a correct previous step.
    //
    // The `cmd /c` and `taskkill` rows are the review-P3 case: the first
    // version of this rule only knew the `&`-invoked hosts and the bare
    // `node -e` form, so the shape these scripts actually use for a kill —
    // `cmd /c "taskkill /PID … /T /F"`, four call sites in perf-smoke-win.ps1 —
    // slipped through. Both were verified to clobber the captured code and
    // both reported OK before the widening.
    const clobbers = [
      { name: "ampersand node -e", body: '$out = & $Block 2>&1 | Out-String; & node -e "process.exit(0)"; $rc = $LASTEXITCODE\n' },
      { name: "bare cmd /c", body: '$out = & $Block 2>&1 | Out-String; cmd /c "exit 3"; $rc = $LASTEXITCODE\n' },
      { name: "bare taskkill", body: '$out = & $Block 2>&1 | Out-String; taskkill /PID 1 /F; $rc = $LASTEXITCODE\n' },
      { name: "ampersand git", body: '$out = & $Block 2>&1 | Out-String; & git status; $rc = $LASTEXITCODE\n' },
    ];
    for (const c of clobbers) {
      const p = join(dir, "hazard-lastexitcode-" + c.name.replace(/\W+/g, "-") + ".ps1");
      writeFileSync(p, c.body);
      const res = spawnSync(process.execPath, [guard, p], { encoding: "utf8" });
      assert.notEqual(res.status, 0, `"${c.name}" interposed before the $LASTEXITCODE read must fire the guard`);
      assert.match(res.stderr, /LASTEXITCODE/, `"${c.name}" failure names the hazard`);
    }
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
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
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // the label must not read "undefined（总时长）" — that is what the
    // unguarded template literal printed once the series guard let it through
    assert.ok(!/undefined（总时长）/.test(html), "the label never interpolates an undefined component");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- F59: the report's own hints printed a command that could not run. The
// machine-split notes say `--machine-filter=off`; the parser only accepted
// the two-token form, so a reader who copied the hint out of the report got
// `unknown flag: --machine-filter=off` and exit 2. Every test was green
// because they all used the two-token spelling — the tests covered the
// implementation and never the sentence the user actually reads.
//
// Three assertions, in increasing order of generality:
//   1. both spellings do the same thing
//   2. every `--machine-filter=...` occurrence in the RENDERED html executes
//   3. the usage line names the flag (it omitted it entirely before)
test("F59: --machine-filter=off (the form the report prints) executes, not just --machine-filter off", () => {
  const parent = tmp();
  const dir = join(parent, "20261203-100000");
  mkdirSync(join(parent, "20261201-100000"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  try {
    const mk = (machine, ms) => JSON.stringify({
      machine, generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows: [
        { component: "runner-ready", durationMs: ms, verdict: "ok", budget: 30000, sessionKind: "first" },
      ] }],
    });
    writeFileSync(join(parent, "20261201-100000", "sessions.json"), mk("other-box", 9000));
    writeFileSync(join(dir, "sessions.json"), mk("mac-book", 1100));

    // 1. the `=` form must exit 0 and produce a report
    const eq = runReport(dir, ["--machine-filter=off"]);
    assert.equal(eq.status, 0, `F59: the report's own hint form must run\nstderr: ${eq.stderr}`);
    assert.ok(!/unknown flag/.test(eq.stderr), "F59: no unknown-flag rejection for the documented form");
    const htmlEq = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");

    // …and it must behave like the two-token form, not merely not-crash:
    // both render the full mixed chain, so the other machine's run charts
    const two = runReport(dir, ["--machine-filter", "off"]);
    assert.equal(two.status, 0, `stderr: ${two.stderr}`);
    const htmlTwo = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trendOf = (h) => h.split("历史趋势曲线")[1].split("CI 体系总览")[0];
    assert.ok(trendOf(htmlEq).includes("9.0s"), "the =off form charts the other machine's run too (same as two-token)");
    assert.equal(
      (trendOf(htmlEq).match(/polyline/g) || []).length,
      (trendOf(htmlTwo).match(/polyline/g) || []).length,
      "F59: both spellings produce the same chain, not two different behaviours",
    );

    // 3. the usage line names the flag
    const bad = runReport(dir, ["--machine-filter=bogus"]);
    assert.equal(bad.status, 2, "an invalid value still fails");
    assert.ok(/--machine-filter/.test(bad.stderr + bad.stdout), "F59: usage names --machine-filter (it omitted the flag before)");

    // 2. generality: anything the report PRINTS as `--machine-filter=<v>`
    // must execute. This is the assertion that would have caught the bug
    // that shipped: it looks at the rendered prose, not at the test's own
    // hardcoded flag spelling.
    const autoRun = runReport(dir); // default auto → hints may be printed
    assert.equal(autoRun.status, 0);
    const autoHtml = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const printed = new Set((autoHtml.match(/--machine-filter=[a-z]+/g) || []));
    assert.ok(printed.size > 0, "the report does print the =form hint (this test would be vacuous otherwise)");
    for (const flag of printed) {
      const res = runReport(dir, [flag]);
      assert.equal(res.status, 0, `F59: the report prints "${flag}" but it does not run\nstderr: ${res.stderr}`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- F60: the delta's percent rode Math.round's own sign, so a shrink read
// （-25%）but a growth read （25%）. Unsigned is not neutral here — it is the
// one number the reader scans to learn the direction, and it disagreed with
// the sign printed right next to it in the same span. The F42 comment is
// correct that the percent must not take the WRAPPER sign (that produced
// "--8%"); it needs its own, derived from the same delta so they cannot
// disagree.
test("F60: the delta percent is signed in BOTH directions, matching the value beside it", () => {
  const parent = tmp();
  const dir = join(parent, "20261201-120000");
  mkdirSync(join(parent, "20261201-100000"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  const install = (ms) => JSON.stringify({
    machine: "m", generatedAt: "t", kind: "install", installer: "/x.dmg", exitCode: 0,
    rows: [{ component: "install-dit", durationMs: ms, verdict: "ok", budget: 180000, sessionKind: "install" }],
  });
  try {
    writeFileSync(join(parent, "20261201-100000", "install.json"), install(12000));

    // growth 12s -> 15s: both the value and the percent carry "+"
    writeFileSync(join(dir, "install.json"), install(15000));
    assert.equal(runReport(dir).status, 0);
    let html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(/delta-up">\+3\.0s（\+25%）/.test(html), "F60: growth prints +3.0s（+25%）");
    assert.ok(!/（25%）/.test(html), "F60: no unsigned percent survives in a growth");

    // shrink 12s -> 9s: both carry "-"
    writeFileSync(join(dir, "install.json"), install(9000));
    assert.equal(runReport(dir).status, 0);
    html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(/delta-down">-3\.0s（-25%）/.test(html), "F60: shrink prints -3.0s（-25%）");
    assert.ok(!/（25%）/.test(html), "F60: no unsigned percent survives in a shrink");

    // the generic invariant: inside every delta span, the number of "+"/"-"
    // prefixes before a % equals the sign on the value — the two never
    // disagree. This is what the asymmetry violated.
    for (const m of html.matchAll(/delta-(up|down)">([^<]*)</g)) {
      const [, dirTag, body] = m;
      const pctPart = body.match(/（([+-]?)(\d+)%）/);
      if (!pctPart) continue;
      const pctSign = pctPart[1];
      assert.equal(pctSign, dirTag === "up" ? "+" : "-", `F60: ${dirTag} delta "${body}" has percent sign "${pctSign}"`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- F62: documentation that states a count drifts silently. The README
// said "31 项" while perf-budget.test.ts had 36, and "三域" while the budget
// covered four (shell / stack / jw / api). No test looked at prose, so the
// drift was invisible until a reviewer read the file.
test("F62: the README's stated test count matches the suite it names", () => {
  const readme = readFileSync(join(here, "scripts", "README-perf-budget.md"), "utf8");
  const m = readme.match(/单测（(\d+)\s*项/);
  assert.ok(m, "the README still states a test count (if this moved, update the regex)");
  const stated = Number(m[1]);
  // run the suite the README points at, and read its own total.
  // The env scrub is load-bearing: when this test itself runs under
  // `node --test`, the runner exports NODE_TEST_CONTEXT=child-v8, the child
  // inherits it, and that nested runner exits 0 while writing NOTHING to
  // stdout — so `res.stdout` is empty and the assertion fails with the
  // misleading "the runner printed a test total". Deleting the variable
  // gives the child a normal standalone runner again.
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--test", join(here, "test", "perf-budget.test.ts")],
    { encoding: "utf8", env: childEnv },
  );
  assert.equal(res.status, 0, `the suite the README names must pass\nstderr: ${res.stderr}`);
  // Node's test runner used to print `# tests N`; recent versions print
  // `ℹ tests N` instead. Accept either so F62 does not red on runner chrome.
  const total = res.stdout.match(/^(?:#|ℹ) tests (\d+)$/m);
  assert.ok(total, "the runner printed a test total");
  assert.equal(stated, Number(total[1]), `F62: README says ${stated} 项, suite has ${total[1]}`);
});

// F62b: the domain count in the header. The budget file's own component
// lists are the truth; the prose must agree with them.
test("F62: the README's stated domain count matches the domains in the budget", () => {
  const readme = readFileSync(join(here, "scripts", "README-perf-budget.md"), "utf8");
  const m = readme.match(/([一二三四五六])域/);
  assert.ok(m, "the README still states a domain count");
  const cn = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 }[m[1]];
  const budget = JSON.parse(readFileSync(join(here, "scripts", "perf-budget.json"), "utf8"));
  // Group by the same domains the parser's pair table uses. Names are
  // literal here on purpose: the point is to pin the grouping, and a clever
  // regex over names like `api-ready` (a STACK component, not api-domain)
  // is how the first version of this test got the wrong answer.
  const DOMAINS = {
    // ui-ready and shell-ui are BOTH shell-domain and BOTH end on UI-PAINTED:
    // ui-ready is the launch a user perceives (module-load -> UI-PAINTED) and
    // shell-ui is the render cost inside that window (loadUi-loadURL ->
    // UI-PAINTED). Listing ui-ready here matters because the budget carries a
    // hangMs line for it, so an unlisted entry reads as an orphan.
    //
    // wizard-ui-ready (SD-PERF-③) is the no-user-data twin of ui-ready and is
    // shell-domain for the same reason — its two events are both [perf] lines.
    // It carries a hangMs line too, so leaving it out would read as an orphan
    // and hide the fact that the budget grew a third launch row.
    shell: ["shell-boot", "ui-ready", "wizard-ui-ready", "shell-ui", "warmup-done"],
    // [SD-PERF] G1/G3 hyperbot rows: hyperbot-ready is a stack-domain pair
    // (hyperbot-start -> hyperbot-ready, both emitted by start-stack.mjs);
    // hyperbot-submit / hyperbot-dispatch are api-domain pairs (api stamps
    // emitted by hyperbot-agent.ts / the gateway).
    stack: ["unpack", "runner-ready", "memory-graph-ready", "evolve-ready", "api-ready", "hyperbot-ready"],
    jw: ["jw-ready", "agent-ready"],
    // first-chat-e2e is the end-to-end window the eight segments sit
    // inside — same api domain, and it must be listed here or the orphan
    // check below reads it as an ungrouped component.
    //
    // first-chat-app (SD-PERF-⑤) is the SAME window minus the model segment,
    // so it is api-domain for the same reason: both of its endpoints are api
    // events. It carries a hangMs line, so leaving it out would read as an
    // orphan and hide the fact that the budget grew a derived row.
    //
    // later-chat-e2e / later-chat-app (SD-PERF-⑤b) are the same two shapes
    // for the session's 2nd answered message onward — api-domain, derived from
    // the whole log, hangMs only in every table.
    api: ["run-enqueue", "run-schedule", "agent-build", "skills-list",
      "skills-import", "model-dispatch", "first-byte", "recording-done",
      "first-chat-e2e", "first-chat-app", "later-chat-e2e", "later-chat-app",
      "hyperbot-submit", "hyperbot-dispatch"],
  };
  const all = new Set();
  for (const sess of Object.values(budget.sessions || {})) {
    for (const k of Object.keys(sess)) all.add(k);
  }
  const actual = Object.values(DOMAINS).filter((names) => names.some((n) => all.has(n))).length;
  assert.equal(cn, actual, `F62: README says ${cn} 域, budget carries ${actual}`);
  // and every component must belong to exactly one domain — an unlisted one
  // means the grouping above drifted from the budget file
  const listed = new Set(Object.values(DOMAINS).flat());
  const orphans = [...all].filter((k) => !listed.has(k));
  assert.deepEqual(orphans, [], "F62: every budget component belongs to a named domain");
});

// --- F63/F64: the report is a deliverable a person reads, so its charts and
// its expanders have to work for a person who is not using a mouse.
//   F63  role="img" with no accessible name announced "image" and nothing
//        else; the sparkline claimed role="img" AND aria-hidden="true",
//        a contradiction (meaningful vs ignore-me) that readers resolve
//        inconsistently.
//   F64  the row expander was a mouse-only click handler on a <tr>: not
//        focusable, no keyboard activation, though it already carried
//        aria-expanded — the attribute promised a disclosure widget the
//        keyboard could not reach.
test("F63: every chart is either named or explicitly decorative, never both", () => {
  const { parent, dir } = trendFixture();
  try {
    for (const [stamp, ms] of [["20261201-110000", 50000], ["20261201-113000", 60000]]) {
      mkdirSync(join(parent, stamp), { recursive: true });
      writeFileSync(join(parent, stamp, "install.json"), JSON.stringify({
        ...INSTALL_OK,
        rows: [{ component: "install-dit", durationMs: ms, verdict: "ok", budget: 180000, sessionKind: "install" }],
      }));
    }
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    assert.equal(runReport(dir).status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");

    // every bigchart: role="img" AND an aria-label with real content
    const bigs = html.match(/<svg class="bigchart"[^>]*>/g) || [];
    assert.ok(bigs.length > 0, "the fixture renders big charts");
    for (const tag of bigs) {
      assert.ok(/role="img"/.test(tag), `bigchart lost its role: ${tag}`);
      const label = tag.match(/aria-label="([^"]*)"/);
      assert.ok(label, `F63: bigchart has no aria-label: ${tag}`);
      assert.ok(label[1].trim().length >= 8, `F63: aria-label is not descriptive: "${label[1]}"`);
      assert.ok(!/aria-hidden="true"/.test(tag), `F63: a named chart must not also be hidden: ${tag}`);
    }

    // every sparkline: no role="img" (it is decorative and hidden)
    const sparks = html.match(/<svg class="spark"[^>]*>/g) || [];
    assert.ok(sparks.length > 0, "the fixture renders sparklines");
    for (const tag of sparks) {
      assert.ok(!/role="img"/.test(tag), `F63: a decorative sparkline must not claim role="img": ${tag}`);
      assert.ok(/aria-hidden="true"/.test(tag), `F63: sparkline stays hidden from assistive tech: ${tag}`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("F64: the row expander is focusable, labelled as a button, and answers the keyboard", () => {
  const { parent, dir } = trendFixture();
  try {
    // F65 moved the row expander OFF the single-row cards (① ②): when the
    // card-top curve already plots that one row's series, the fold held a
    // duplicate. The expander's home is the multi-row cards, so the fixture
    // is the ③ session card — two component rows, each with its own chart.
    const sess = (boot, ui) => JSON.stringify({
      machine: "m", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows: [
        { component: "shell-boot", durationMs: boot, verdict: "ok", budget: 30000, sessionKind: "first" },
        { component: "shell-ui", durationMs: ui, verdict: "ok", budget: 10000, sessionKind: "first" },
      ] }],
    });
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    writeFileSync(join(parent, "20261201-110000", "sessions.json"), sess(6000, 2800));
    writeFileSync(join(dir, "sessions.json"), sess(6500, 3000));
    assert.equal(runReport(dir).status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");

    // F67: the expandable rows must stay ROWS. `role="button"` on a <tr> is
    // not a permitted role (ARIA in HTML allows row/heading/cell/gridcell/
    // none), and Chromium acts on it: the rows are exposed as button nodes
    // and their cells degrade to generic containers, so a screen reader loses
    // both the rows and their column association. The control moved inside.
    const expandableRows = html.match(/<tr class="trend-row"[^>]*data-t="[^"]*"[^>]*>/g) || [];
    assert.ok(expandableRows.length > 0, "the fixture renders an expandable row");
    for (const tag of expandableRows) {
      assert.ok(!/role="button"/.test(tag), `F67: a <tr> must not carry role="button": ${tag}`);
      assert.ok(!/tabindex="0"/.test(tag), `F67: the row is no longer the focus stop: ${tag}`);
      assert.ok(!/aria-expanded=/.test(tag), `F67: expanded state belongs on the control, not the row: ${tag}`);
    }

    // the control that DOES carry the state: a real button in the chevron cell,
    // named, with its target wired
    const expanderButtons = html.match(/<button[^>]*class="chev row-chev"[^>]*>/g) || [];
    assert.ok(expanderButtons.length > 0, "F67: the fixture renders an expander button");
    for (const tag of expanderButtons) {
      assert.ok(/aria-expanded="false"/.test(tag), `F67: the button must expose its state: ${tag}`);
      assert.ok(/aria-controls="d-[^"]+"/.test(tag), `F67: the button must name its target: ${tag}`);
      assert.ok(/aria-label="[^"]+"/.test(tag), `F67: the button needs an accessible name: ${tag}`);
      assert.ok(/type="button"/.test(tag), `F67: type=button keeps it out of any enclosing form: ${tag}`);
    }
    assert.equal(
      expanderButtons.length,
      expandableRows.length,
      "F67: every expandable row owns exactly one button",
    );

    // a row WITHOUT a chart must not become a focus stop, and must not offer
    // an expander that opens nothing
    for (const tag of html.match(/<tr class="trend-row"[^>]*>/g) || []) {
      if (!/data-t=/.test(tag)) {
        assert.ok(!/tabindex="0"/.test(tag), `F67: a row with no chart must not be focusable: ${tag}`);
      }
    }

    // F67: Enter/Space reach the control natively now, so the hand-rolled
    // keydown handler is gone — a regression would put it back (and would
    // also mean the report is activating twice per key press).
    assert.ok(!/addEventListener\("keydown"/.test(html), "F67: a real <button> needs no keydown shim");
    assert.ok(!/ev\.key !== "Enter"/.test(html), "F67: the Enter shim must be gone");
    // the click path still toggles, and it drives the button's state
    assert.ok(/addEventListener\("click"/.test(html), "F67: the click path must survive");
    assert.ok(/setAttribute\("aria-expanded"/.test(html), "F67: the toggle must move the button's state");
    // focus visibility: a focusable control with no visible focus ring is
    // only half reachable
    assert.ok(/:focus-visible/.test(html), "F67: focus must be visible");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- F65: the ①/② cards drew the same series twice. Those two cards hold
// exactly one row, so the card-top "metric curve" and the expandable row
// detail were the same line; measured on ②, two identical bigcharts of one
// series. The duplicate that must go is the FOLDED one — 组件明细 defaults
// CLOSED, so dropping the card-top curve instead left the card with no
// visible curve at all until the reader opened a fold (the first attempt at
// this fix did exactly that and was caught by F36). The sum cards (③④⑤)
// keep both: their card-top curve is the per-run sum while the rows below
// are its components, so that pair is information, not repetition.
test("F65: a single-row card curves its series once, in the always-visible slot", () => {
  const { parent, dir } = trendFixture();
  try {
    for (const [stamp, ms] of [["20261201-110000", 50000], ["20261201-113000", 60000]]) {
      mkdirSync(join(parent, stamp), { recursive: true });
      writeFileSync(join(parent, stamp, "install.json"), JSON.stringify({
        ...INSTALL_OK,
        rows: [{ component: "install-dit", durationMs: ms, verdict: "ok", budget: 180000, sessionKind: "install" }],
      }));
    }
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    assert.equal(runReport(dir).status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = html.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("② 安装时长"));
    assert.ok(card, "the ② trend card renders");
    const bigs = (card.match(/<svg class="bigchart"/g) || []).length;
    assert.equal(bigs, 1, `F65: the ② card must render one chart, not a duplicate (found ${bigs})`);
    const sparks = (card.match(/<svg class="spark"/g) || []).length;
    assert.equal(sparks, 1, "the inline sparkline stays (it is the row's at-a-glance form)");
    // the surviving chart is the VISIBLE one: it sits in the card-top
    // metric-curve block, not inside the closed 组件明细 fold. Dropping the
    // visible copy instead would satisfy a bare "one chart" count while
    // leaving the reader with nothing to see — the mistake this pins.
    const beforeFold = card.split('class="trend-rows"')[0];
    assert.ok(beforeFold.includes("<svg class=\"bigchart\""), "F65: the surviving curve is the always-visible card-top one");
    assert.ok(beforeFold.includes("指标曲线 ·"), "F65: the card-top curve keeps its header");
    const afterFold = card.split('class="trend-rows"')[1] || "";
    assert.ok(!afterFold.includes("<svg class=\"bigchart\""), "F65: the fold holds no duplicate of that same line");
    // and the row no longer advertises an expander it cannot open. F67 moved
    // the affordance from a tabindex on the row to a button in the cell, so
    // the check follows it there — asserting on tabindex would now pass
    // vacuously, which is worse than no assertion.
    assert.ok(!/<tr class="trend-row" data-t="[^"]*"/.test(card), "F65: a row with no chart in the fold carries no data-t");
    assert.ok(!/class="chev row-chev"/.test(afterFold), "F65: a row whose chart was dropped offers no expander");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("F65: a multi-row launch card KEEPS its metric curve — the span is a different view", () => {
  // [SD-PERF-③④] ③'s card-top curve is the ONE span the owner times
  // (wizard-ui-ready), while the rows below it are the in-window components.
  // They are different views, so both charts stay.
  const { parent, dir } = trendFixture();
  try {
    const sess = (ms) => JSON.stringify({
      machine: "m", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows: [
        { component: "wizard-ui-ready", durationMs: ms, verdict: "ok", budget: 180000, sessionKind: "first" },
        { component: "shell-ui", durationMs: 3000, verdict: "ok", budget: 10000, sessionKind: "first" },
      ] }],
    });
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    writeFileSync(join(parent, "20261201-110000", "sessions.json"), sess(6000));
    writeFileSync(join(dir, "sessions.json"), sess(6500));
    assert.equal(runReport(dir).status, 0);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = html.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("③ 首次初始化"));
    assert.ok(card, "the ③ trend card renders");
    assert.ok(card.includes("指标曲线 ·"), "F65: the launch card keeps its span curve — it is not a duplicate of any row");
    const bigs = (card.match(/<svg class="bigchart"/g) || []).length;
    assert.ok(bigs >= 2, `F65: span + at least one row chart (found ${bigs})`);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- F66: >6 runs rotate the x labels -40°, but the bottom gutter stayed at
// the 30px it needed for horizontal text. The rotated label projects ~39px
// below its baseline while only 16px remained, so the viewBox clipped it and
// the card's `overflow: hidden` hid the evidence.
test("F66: with more than six runs the x labels get room to rotate", () => {
  const parent = tmp();
  const current = join(parent, "20261208-100000");
  try {
    for (let i = 1; i <= 8; i++) {
      const d = join(parent, `2026120${i}-100000`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "install.json"), JSON.stringify({
        ...INSTALL_OK,
        rows: [{ component: "install-dit", durationMs: 40000 + i * 1000, verdict: "ok", budget: 180000, sessionKind: "install" }],
      }));
    }
    assert.equal(runReport(current).status, 0);
    const html = readFileSync(join(current, "win安装包性能报告.html"), "utf8");

    const rotated = html.match(/transform="rotate\(-40 ([\d.]+) ([\d.]+)\)"/g) || [];
    assert.ok(rotated.length >= 7, "past six runs the labels rotate");

    const svgTag = (html.match(/<svg class="bigchart" viewBox="0 0 640 (\d+)"/) || []);
    assert.ok(svgTag.length, "the bigchart renders");
    const boxH = Number(svgTag[1]);
    assert.ok(boxH > 190, `F66: the box must grow to hold rotated labels (got ${boxH})`);

    // the geometry that actually matters: the label's rotated vertical
    // projection has to fit in the space below its baseline.
    //
    // F68: the old check used 0.55 × font-size per character (38.9px). That
    // is an analytic guess, and a real render in headless Chromium measured
    // 43px for the same string — so the test passed while ~1px of slack
    // remained, and a font with marginally wider digits would clip again.
    // Assert against a deliberately GENEROUS width estimate instead
    // (0.62 × font-size, ≈47px for "12-01 11:00") and require real headroom
    // beyond it. If a future font overflows even this bound, the fix is the
    // gutter, not the constant.
    const CHARS = 11; // "12-01 11:00"
    const FONT = 10;
    const projected = CHARS * FONT * 0.62 * Math.sin((40 * Math.PI) / 180);
    const HEADROOM = 4;
    // F69: and the label has to fit HORIZONTALLY too. `text-anchor="end"`
    // puts the text's right edge on the tick's x and the −40° rotation swings
    // the rest up AND left, so the first tick — which sits on the y-axis
    // gutter — reaches left of the viewBox and loses its leading glyphs. The
    // old check only looked down, so that had never been measured; rendering
    // the eight-run fixture in headless Chromium put the first tick's box at
    // x = −0.49 (a 66.18 × 11.03 label anchored at x = 56).
    //
    // Same discipline as F68: estimate generously rather than exactly, and
    // require headroom. A tick's reach is w·cos40° + h·sin40°; with the
    // measured 66.18 × 11.03 that is 57.8px, so the first tick needs an
    // anchor of at least 57.8 + headroom for its box to stay inside.
    const reach = CHARS * FONT * 0.62 * Math.cos((40 * Math.PI) / 180) + FONT * 1.2 * Math.sin((40 * Math.PI) / 180);
    const xs = rotated.map((m) => Number(m.match(/rotate\(-40 ([\d.]+) ([\d.]+)\)/)[1]));
    const minX = Math.min(...xs);
    assert.ok(
      minX >= reach + HEADROOM,
      `F69: the leftmost rotated tick sits at x=${minX.toFixed(1)} but its label reaches ${reach.toFixed(1)}px left, plus ${HEADROOM}px headroom — the viewBox clips it`,
    );
    for (const m of rotated) {
      const [, , by] = m.match(/rotate\(-40 ([\d.]+) ([\d.]+)\)/);
      const baseline = Number(by);
      const avail = boxH - baseline;
      assert.ok(
        avail >= projected + HEADROOM,
        `F68: label needs ${projected.toFixed(1)}px + ${HEADROOM}px headroom below baseline, only ${avail.toFixed(1)}px available`,
      );
    }
    // The widened left gutter must not squeeze the y-axis ticks out of the
    // box. They are drawn at P.l − 6, right-aligned, so a four-digit reading
    // like "201.6s" (6 chars) starts `padLeft − 6 − 6·font·0.62` from the
    // left edge; the assertion reads the real `text-anchor="end"` y ticks out
    // of the SVG so it cannot drift from the constant.
    const yTicks = [...html.matchAll(/<text x="([\d.]+)" y="[\d.]+" text-anchor="end" class="tick">([\d.]+s|[\d.]+ms)<\/text>/g)];
    assert.ok(yTicks.length >= 4, "the y-axis ticks render (right-aligned, so their left edge is the risk)");
    for (const [, tx, lbl] of yTicks) {
      const start = Number(tx) - String(lbl).length * FONT * 0.62;
      assert.ok(start >= HEADROOM, `F69: y tick "${lbl}" would start at ${start.toFixed(1)}px — the left gutter must hold it (needs ≥ ${HEADROOM}px)`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- the first-chat end-to-end window in the report -------------------------
// The user-facing claim is "the end-to-end time and the component times add
// up". The report is where a reader checks it, so the window row and the
// reconciliation have to be visible there — and the metric-level curve must
// show the WINDOW, never a sum of the nested segments.

const SESSIONS_E2E = {
  // A real ISO generatedAt: the report labels history ticks from it, and a
  // placeholder string leaves the axis clockless (the curve still renders,
  // but this fixture is used by a trend test that needs two dated points).
  machine: "ci-test", generatedAt: "2026-12-01T12:00:00.000Z", toleranceRatio: 1.4,
  sessions: [{
    kind: "first",
    rows: [
      { component: "run-enqueue", durationMs: 100, verdict: "ok", budget: 10000, sessionKind: "first" },
      { component: "agent-build", durationMs: 1500, verdict: "ok", budget: 30000, sessionKind: "first" },
      { component: "first-byte", durationMs: 3000, verdict: "ok", budget: 120000, sessionKind: "first" },
      { component: "first-chat-e2e", durationMs: 12000, verdict: "ok", budget: 180000, sessionKind: "first" },
      // ⑤'s headline row: the window minus the model segment. Without it the
      // metric curve emits NOTHING for this run (see the ⑤ series builder), so
      // every assertion about the curve below would pass against a card that
      // drew no chart at all — the false green this fixture exists to prevent.
      { component: "first-chat-app", durationMs: 11000, verdict: "ok", budget: 180000, sessionKind: "first" },
    ],
    summary: { hang: 0, regression: 0, ok: 5, blocked: 0, skipped: 0 },
    firstChat: {
      windowMs: 12000, sumMs: 12000, residualMs: 0, complete: true, missing: [],
      // The split the ⑤ card prints: window - model = app's own time. A
      // fixture with no modelMs made `acct.appMs` undefined, and the card's
      // hint then rendered "软件自身 undefined" — which no assertion caught,
      // because they only looked for substrings that the fallback also has.
      modelMs: 1000, appMs: 11000, modelCalls: 1,
      modelNames: ["sd-mock"], chatOrdinal: 1, dataDirCold: true,
      parts: [
        { key: "run-enqueue", kind: "segment", ms: 100 },
        { key: "idle:enqueue->schedule", kind: "gap", ms: 100 },
        { key: "agent-build", kind: "segment", ms: 1500 },
        { key: "first-byte", kind: "segment", ms: 3000 },
        { key: "tail:first-byte->run-end", kind: "segment", ms: 7300 },
      ],
      nested: [{ key: "skills-list", inside: "agent-build", ms: 500 }],
    },
  }],
  exitCode: 0,
};

test("⑤ renders the end-to-end window row with only the in-window segments beneath it", () => {
  // [SD-PERF-小指标] (2026-12-19) The card lists the big number's own row and
  // the outermost segments inside the window — nothing else. It used to add a
  // partition table ("整窗 = 各部分之和 … 余量 0ms"), a nesting table and the
  // computed first-chat-app row (window − model). Those existed to explain why
  // the thirteen rows below the number could not be added; with only the
  // non-nested segments listed there is nothing left to reconcile.
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("first-chat-e2e"), "the window must be a visible row, not a hidden artifact");
    // The listed small metrics are the window's outermost segments that this
    // fixture carries (it has no run-schedule row, so none is rendered).
    for (const c of ["run-enqueue", "agent-build", "first-byte"]) {
      assert.ok(html.includes(`<td>${c}`), `${c} is listed under the window`);
    }
    // Nested segments (inside agent-build / first-byte / the tail) and the
    // computed app-time row are not a breakdown of the big number.
    for (const c of ["skills-list", "skills-import", "model-dispatch", "recording-done", "first-chat-app"]) {
      assert.ok(!new RegExp(`<td>(?:<[^>]+>)*${c}<`).test(html), `${c} is not listed as a small metric`);
    }
    assert.ok(!/各部分之和/.test(html), "no partition equality is printed: nothing is being reconciled");
    assert.ok(!/软件自身/.test(html), "the model-removed app time is not shown (a computed row, and meaningless with a mock model)");
    assert.ok(html.includes("不可相加"), "the card still says the listed rows overlap and must not be added");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑤ names the model kind beside its number: a mock run is labelled mock in the banner, the headline and the curve", () => {
  // [SD-PERF-⑤] The owner read "first-chat-app 11.8s / first-chat-e2e 11.8s",
  // asked why removing the model changed nothing, and then: 「需要写清楚是
  // 真实模型还是 mock，不然谁知道」. The run had used the smoke's mock (a 12ms
  // round trip), and the only sentence saying so sat in a hint BELOW the
  // component table. The kind now leads: the banner, the card's headline
  // (next to the big number) and the curve's label all say mock.
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // The banner: read first, so the kind is there before any card is opened.
    assert.match(html, /⑤ 首对话本次使用 <b>mock 模型（打桩，非真实模型）（sd-mock，模型段 1\.0s）<\/b>/,
      "the banner says which model answered ⑤");
    // The headline: the kind is a tag beside the big number, not a hint below.
    // Q1 (2026-12-16): the big number is the WHOLE WINDOW (first-chat-e2e,
    // 12.0s), and first-chat-app (11.0s, 已去除模型) is a small metric listed
    // beneath it — never the big number.
    assert.match(html, /<span class="span-label">首对话整窗（含模型往返）<\/span>\s*<span class="span-value">12\.0s<\/span>\s*<span class="model-kind kind-mock">mock 模型（打桩）<\/span>/,
      "the big number (whole window) wears a mock tag");
    // [SD-PERF-小指标] the model-removed app time is no longer listed (it is a
    // computed row, and with a mock model it restates the window). What must
    // remain is the caveat that a mock window is not comparable to a hand
    // timing — it now rides the headline alone.
    assert.ok(!/软件自身耗时/.test(html), "the model-removed app time is not listed");
    assert.match(html, /mock 几乎不花时间，这个数不能和真实模型的手测整段直接比/,
      "a mock run says its window is not comparable to a real-model timing");
    // The curve: a reader who only sees the chart is told the kind too.
    assert.match(html, /指标曲线 · 首对话整窗（含模型往返 · mock 模型（打桩））/,
      "the curve's label names the mock");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑤ names the model kind beside its number: a real-model run is labelled 真实模型 and carries no mock caveat", () => {
  // The other direction of the same rule (L13): a real provider's run must
  // read 真实模型 everywhere the mock run reads mock, and must NOT carry the
  // mock caveat — a real-model app time IS comparable to the owner's hand
  // timing once the model's own time is taken out of both.
  const dir = tmp();
  try {
    const real = JSON.parse(JSON.stringify(SESSIONS_E2E));
    real.sessions[0].firstChat.modelNames = ["DeepSeek-V4-Pro"];
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(real));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.match(html, /⑤ 首对话本次使用 <b>真实模型（DeepSeek-V4-Pro，模型段 1\.0s）<\/b>/,
      "the banner names the real model");
    assert.match(html, /<span class="model-kind kind-real">真实模型<\/span>/,
      "the big number wears the real-model tag");
    assert.match(html, /指标曲线 · 首对话整窗（含模型往返 · 真实模型）/,
      "the curve's label names the real model");
    assert.doesNotMatch(html, /class="model-kind kind-mock"/, "no mock tag on a real-model run");
    assert.doesNotMatch(html, /mock 几乎不花时间/, "no mock caveat on a real-model run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑤'s metric curve shows the whole window, never a sum of nested segments", () => {
  // The metric-level curve only renders once the history carries more than
  // one run (a single point is not a trend), so this uses the two-run
  // fixture shape the other trend tests use.
  const { parent, dir } = trendFixture();
  try {
    const older = join(parent, "20261201-110000");
    mkdirSync(older, { recursive: true });
    // The two runs must NOT be byte-identical: the report dedupes the current
    // run against a chain entry carrying the same row signature (a trend
    // entry that already IS this run), which would collapse the history to a
    // single point and skip the curve entirely.
    const olderDoc = JSON.parse(JSON.stringify(SESSIONS_E2E));
    olderDoc.sessions[0].rows = olderDoc.sessions[0].rows.map((r) =>
      r.component === "first-chat-e2e" ? { ...r, durationMs: 11000 } : r);
    olderDoc.sessions[0].firstChat = { ...olderDoc.sessions[0].firstChat, windowMs: 11000, sumMs: 11000 };
    writeFileSync(join(older, "sessions.json"), JSON.stringify(olderDoc));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // The label names the quantity the curve plots. ⑤'s big number is the
    // WHOLE WINDOW (first-chat-e2e), so that is what the curve must be
    // labeled with — a label reading another quantity's name would plot one
    // thing under another's name, the exact mismatch this pin prevents.
    // [SD-PERF-小指标] it is never labeled 软件自身耗时: that computed row is no
    // longer a listed metric.
    assert.match(html, /指标曲线 · 首对话整窗（含模型往返[^）]*）/, "the metric curve is labeled as the whole window");
    assert.ok(!/软件自身耗时/.test(html), "the curve is not labeled with the model-removed time");
    assert.match(html, /非各段求和/, "and says outright that it is not a sum of segments");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("an incomplete ledger makes no reconciliation claim", () => {
  // A run whose chat never terminated has no window. The report must not
  // print an equality it cannot back — no residual line at all, and the row
  // itself carries the hang the verdict layer gave it.
  const dir = tmp();
  try {
    const broken = JSON.parse(JSON.stringify(SESSIONS_E2E));
    broken.sessions[0].firstChat = {
      windowMs: null, sumMs: null, residualMs: null, complete: false,
      missing: ["window: first-chat-run-end-mark not in log"], parts: [], nested: [],
    };
    broken.sessions[0].rows = broken.sessions[0].rows.map((r) =>
      r.component === "first-chat-e2e"
        ? { ...r, durationMs: null, verdict: "hang", missing: "to event first-chat-run-end-mark (api) not in log" }
        : r);
    broken.sessions[0].summary = { hang: 1, regression: 0, ok: 3, blocked: 0, skipped: 0 };
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(broken));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!/各部分之和/.test(html), "no equality is printed when the ledger is incomplete");
    assert.ok(html.includes("first-chat-run-end-mark"), "the missing event is named instead");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- three defects found while wiring the real-machine report --------------
//
// Each was visible in the 2026-12-07 run and each is pinned here so the fix
// cannot quietly regress when the real column is worked on again.

test("first-chat-e2e belongs to ⑤, never to the launch cards", () => {
  // The e2e window is the ninth api-domain row but was absent from
  // API_DOMAIN_COMPONENTS, so the ③④ filter (which excluded that list) let it
  // through and the ⑤ filter (which included it) dropped it. Measured on the
  // real run: ④ 热启动 — a warm launch that sent no chat — carried the first
  // chat's window, and ⑤ could not state how long the chat took.
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{
        kind: "first",
        rows: [
          { component: "shell-boot", durationMs: 2100, verdict: "ok", budget: 30000, sessionKind: "first" },
          { component: "first-byte", durationMs: 63, verdict: "ok", budget: 120000, sessionKind: "first" },
          { component: "first-chat-e2e", durationMs: 3601, verdict: "ok", budget: 180000, sessionKind: "first" },
        ],
      }, {
        kind: "warm",
        rows: [
          { component: "shell-boot", durationMs: 1200, verdict: "ok", budget: 30000, sessionKind: "warm" },
        ],
      }],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const cards = html.split("七指标卡片")[1].split("CI 体系总览")[0];
    const cardOf = (t) => (cards.split(`<section class="card">`).find((s) => s.includes(t)) || "");
    assert.ok(cardOf("⑤ 首对话").includes("first-chat-e2e"), "⑤ carries the end-to-end window");
    assert.ok(!cardOf("③ 首次初始化").includes("first-chat-e2e"), "③ must not carry a chat row");
    assert.ok(!cardOf("④ 热启动").includes("first-chat-e2e"), "④ must not carry a chat row");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a budget far from the data stops setting the y scale, and says so", () => {
  // ③'s budget (wizard-ui-ready hang line 180 s) sits far above the measured
  // runs, so letting the budget set yMax spent ~90% of the plot on empty space
  // and flattened every point onto the axis.
  //
  // [SD-PERF-③④] ③'s card-top chart is the ONE span the owner times
  // (wizard-ui-ready), so the fixture carries that row at ~2s against its
  // 180s budget.
  const { parent, dir } = trendFixture();
  try {
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    const rows = (boot) => [
      { component: "wizard-ui-ready", durationMs: boot, verdict: "ok", budget: 180000, sessionKind: "first" },
      { component: "api-ready", durationMs: boot + 300, verdict: "ok", budget: 60000, sessionKind: "first" },
      { component: "shell-ui", durationMs: 3000, verdict: "ok", budget: 15000, sessionKind: "first" },
    ];
    const doc = (boot) => JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows: rows(boot) }],
    });
    writeFileSync(join(parent, "20261201-110000", "sessions.json"), doc(1700));
    writeFileSync(join(dir, "sessions.json"), doc(2100));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("七指标卡片")[0];
    assert.ok(trend.includes("超出本图范围"), "the off-scale budget is stated, never silently missing");
    // the axis follows the data (~2s), not the off-scale budget line (180s)
    const ticks = [...trend.matchAll(/class="tick">([\d.]+)(s|ms)</g)]
      .map((m) => Number(m[1]) * (m[2] === "s" ? 1000 : 1));
    assert.ok(Math.max(...ticks) < 60_000, `the axis must follow the data, got a max tick of ${Math.max(...ticks)}ms`);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("W9③: the 合计 budget line comes from the table, so it cannot move with the measurement", () => {
  // The defect: `row.budget` is hangMs when a row is ok and the regression
  // line when it regressed, so a run that got WORSE swapped a large number for
  // a small one and the dashed reference line DROPPED. The line must be the
  // same for a given budget table whatever was measured.
  const { parent, dir } = trendFixture();
  try {
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    // Same components, same table — only the verdict differs between the runs.
    const rows = (verdict) => [
      { component: "api-ready", durationMs: 9000, verdict, budget: verdict === "ok" ? 60000 : 3920, sessionKind: "first" },
      { component: "shell-boot", durationMs: 5000, verdict, budget: verdict === "ok" ? 30000 : 8638, sessionKind: "first" },
    ];
    const doc = (verdict) => JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows: rows(verdict) }],
    });
    writeFileSync(join(parent, "20261201-110000", "sessions.json"), doc("ok"));
    writeFileSync(join(dir, "sessions.json"), doc("regression"));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("七指标卡片")[0];
    // The 合计 dashed line: api-ready 3920 + shell-boot 8638 = 12558ms,
    // identical in both runs. Under the old mixed sum the two runs differed
    // (90000 vs 12558), so the reference line depended on the measurement.
    const budgetTicks = [...trend.matchAll(/预算 ([\d.]+)(s|ms)/g)]
      .map((m) => Number(m[1]) * (m[2] === "s" ? 1000 : 1));
    assert.ok(budgetTicks.length > 0, "the 合计 card must state its budget");
    for (const t of budgetTicks) {
      assert.ok(t < 20_000, `the 合计 budget must be the regression-line sum (12558ms), got ${t}ms — a hangMs leaked in`);
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("SD-PERF-③: the ③ trend curve is wizard-ui-ready alone — never a sum of the rows", () => {
  // [SD-PERF-③④] Owner 2026-12-15: the card's number IS the span he times
  // (wizard-ui-ready), never the sum of the window's components. The old
  // "合计" line was the sum of the table and swung by tens of seconds between
  // a wizard run and a wizard-less one — not a drift signal, a different
  // launch. This pins the OTHER renderer (real-install-report.mjs has the
  // sibling), because the two must plot the same quantity or their ③ curves
  // stop sharing an axis.
  //
  // Fixture: wizard-ui-ready 18.0s, plus unrelated rows that would have been
  // summed to 44.0s (with ui-ready) or 62.0s (with agent-ready too).
  const { parent, dir } = trendFixture();
  try {
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    const rows = [
      { component: "shell-boot", durationMs: 1000, verdict: "ok", budget: 30000, sessionKind: "first" },
      { component: "wizard-ui-ready", durationMs: 18000, verdict: "ok", budget: 180000, sessionKind: "first" },
      { component: "ui-ready", durationMs: 18000, verdict: "ok", budget: 180000, sessionKind: "first" },
      { component: "agent-ready", durationMs: 25000, verdict: "ok", budget: 180000, sessionKind: "first" },
    ];
    const doc = JSON.stringify({
      machine: "ci", generatedAt: "t", mode: "full", exitCode: 0,
      sessions: [{ kind: "first", rows }],
    });
    writeFileSync(join(parent, "20261201-110000", "sessions.json"), doc);
    writeFileSync(join(dir, "sessions.json"), doc);
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("七指标卡片")[0];
    const card = trend.split(`<details class="card trend"`).find((s) => s.slice(0, 300).includes("③ 首次初始化"));
    assert.ok(card, "the ③ trend card renders");
    const metricBlock = card.split('class="metric-curve"')[1] || "";
    // The card-top metric curve is the span: 18.0s. Sums of the rows would be
    // 44.0s (incl. ui-ready) or 62.0s (incl. agent-ready too).
    assert.ok(/18\.0s/.test(metricBlock), "the ③ metric curve plots wizard-ui-ready = 18.0s");
    assert.ok(!/44\.0s/.test(metricBlock), "the metric curve is never a sum incl. ui-ready");
    assert.ok(!/62\.0s/.test(metricBlock), "nor a sum incl. agent-ready");
    // ...and the row itself stays visible: it is the number the user timed.
    assert.ok(card.includes("wizard-ui-ready"), "the row stays in the card's rows");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- ③ with two `first` rounds: the other round can still FAIL the run ---------
// perf-gate stamps each row with `sessionIndex` when one report holds two
// `first` sessions (a wizard round and a with-data round). The report shows
// only the wizard round's rows under ③ — but narrowing what is MEASURED must
// not narrow what can FAIL. Before these tests a hang in the other round
// vanished from the card AND from the banner, which then read 「七指标全部通过」
// over a gate that had exited 1 (review F1 on #2584).

/** A two-round `first` fixture: `wizardRound` rows + `otherRound` rows. */
const twoRoundFirst = (wizardRound, otherRound) => ({
  machine: "ci", generatedAt: "t", mode: "full", exitCode: 1,
  sessions: [{ kind: "first", rows: [...wizardRound, ...otherRound] }],
});
const stamp0 = (o) => ({ verdict: "ok", budget: 180000, sessionKind: "first", sessionIndex: 0, ...o });
const stamp1 = (o) => ({ verdict: "ok", budget: 180000, sessionKind: "first", sessionIndex: 1, ...o });

test("③ two rounds: a hang in the OTHER round keeps the banner red and is counted", () => {
  // Round 0 (the wizard round) is fine; round 1's ui-ready hung. The gate is
  // red for it; the report must be too.
  const { parent, dir } = trendFixture();
  try {
    const doc = JSON.stringify(twoRoundFirst(
      [
        stamp0({ component: "shell-boot", durationMs: 1000 }),
        stamp0({ component: "wizard-ui-ready", durationMs: 18000 }),
      ],
      [
        stamp1({ component: "shell-boot", durationMs: 1200 }),
        stamp1({ component: "ui-ready", durationMs: null, verdict: "hang" }),
      ],
    ));
    writeFileSync(join(dir, "sessions.json"), doc);
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = stripTags(readFileSync(join(dir, "win安装包性能报告.html"), "utf8"));
    assert.ok(!html.includes("七指标全部通过"), "a hang in the other round must not read as all-green");
    assert.match(html, /hang 1\b/, "the other round's hang is counted in the banner");
    // Scoped to the ③ card (split on its <section>, not on a phrase: the
    // glossary at the top of the page mentions every title first) and matched
    // as the rendered row (component + value together), not a bare number.
    const card = readFileSync(join(dir, "win安装包性能报告.html"), "utf8")
      .split('<section class="card"').find((s) => s.slice(0, 200).includes("③ 首次初始化"));
    assert.ok(card, "the ③ card renders");
    const cardText = stripTags(card);
    // The card says where the red came from, so the banner is no mystery...
    assert.ok(cardText.includes("另一轮启动有 1 项失败"), "the ③ card names the other round's failure");
    // ...and the badge agrees with the banner. A red banner over a green card
    // is the mystery the note alone does not solve.
    assert.ok(!/>通过<\/span><\/header>/.test(card.slice(0, 400)), "the ③ badge must not read 通过 while the other round hung");
    // ...and the other round's duration rows stay OUT of ③ (a different launch).
    assert.ok(!/shell-boot\s+1\.2s/.test(cardText), "the other round's shell-boot (1200ms) is not shown under ③");
    // The wizard round's span leads the card as its big number.
    assert.ok(card.includes('class="span-value">18.0s<'), "the wizard round's wizard-ui-ready (18.0s) IS the card's number");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("③ two rounds: a wizard round whose own wizard-ui-ready hung is a hang, not 「没有走首次向导」", () => {
  // The first fix detected the wizard round by a NUMERIC durationMs. A hang
  // carries null, so a wizard round whose wizard-ui-ready itself hung was
  // taken for "no wizard was walked" and the hang was hidden behind a
  // not-measured card.
  const { parent, dir } = trendFixture();
  try {
    const doc = JSON.stringify(twoRoundFirst(
      [
        stamp0({ component: "shell-boot", durationMs: 1000 }),
        stamp0({ component: "wizard-ui-ready", durationMs: null, verdict: "hang" }),
      ],
      [stamp1({ component: "ui-ready", durationMs: 20000 })],
    ));
    writeFileSync(join(dir, "sessions.json"), doc);
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = stripTags(readFileSync(join(dir, "win安装包性能报告.html"), "utf8"));
    assert.ok(!html.includes("本次启动没有走首次向导"), "a hung wizard-ui-ready IS the wizard round — it must not be reported as a launch that skipped the wizard");
    assert.match(html, /hang 1\b/, "the wizard round's own hang is counted");
    assert.ok(!html.includes("七指标全部通过"), "and the banner stays red");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("③ two rounds: a healthy other round adds no failure note and no red", () => {
  const { parent, dir } = trendFixture();
  try {
    const doc = JSON.stringify(twoRoundFirst(
      [
        stamp0({ component: "wizard-ui-ready", durationMs: 18000 }),
      ],
      [stamp1({ component: "ui-ready", durationMs: 20000 })],
    ));
    writeFileSync(join(dir, "sessions.json"), doc);
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = stripTags(readFileSync(join(dir, "win安装包性能报告.html"), "utf8"));
    assert.ok(!html.includes("另一轮启动"), "a healthy other round needs no failure note");
    assert.match(html, /hang 0\b/, "nothing is counted as hung");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("⑥ has a trend card too: six metrics means six cards", () => {
  // The trend section skipped ⑥ with "a residue sweep is pass/fail, there is no
  // duration to curve" — true of the curve, false of the card. A reader
  // counting cards against the six metrics came up one short.
  const { parent, dir } = trendFixture();
  try {
    mkdirSync(join(parent, "20261201-110000"), { recursive: true });
    const un = (v) => JSON.stringify({
      machine: "ci", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 0,
      rows: [{ component: "processes", durationMs: null, verdict: v, sessionKind: "uninstall" }],
    });
    writeFileSync(join(parent, "20261201-110000", "uninstall.json"), un("ok"));
    writeFileSync(join(dir, "uninstall.json"), un("ok"));
    // machine must MATCH the history's, or the trend chain's machine filter
    // drops the older run and the section degrades to its one-point hint —
    // which would make this test pass for the wrong reason (nothing rendered).
    writeFileSync(join(dir, "install.json"), JSON.stringify({ ...INSTALL_OK, machine: "ci" }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const trend = html.split("历史趋势曲线")[1].split("七指标卡片")[0];
    assert.ok(trend.includes("⑥ 卸载残留"), "⑥ keeps a card in the trend section");
    assert.ok(trend.includes("pf-strip"), "and shows its sweep result, not a fabricated curve");
    assert.ok(trend.includes("通过"), "the sweep verdict is rendered per run");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("⑤'s curve draws no point for a run with no window row (never a segment as the window)", () => {
  // A pre-upgrade sessions.json has the eight segments and no first-chat-e2e
  // row. The curve used to fall back to the LONGEST segment while still
  // calling it 端到端, so a 3.0s first-byte was plotted on a window axis and
  // read as a measured total — the same "two quantities, one axis" error this
  // PR fixes for ③. The honest rendering is a gap.
  const parent = mkdtempSync(join(tmpdir(), "report-f2-"));
  const older = join(parent, "perf-local", "20260101-000000");
  const dir = join(parent, "perf-local", "20260102-000000");
  mkdirSync(older, { recursive: true });
  mkdirSync(dir, { recursive: true });
  try {
    // The older run: segments only, no window row and no app-time row at all —
    // the pre-upgrade shape. [SD-PERF-⑤] Q1 (2026-12-16): ⑤'s series takes the
    // whole window (first-chat-e2e), so a run without it contributes NOTHING
    // to the curve (it never falls back to first-chat-app or a segment).
    const legacy = JSON.parse(JSON.stringify(SESSIONS_E2E));
    legacy.generatedAt = "2026-01-01T00:00:00.000Z";
    legacy.sessions[0].rows = legacy.sessions[0].rows.filter(
      (r) => r.component !== "first-chat-e2e" && r.component !== "first-chat-app");
    delete legacy.sessions[0].firstChat;
    writeFileSync(join(older, "sessions.json"), JSON.stringify(legacy));
    // The current run: carries the window and the app-time row.
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));

    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");

    // Isolate the ⑤ card's METRIC CURVE — the first svg after the label —
    // and stop at its closing tag. Slicing further would run into the card's
    // component-detail rows, where a 3.0s first-byte is CORRECT and expected.
    //
    // [SD-PERF-⑤] Q1 (2026-12-16): the label now reads 首对话整窗（含模型往返
    // · mock 模型（打桩）） — the big number is the WHOLE WINDOW. The anchor is
    // the stable PREFIX up to the model-kind suffix, so it finds the curve
    // whichever kind of model the run used.
    const curveIdx = html.indexOf("首对话整窗（含模型往返");
    assert.ok(curveIdx > 0, "the ⑤ metric curve must be rendered at all");
    const svgStart = html.indexOf("<svg", curveIdx);
    const svgEnd = html.indexOf("</svg>", svgStart);
    assert.ok(svgStart > 0 && svgEnd > svgStart, "the ⑤ metric curve carries a chart");
    const curve = html.slice(svgStart, svgEnd);
    // What the curve plots is the WHOLE WINDOW: 12.0s (run-enqueue-enter →
    // first-chat-run-end-mark). The legacy run's longest segment was 3.0s, so:
    //   - a 3.0s point would mean the old fallback came back (a segment drawn
    //     on this axis and read as the metric);
    //   - an 11.0s point would mean the curve fell back to the model-removed
    //     first-chat-app row — a different quantity on the window axis.
    assert.ok(!/>3\.0s?</.test(curve), "no segment-length point is drawn on the window axis");
    assert.ok(!/>11\.0s?</.test(curve), "the model-removed app row is not drawn on the window axis");
    assert.ok(/>12\.0s?</.test(curve), "the real whole-window point is drawn");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- platform-suffixed file names -------------------------------------------------
// A gate's file may be named after the metric it carries instead of after the
// gate that produced it. A missing file reads as "not run" — never as an error
// — so a name that fails to load is indistinguishable from a gate that never
// ran. Each case below therefore pins rendered content, not just the exit code.

const LINUX_SIZE = {
  machine: "linux-x64", generatedAt: "t", kind: "size", installer: { mb: 512.4 },
  platform: "linux", rows: [{ component: "installer", durationMs: 512.4, verdict: "ok", budget: 900, sessionKind: "size" }],
  summary: { hang: 0, regression: 0, ok: 1 }, exitCode: 0,
};
const LINUX_INSTALL = {
  machine: "linux-x64", generatedAt: "t", kind: "install", installer: "/x/ScienceDiscovery-linux-x86_64",
  rows: [{ component: "install-extract", durationMs: 14320, verdict: "ok", budget: 180000, sessionKind: "install" }],
  exitCode: 0,
};
const LINUX_UNINSTALL = {
  machine: "linux-x64", generatedAt: "t", kind: "uninstall", app: "/tmp/extract",
  rows: [
    { component: "processes", durationMs: null, verdict: "ok", sessionKind: "uninstall", note: "" },
    { component: "ports", durationMs: null, verdict: "ok", sessionKind: "uninstall", note: "extract-only path; serve not started by this gate" },
    { component: "data-footprint", durationMs: null, verdict: "ok", sessionKind: "uninstall", note: "" },
  ],
  exitCode: 0,
};

test("platform-suffixed docs render their measured cards, not 未运行", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "perf-1-installer-size-linux.json"), JSON.stringify(LINUX_SIZE));
    writeFileSync(join(dir, "perf-2-install-duration-linux.json"), JSON.stringify(LINUX_INSTALL));
    writeFileSync(join(dir, "perf-6-uninstall-residue-linux.json"), JSON.stringify(LINUX_UNINSTALL));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // The measured numbers must reach the page; a name that failed to load
    // would leave these cards empty while still exiting 0.
    // Durations >= 1000ms render as seconds (fmtMs), so pin the rendered form.
    assert.ok(html.includes("512.4"), "the size measurement must be rendered");
    assert.ok(html.includes("14.3s"), "the install measurement must be rendered");
    assert.ok(html.includes("linux-x64"), "the machine tag must be rendered");
    assert.ok(html.includes("install-extract"), "Linux's own component name must survive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mixed dir renders each metric once — the suffixed name wins", () => {
  const dir = tmp();
  try {
    // A leftover legacy file beside the new one must not be rendered as a
    // second copy of the same metric.
    writeFileSync(join(dir, "perf-1-installer-size-linux.json"), JSON.stringify(LINUX_SIZE));
    const legacy = { ...LINUX_SIZE, installer: { mb: 999.9 }, rows: [{ ...LINUX_SIZE.rows[0], durationMs: 999.9 }] };
    writeFileSync(join(dir, "size.json"), JSON.stringify(legacy));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("512.4"), "the suffixed doc must be the one rendered");
    assert.ok(!html.includes("999.9"), "the legacy doc must not be rendered alongside it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the residue scan-targets file feeds the smoke hand-off line", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "perf-6-uninstall-residue-linux.json"), JSON.stringify(LINUX_UNINSTALL));
    writeFileSync(
      join(dir, "perf-6-residue-scan-targets-linux.json"),
      JSON.stringify({
        machine: "linux-x64", generatedAt: "t", kind: "residue-scan-targets",
        app: "/tmp/sd-linux-perf-abc/extract", appCopy: "/tmp/sd-linux-perf-abc/extract",
        dataDir: "/tmp/sd-linux-perf-abc/payload-cache", rows: [], exitCode: 0,
      }),
    );
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // The scope a clean residue verdict covers must be visible on the page.
    assert.ok(html.includes("payload-cache"), "the scanned data dir must be shown");
    assert.ok(html.includes("sd-linux-perf-abc"), "the scanned extract dir must be shown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a legacy-only dir renders exactly as before — desktop platforms unchanged", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "install.json"), JSON.stringify(INSTALL_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("554.2"), "the legacy size doc must still render");
    assert.ok(html.includes("52.0s"), "the legacy install doc must still render");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no doc under either name renders 未测完, never a green headline", () => {
  const dir = tmp();
  try {
    // The regression guard for the silent-degradation hazard: an empty dir must
    // still read as unmeasured rather than passing.
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("未测完"), "an empty dir must name the unmeasured groups");
    assert.ok(!html.includes("七指标全部通过"), "an empty dir must never claim a pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the big metric's provenance (the ⑤ accounting block) ---------------------------
// The window is a wall-clock span, NOT a sum of the column beneath it. A report
// that shows the nine rows without saying so invites the reader to add them up,
// and on a real run that sum is off by ~105%. These pin the three things that
// make the claim checkable: the span's two endpoints, the partition that DOES
// add up, and the nested segments that must never be added.

test("⑤ explains the big metric is a span, not a sum of the rows", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // The two endpoints are named, so the number can be read back to the log.
    assert.ok(html.includes("run-enqueue-enter"), "the window's start event is named");
    assert.ok(html.includes("first-chat-run-end-mark"), "the window's end event is named");
    assert.match(html, /墙钟跨度/, "it is described as a wall-clock span");
    // Strip tags first: the sentence wraps 不是 in a <b>, so the raw HTML has
    // tags between the words and a bare regex over it never matches.

    // [SD-PERF-小指标] (2026-12-19) the partition table, its named gaps and the
    // residual went with the nesting table: only the outermost segments are
    // listed now, so there is no column left whose sum needs reconciling. The
    // card still says the rows overlap.
    assert.ok(!/不相交分区/.test(html), "no partition table: nothing is being reconciled");
    assert.ok(!/余量 \d+ms/.test(html), "no residual line without a partition");
    assert.ok(html.includes("互相重叠，不可相加"), "the card says the listed rows overlap and must not be added");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⑤ lists nested segments nowhere, so there is nothing to add by mistake", () => {
  // [SD-PERF-小指标] (2026-12-19) This used to pin the nesting table — the
  // report listed every segment and then explained, per row, which outer
  // segment contained it and how much a naive sum would over-count. The
  // owner's rule is the direct one: a small metric is listed only when both
  // of its events lie inside the big number's window AND it is not nested in
  // a listed row. So the fixture's skills-list (inside agent-build) must not
  // appear at all, and neither may the arithmetic that used to excuse it.
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!html.includes("⊂ agent-build"), "no nesting table: nested rows are not listed");
    // (match a row head: the words skills-list still occur inside agent-build's
    // own gloss, which says the segment contains it)
    assert.ok(!/<td>skills-list</.test(html), "a segment nested in agent-build is not shown");
    assert.ok(!/多算/.test(html), "no double-count arithmetic: nothing is being added");
    // The outer segment it used to hide inside is still there on its own.
    assert.ok(html.includes("<td>agent-build</td>"), "the outer segment remains as the small metric");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an incomplete ledger renders no accounting block at all", () => {
  // The existing contract: an incomplete sum is never published as a total.
  // The new block must not weaken it — no partition table, no naive sum, no
  // percentage, since none of them can be backed when the window is missing.
  const dir = tmp();
  try {
    const broken = JSON.parse(JSON.stringify(SESSIONS_E2E));
    broken.sessions[0].firstChat = {
      windowMs: null, sumMs: null, residualMs: null, complete: false,
      missing: ["window: first-chat-run-end-mark not in log"], parts: [], nested: [],
    };
    // A ledger is incomplete because the chat never terminated, so the window
    // row is a hang naming the absent event — not a measured 12.0s. Without
    // this the fixture claims a window it has no ledger for.
    broken.sessions[0].rows = broken.sessions[0].rows.map((r) =>
      r.component === "first-chat-e2e"
        ? { ...r, durationMs: null, verdict: "hang", missing: "to event first-chat-run-end-mark (api) not in log" }
        : r);
    broken.sessions[0].summary = { hang: 1, regression: 0, ok: 3, blocked: 0, skipped: 0 };
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(broken));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!html.includes("不相交分区"), "no partition claim without a window");
    assert.ok(!html.includes("多算"), "no double-count arithmetic without a window");
    assert.ok(!/各部分之和/.test(html), "no equality is printed when the ledger is incomplete");
    assert.ok(html.includes("first-chat-run-end-mark"), "the missing event is named instead");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the glossary explains every component the report can show", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    writeFileSync(join(dir, "perf-1-installer-size-linux.json"), JSON.stringify(SIZE_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(html.includes("指标释义"), "the glossary section renders");
    // A component name in a card must have a definition beside it — a row
    // whose meaning is only guessable from its identifier is not explained.
    for (const name of ["run-enqueue", "agent-build", "first-byte", "first-chat-e2e", "installer"]) {
      assert.ok(
        html.includes(`<code>${name}</code>`),
        `${name} must appear in the glossary, not only in a card`,
      );
    }
    assert.match(html, /两个埋点事件之间的墙钟差/, "the glossary states what a row IS");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every component row carries its own gloss, so the answer is where the number is", () => {
  const dir = tmp();
  try {
    // SESSIONS_E2E carries skills-list ONLY inside the ledger's `nested`
    // list, never as a row — so the ⑤ table has no skills-list row to gloss
    // and an assertion about it fails for want of a row, not for want of a
    // gloss. This test needs the row itself, so it builds its own fixture
    // rather than widening the shared one (every other case depends on
    // SESSIONS_E2E's exact row set, incl. the column-sum arithmetic).
    const withNestedRow = JSON.parse(JSON.stringify(SESSIONS_E2E));
    withNestedRow.sessions[0].rows.splice(2, 0, {
      component: "skills-list", durationMs: 500, verdict: "ok", budget: 30000, sessionKind: "first",
    });
    withNestedRow.sessions[0].summary.ok += 1;
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(withNestedRow));
    writeFileSync(join(dir, "perf-1-installer-size-linux.json"), JSON.stringify(SIZE_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");

    // The first pass put the glossary in a collapsed card at the bottom of the
    // page. A reader looking at "agent-build 2.6s" never finds it there, and a
    // gloss that must be hunted for is not an explanation. Each row now carries
    // its own, and the fold is open.
    const rows = html.match(/<td>[a-z0-9:>-]+<div class="row-gloss">/gi) || [];
    assert.ok(rows.length > 0, "rows render an inline gloss, not only the bottom table");
    assert.match(html, /<details class="card wide gloss" open>/, "the glossary fold is open by default");

    // The gloss under a row must be that row's own meaning, not a shared
    // blurb. The text asserted here is COMPONENT_GLOSS's — the per-component
    // table rowHtml reads. FIRST_CHAT_PARTITION_GLOSS carries a NEARLY
    // IDENTICAL wording for the same key ("构建 agent（内含两个 skills 段）"),
    // and this assertion first pinned THAT one, so it failed against a
    // renderer that was already correct. Two tables, one key, similar prose:
    // a reader of this test has to know which table the row gloss comes from.
      assert.match(
        html,
        /<td>agent-build<div class="row-gloss">构建 agent → 构建完成（内含 skills-list 与 skills-import）<\/div>/,
        "agent-build's row explains agent-build",
      );
      // [SD-PERF-小指标] a segment nested inside a listed row is not itself a
      // small metric, so there is no skills-list row to gloss; the outer
      // row's own gloss still names it, so a reader knows what it contains.
      // (the string skills-list still occurs INSIDE the gloss of agent-build -
      // it says the segment contains it - so match a row head, not any text)
      assert.ok(!/<td>skills-list</.test(html), "a nested segment has no row of its own");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// W13: the gloss table was written from this PR's Linux single-file binary
// alone, but this renderer is SHARED — perf-local-metrics.sh (mac) and
// perf-local-metrics-win.ps1 (win) call the same script. Two wrong shapes
// reached the other two platforms, and no gate could catch either: the gates
// judge numbers, the renderer writes prose.
//
//   1. six components had NO gloss at all. perf-size-gate.mjs weighs mac/win
//      installers by payload (backend / envs-template / python / micromamba),
//      mac times the install with `ditto` (install-dit) and win with a silent
//      NSIS run (install-nsis). On a real mac report the ① card showed a
//      glossed `installer` row right above four bare ones, and the whole ②
//      card held a single unglossed row.
//   2. four glosses stated Linux implementation details as universal
//      definitions. `ports` claimed "always ok", while mac sweeps lsof and
//      CAN judge hang (perf-uninstall-check-mac.sh:150) — a report that
//      printed "always ok" beside a 超时/超标 badge.
//
// The fixtures below are the real mac/win row shapes, ports deliberately
// judged `hang` so the contradiction is reachable.
const MAC_SIZE_ROWS = {
  machine: "ci-test", generatedAt: "t", kind: "size", platform: "darwin",
  installer: { mb: 505.1 },
  rows: [
    { component: "installer", durationMs: 505.1, verdict: "ok", budget: 830, sessionKind: "size" },
    { component: "backend", durationMs: 560.6, verdict: "ok", budget: 1430, sessionKind: "size" },
    { component: "envs-template", durationMs: 263.7, verdict: "ok", budget: 530, sessionKind: "size" },
    { component: "python", durationMs: 78.8, verdict: "ok", budget: 95, sessionKind: "size" },
    { component: "micromamba", durationMs: 13.8, verdict: "ok", budget: 22, sessionKind: "size" },
  ],
  summary: { hang: 0, regression: 0, ok: 5 }, exitCode: 0,
};

test("W13: a mac/win-shaped report glosses the six components that had none", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(MAC_SIZE_ROWS));
    writeFileSync(join(dir, "install.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "install", installer: "/x.dmg",
      rows: [{ component: "install-dit", durationMs: 52000, verdict: "ok", budget: 180000, sessionKind: "install" }],
      exitCode: 0,
    }));
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 1,
      rows: [
        { component: "processes", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
        { component: "ports", durationMs: null, verdict: "hang", sessionKind: "uninstall", note: "listener still owned" },
        { component: "data-footprint", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");

    // Every component that has a row must carry a gloss under its own name.
    // A bare row is the exact shape W13 left behind: a number whose meaning
    // is only guessable from its identifier.
    for (const name of ["backend", "envs-template", "python", "micromamba", "install-dit"]) {
      assert.match(
        html,
        new RegExp(`<td>${name}<div class="row-gloss">[^<]+</div></td>`),
        `${name} has a row, so it must carry its own gloss`,
      );
    }
      // [SD-PERF-小指标] the glossary lists only the rows THIS report shows,
      // grouped under the big metric each belongs to — not the whole
      // component dictionary. install-nsis is win-only and has no row in
      // this mac fixture, so it is defined nowhere here; a win report that
      // does carry the row glosses it under its own name (it is in
      // COMPONENT_GLOSS, which the grouped table reads).
      assert.ok(!html.includes("<code>install-nsis</code>"), "the glossary does not define a component this report has no row for");
      assert.ok(html.includes("<code>install-dit</code>"), "the glossary defines the row this report does have");
      assert.match(html, /<tr class="gloss-group"><th colspan="2">① 安装包大小<\/th>/, "rows are grouped under their big metric");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W13: no gloss states an implementation detail that another platform contradicts", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(MAC_SIZE_ROWS));
    writeFileSync(join(dir, "uninstall.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 1,
      rows: [
        { component: "processes", durationMs: null, verdict: "hang", sessionKind: "uninstall", note: "leftover=2" },
        { component: "ports", durationMs: null, verdict: "hang", sessionKind: "uninstall", note: "listener still owned" },
        { component: "data-footprint", durationMs: null, verdict: "hang", sessionKind: "uninstall", note: "3 entries remain" },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const glosses = [...html.matchAll(/<div class="row-gloss">([^<]*)<\/div>/g)].map((m) => m[1]);
    assert.ok(glosses.length > 0, "the fixture renders glossed rows");

    // Each of these was true of Linux and false elsewhere, so each became a
    // false statement on mac/win. None may come back in a gloss.
    for (const phrase of ["恒为 ok", "argv", "目录是否仍然存在", "单文件二进制"]) {
      for (const gloss of glosses) {
        assert.ok(!gloss.includes(phrase), `a gloss must not claim "${phrase}": ${gloss}`);
      }
    }

    // The rows judged `hang` here are the contradiction's other half: the
    // badge says 超时/超标. If a gloss ever again promises this row is always
    // fine, these two would sit in one line.
    assert.match(html, /<td>ports<div class="row-gloss">[^<]*监听端口占用/, "ports glosses what it counts");
    assert.ok(!glosses.some((g) => g.includes("恒为 ok")), "no gloss promises a row is always ok");

    // Losing the Linux-specific wording must not lose the Linux fact: that
    // fact lives in the row's own `note`, written by the producing gate
    // (perf-linux-binary-metrics.mjs). This fixture has no such note, so it
    // must simply not claim one.
    const linuxNote = "extract-only path; serve not started by this gate";
    assert.ok(!html.includes(linuxNote), "the Linux note is the gate's to write, not the renderer's");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SD-PERF-③: every launch pair the parser knows carries a gloss", async () => {
  // W13's lesson, generalized. Six components once had NO gloss at all, and
  // nothing caught it: the gates judge numbers, the renderer writes prose. A
  // new pair that reaches the budget table without a gloss renders as a bare
  // row — a number whose meaning is only guessable from its identifier.
  //
  // This reads the pair table rather than restating a list, so the NEXT pair
  // added to parse-perf-timeline.mjs turns this red instead of shipping a
  // bare row.
  const { COMPONENT_NAMES } = await import(pathToFileURL(join(here, "scripts", "lib", "parse-perf-timeline.mjs")).href);
  const src = readFileSync(join(here, "scripts", "perf-report-html.mjs"), "utf8");
  // COMPONENT_GLOSS is a plain object literal; pull its keys out of the source.
  const block = /const COMPONENT_GLOSS = \{([\s\S]*?)\n\};/.exec(src);
  assert.ok(block, "COMPONENT_GLOSS must stay a plain object literal this test can read");
  const glossed = new Set([...block[1].matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]));
  const missing = COMPONENT_NAMES.filter((c) => !glossed.has(c));
  assert.deepEqual(missing, [], `these pairs have no gloss: ${missing.join(", ")}`);
  // and the two ③ rows say they are DIFFERENT measurements — a reader with
  // both rows side by side must not read them as one thing measured twice.
  assert.match(src, /"wizard-ui-ready": "[^"]*无用户数据冷启动/, "wizard-ui-ready names its own launch");
  assert.match(src, /"ui-ready": "[^"]*有数据启动/, "ui-ready names its own launch");
});

// --- D5 wizard gate: metric 2 must read the installer's OWN page ticks ------
//
// The gate used to run setup.exe /S and time the process's exit. A probe
// against the real wizard measured that /S fires NO page callback at all
// (oninit/section-begin/section-tail present; guard-creator, guard-leave,
// finish-pre, finish-show, finish-leave all absent), so the two ends of the
// owner's span — the "Next" click and the finish page — never existed in a
// silent run. The gate was measuring a third span under metric 2's name.
//
// The .ps1 cannot execute here, so these are structural pins. Each one names
// a decision whose revert would silently restore the wrong span.

const d5Gate = () => readFileSync(join(here, "scripts", "perf-2-install-duration-win.ps1"), "utf8");

test("D5 wizard gate: every package (hyperbot included) drives the wizard by default and never passes /S", () => {
  // The single most load-bearing line. With /S the wizard has no pages, so
  // neither end of the measured span exists and the installer writes no
  // wizard duration line at all.
  //
  // Scope note (Q3, 2026-12-16): the owner's metric 2 IS the wizard span
  // (Next click -> finish page), so the wizard branch is now the DEFAULT for
  // every package regardless of agent backend. The package backend no longer
  // selects the branch; upstream's /S silent install is an explicit opt-in
  // (-Silent or SD_INSTALL_MODE=silent) and keeps its own component name.
  const ps1 = d5Gate();
  assert.match(ps1, /\$installMode\s*=\s*"wizard"/,
    "the default install mode must be the wizard (Q3)");
  assert.match(ps1, /\$wizardMode\s*=\s*\(\$installMode\s*-eq\s*"wizard"\)/,
    "the wizard branch must be derived from the (default-wizard) install mode");
  assert.match(ps1, /\[switch\]\$Silent/,
    "the silent /S install must be an explicit opt-in switch");
  assert.match(ps1, /if\s*\(\$Silent\)\s*\{\s*\$installMode\s*=\s*"silent"\s*\}/,
    "passing -Silent must select the silent branch");
  assert.match(ps1, /if\s*\(\$env:SD_INSTALL_MODE\)\s*\{\s*\$installMode\s*=\s*\$env:SD_INSTALL_MODE\.ToLower\(\)\s*\}/,
    "SD_INSTALL_MODE must be the env-var opt-in for the install mode");
  assert.ok(!/\$wizardMode\s*=\s*\(\$env:SD_PACKAGE_BACKEND\s*-eq\s*"jiuwenswarm"\)/.test(ps1),
    "the wizard branch must no longer be gated on the jiuwenswarm backend");
  const wizardLaunch = /if\s*\(\$wizardMode\)\s*\{[\s\S]{0,500}?-ArgumentList\s+"\/D=\$InstallDir"/.exec(ps1);
  assert.ok(wizardLaunch, "the wizard branch must launch the installer interactively, targeting its own throwaway dir");
  // Scope to the launch statement's own line: the silent branch's "/S /D="
  // follows a few lines later inside the `else`, and a wider slice would
  // read that as the wizard branch passing /S.
  const launchLine = ps1.slice(wizardLaunch.index).split(/\r?\n/).find((l) => l.includes("-ArgumentList"));
  assert.ok(launchLine && !/\/S/.test(launchLine),
    "the wizard branch must not pass /S - a silent run fires no page callback, so the span cannot be measured");
});

test("D5 wizard gate: the reported number comes from the installer's log, not a stopwatch here", () => {
  // A stopwatch started in this script begins when the installer PROCESS
  // starts, which folds in wizard dwell — the exact defect the change exists
  // to remove. The script's own stopwatch may only act as a deadline guard.
  const ps1 = d5Gate();
  // Asserted by substring, not regex: in the .ps1 the pattern is a
  // double-quoted PowerShell string, so `\s` is written `\\s` on disk and the
  // surrounding quotes are `\"`. A regex here spent three rounds fighting that
  // escaping and would go red on an equivalent rewrite — the pin is "the gate
  // reads the wizard line", not "it is spelled this way".
  assert.ok(ps1.includes(String.raw`wizard duration:\s*(-?\d+)\s*ms`),
    "the gate must read the wizard duration line the installer wrote");
  assert.match(ps1, /\$wizardMs/,
    "and the reported elapsed must be that value");
  assert.ok(!/\$elapsedMs\s*=\s*\[int\]\$sw\.ElapsedMilliseconds/.test(ps1),
    "the reported number must never be this script's own stopwatch — that span folds in wizard dwell");
});

test("D5 wizard gate: the .onInit span is a labelled fallback, never judged as metric 2", () => {
  // An install that predates the wizard ticks still produces a number. It is
  // a DIFFERENT quantity (it folds in wizard dwell and stops before the finish
  // page), so it must be reported, labelled, and not judged.
  const ps1 = d5Gate();
  assert.match(ps1, /\$span\s*=\s*"onInit"/,
    "the fallback span must be named as what it is");
  // `onInit` rather than `not wizard`: the opt-in silent branch reports
  // span="silent", which IS judged (against upstream's baseline) — so
  // "everything that is not the wizard span is not judged" would wrongly
  // make the opt-in silent branch unjudged.
  assert.match(ps1, /elseif\s*\(\$span\s*-eq\s*"onInit"\)\s*\{[\s\S]{0,200}not-judged/,
    "the .onInit span must be reported and NOT judged — judging it would fail the build on a quantity nobody watches");
});

test("D5 wizard gate: no regression baseline is carried over from the /S span", () => {
  // The old baseline (71000 ms) was measured on process-exit time. Reusing it
  // would judge metric 2 against a number that was never metric 2.
  //
  // The FIRST version of this test only asserted the env var is READ, and a
  // mutation that restored `else { 71000 }` as the default survived the whole
  // suite — reading an env var and defaulting to the wrong number are not the
  // same defect. So the default itself is pinned, by value.
  //
  // After the backend split the 71000 default is back IN THE FILE — inside the
  // silent branch, where it belongs (upstream's baseline for upstream's span).
  // So the pin is scoped to the wizard branch: the wizard span's default must
  // still be 0, and the two branches must not share a baseline.
  const ps1 = d5Gate();
  assert.match(ps1, /SD_INSTALL_BASELINE_MS/,
    "a baseline must come from the environment once one has been measured on THIS span");
  const wizardBranch = /if\s*\(\$wizardMode\)\s*\{\s*\r?\n\s*\$baselineMs\s*=/.exec(ps1);
  assert.ok(wizardBranch, "the wizard branch must set its own baseline");
  const wizardTail = ps1.slice(wizardBranch.index, wizardBranch.index + 400);
  assert.match(wizardTail, /\$baselineMs\s*=\s*if[\s\S]{0,200}else\s*\{\s*0\s*\}/,
    "with no measured baseline the WIZARD default must be 0 (nothing to judge against), not a number from another span");
  assert.ok(!/71000/.test(wizardTail),
    "the /S-span baseline must not leak into the wizard branch — it would judge metric 2 against a number that was never metric 2");
});

test("D5 silent gate (explicit opt-in): upstream's /S branch is kept unchanged", () => {
  // The inverse pin. After Q3 the WIZARD is the default branch for every
  // package; upstream's silent install is an explicit opt-in (-Silent or
  // SD_INSTALL_MODE=silent) and must keep the upstream shape exactly: /S,
  // timed to process exit, judged against perf-budget.json's install baseline
  // with 71000 as the floor, and reported under the `install-nsis` marker the
  // reader already parses.
  //
  // Without this pin a later edit to the wizard branch (a shared variable, a
  // moved line) could silently change what the opt-in silent measurement is.
  const ps1 = d5Gate();
  const silentLaunch = /else\s*\{\s*\r?\n\s*#[^\n]*\r?\n(?:\s*#[^\n]*\r?\n)*\s*\$proc\s*=\s*Start-Process[\s\S]{0,160}?-ArgumentList\s*"\/S \/D=\$InstallDir"/.exec(ps1);
  assert.ok(silentLaunch, "the non-wizard branch must run the SILENT install: /S plus /D, as upstream does");
  assert.match(ps1, /\$span\s*=\s*"silent"/,
    "the silent branch must name its span, so the row can never be mislabelled as the wizard span");
  assert.match(ps1, /\$silentMs\s*=\s*\[int\]\$sw\.ElapsedMilliseconds/,
    "the silent span is this script's stopwatch to process exit — upstream's definition, kept");
  assert.match(ps1, /\$defaultBaselineMs\s*=\s*71000/,
    "upstream's silent-install baseline floor must stay: it is the number measured on that span");
  assert.match(ps1, /Write-Output\s+"\$iso \[perf\] install-nsis elapsed=/,
    "the silent branch must emit upstream's `install-nsis` marker — the reader parses that name for the silent sample");
  // And the silent stopwatch must not feed the wizard number: the wizard
  // branch reports the installer's own page ticks, never $sw.
  assert.ok(!/\$elapsedMs\s*=\s*\[int\]\$sw\.ElapsedMilliseconds/.test(ps1),
    "the wizard branch's reported number must never be this script's own stopwatch — it is assigned through $silentMs in the silent branch only");
});

test("D5 wizard gate: the row names its span, so the report cannot mislabel it", () => {
  const ps1 = d5Gate();
  // The component names the BRANCH that ran. The wizard is the default
  // (Q3), and the opt-in silent /S branch must still be stamped
  // `install-nsis` (not `install-wizard`) — the ② trend is keyed on component,
  // so stamping the /S stopwatch as the wizard branch would draw two different
  // quantities on one axis and label upstream's silent sample 「向导计时」.
  // The timeline line above already says `install-nsis`; the row must agree.
  assert.match(ps1, /component\s*=\s*if\s*\(\$wizardMode\)\s*\{\s*"install-wizard"\s*\}\s*else\s*\{\s*"install-nsis"\s*\}/,
    "the row's component must follow the branch: the wizard drove it, or the silent install did — never one name for both");
  // The first version asserted `span = $span` and a mutation that wrote
  // `span = $null` survived it: the ASSIGNMENT SHAPE was pinned, not the value
  // that reaches the JSON. What matters is that the span variable — the one
  // the verdict logic branches on — is what lands in the ROW.
  //
  // Scoped to the row literal, not the whole file: `$span = $null` also
  // appears legitimately as the variable's initialisation, and a file-wide
  // ban would forbid that while missing the row it is meant to protect.
  const row = /\$doc\s*=\s*\[ordered\]@\{[\s\S]*?\r?\n\}/.exec(ps1);
  assert.ok(row, "the D3 JSON document literal must be locatable");
  assert.match(row[0], /span\s*=\s*\$span\b/,
    "the span must ride in the row so the report can label which quantity it read");
  assert.ok(!/span\s*=\s*\$null/.test(row[0]),
    "a row that carries a null span is a number the report cannot label — the defect this field exists to prevent");
});

test("D5 wizard gate: a run that measured nothing is a hang, never a green", () => {
  // The F1 shape: a gate that measured nothing must not report ok. This holds
  // for every way the wizard can fail to produce a number.
  //
  // The first version asserted only that `$wizardError` appears somewhere, and
  // a mutation that disabled the whole branch (`elseif ($false)`) survived it:
  // the variable was still assigned, so the pin stayed green while the gate
  // went back to reporting a failed drive as a pass. What is pinned now is
  // that each failure mode actually REACHES a hang verdict.
  const ps1 = d5Gate();
  // `$wizardMode -and $wizardError`: after the backend split a silent install
  // never drives the wizard, so $wizardError stays null there; gating it on
  // the mode keeps the branch reachable in the wizard branch only.
  assert.match(ps1, /elseif\s*\(\$wizardMode\s*-and\s*\$wizardError\)\s*\{[\s\S]{0,400}\$verdict\s*=\s*"hang"/,
    "a wizard that could not be driven must reach a hang verdict — reporting it as a pass would let a broken gate read green");
  assert.match(ps1, /elseif\s*\(\$elapsedMs\s*-eq\s*\$null\)\s*\{[\s\S]{0,400}\$verdict\s*=\s*"hang"/,
    "an absent duration line must reach a hang verdict, not be reported as zero");
  assert.match(ps1, /elseif\s*\(-not\s*\$payloadOk\)\s*\{[\s\S]{0,400}\$verdict\s*=\s*"hang"/,
    "and an install that wrote nothing must reach a hang verdict — a short elapsed must never read as green");
  // The silent branch carries upstream's failed-install check: a non-zero
  // exit that still left a payload is a failed install, not a duration sample.
  assert.match(ps1, /elseif\s*\(-not\s*\$wizardMode\s*-and\s*\$exitCode\s*-ne\s*\$null\s*-and\s*\$exitCode\s*-ne\s*0\)\s*\{[\s\S]{0,400}\$verdict\s*=\s*"hang"/,
    "the silent branch must keep upstream's rule: a failed install is a hang, never a duration sample");
});

test("D5: the payload check ignores an exe that was there BEFORE the install (reused fixed root)", () => {
  // Review on #2584 (zhaozhaozz): the install root is now the fixed
  // D:\ProgramData\SD, so a local re-run meets the PREVIOUS run's tree. The
  // payload check used to take the first ScienceDiscovery.exe under the root,
  // which an installer that wrote nothing would still find — "payload landed"
  // about the old build. The pre-existing exe's fingerprint is recorded before
  // the install and excluded from the check.
  const ps1 = d5Gate();
  assert.match(ps1, /function Get-ExeFingerprint\(\$f\)/,
    "the fingerprint helper must exist — the check is keyed on it");
  assert.match(ps1, /\$existingExeFingerprint\s*=\s*Get-ExeFingerprint\s+\$existingExe/,
    "the pre-existing exe's fingerprint must be taken BEFORE the installer runs");
  const payloadScan = /\$payloadExe\s*=\s*Get-ChildItem[\s\S]{0,260}?Where-Object\s*\{\s*\(Get-ExeFingerprint\s+\$_\)\s*-ne\s*\$existingExeFingerprint\s*\}/.exec(ps1);
  assert.ok(payloadScan,
    "the payload scan must exclude the pre-existing exe — without the filter a reused root vouches for a no-op install");
  // And when only the old exe is left, the run is a hang with a reason that
  // names the reused root, so the reader knows which of the two shapes it was.
  assert.match(ps1, /if\s*\(\$existingExe\)\s*\{[\s\S]{0,300}was there BEFORE this install/,
    "a no-op install over an old tree must say so, not just 'no exe found'");
});

test("D5 wizard gate: the timeline line carries the span", () => {
  const ps1 = d5Gate();
  assert.match(ps1, /\[perf\] install-wizard elapsed=/,
    "the timeline contract line must name the new component");
  assert.match(ps1, /span=\$span/,
    "and say which span the number came from");
});

test("D5 wizard gate: the report's glossary and timer label know the new component", () => {
  // The gate writes install-wizard; a report that only knew install-nsis would
  // render a bare, unglossed row — a number whose meaning is only guessable
  // from its identifier, the exact W13 shape.
  const report = readFileSync(join(here, "scripts", "perf-report-html.mjs"), "utf8");
  assert.match(report, /"install-wizard":/,
    "the glossary must define the new component, or a win report falls back to a bare row");
  assert.match(report, /row\?\.component === "install-wizard"/,
    "and the timer label must branch on it rather than falling through to a neutral string");
  // …and the silent row is a CURRENT measurement (the explicit opt-in), not a
  // retired one: it keeps its gloss and its own timer label, so the two
  // spans are told apart on the card too.
  assert.match(report, /"install-nsis":/,
    "the glossary must still define install-nsis — it is the explicit-opt-in silent measurement, not a retired one");
  assert.ok(!/install-nsis":\s*"[^"]*(旧口径|已停用)/.test(report),
    "install-nsis must not be described as retired: -Silent / SD_INSTALL_MODE=silent still measures with it");
  assert.match(report, /row\?\.component === "install-nsis"/,
    "and the timer label must branch on it rather than falling through to a neutral string");
});

test("② timer label reads the span first, so a pre-stamp wizard row and a silent row are told apart", () => {
  // The label is what tells a reader WHICH quantity a ② number is. It reads
  // `span` first (the quantity), then the component (the branch): a row from
  // before the span was stamped still gets the right label from its
  // component, and a silent row is never called 向导计时.
  const htmlFor = (row) => {
    const d = tmp();
    try {
      writeFileSync(join(d, "perf-2-install-duration-win.json"), JSON.stringify({
        machine: "t", generatedAt: "t", kind: "install", installer: "ScienceDiscovery-setup.exe",
        rows: [row], exitCode: 0,
      }));
      const res = runReport(d);
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      return readFileSync(join(d, "win安装包性能报告.html"), "utf8");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  };
  const stamp = { verdict: "ok", budget: 300000, sessionKind: "install" };
  const cases = [
    [{ component: "install-wizard", durationMs: 90000, ...stamp, span: "wizard" }, "向导计时（点下一步→完成页）"],
    [{ component: "install-nsis", durationMs: 200000, ...stamp, span: "silent" }, "NSIS /S 计时（静默安装）"],
    [{ component: "install-wizard", durationMs: 40000, ...stamp, verdict: "not-judged", span: "onInit" }, ".onInit 计时（向导开始→解压，旧包回退）"],
    // Pre-stamp rows: no `span`, the component alone must decide.
    [{ component: "install-nsis", durationMs: 200000, ...stamp }, "NSIS /S 计时（静默安装）"],
    [{ component: "install-wizard", durationMs: 90000, ...stamp }, "向导计时（点下一步→完成页）"],
  ];
  for (const [row, want] of cases) {
    const html = stripTags(htmlFor(row));
    assert.ok(html.includes(want), `row ${JSON.stringify(row)} must be labelled ${want}`);
  }
  // The ② card's own timer line must name the silent span, never the wizard
  // one. (The glossary and the derive line legitimately MENTION 向导计时 to
  // say the two spans differ — so this is scoped to the ② card's own
  // <section>, not the whole document.)
  const silentHtml = htmlFor({ component: "install-nsis", durationMs: 200000, ...stamp, span: "silent" });
  const silentCard = stripTags(silentHtml.split('<section class="card"').find((s) => s.slice(0, 200).includes("② 安装时长")) ?? "");
  assert.ok(silentCard.includes("NSIS /S 计时（静默安装）"), "the ② card's timer line names the /S stopwatch");
  assert.ok(!silentCard.includes("向导计时（点下一步→完成页）"), "a /S stopwatch sample must never be labelled as the wizard span");
  assert.ok(silentCard.includes("脚本自己的停表"), "and the derive line describes the quantity this run measured, not the wizard ticks");
});

// --- [SD-PERF-⑤b] ⑤b 后续对话: its own card next to ⑤ --------------------------
// The owner asked 「首对话加个后续对话 的时长用例？」. Both are measured on the
// same smoke (2nd message onward), both are the window minus the model segment,
// and both must say WHICH model answered — so the report shows two numbers on
// two cards, never one card with mixed rows.

// Two later chats in ONE first session: the parser files the WORST app time
// (5000) and lists both windows on `chats`; window = app + model per chat.
const SESSIONS_LATER = {
  machine: "ci-test", generatedAt: "2026-12-16T12:00:00.000Z", toleranceRatio: 1.4,
  sessions: [{
    kind: "first",
    rows: [
      { component: "run-enqueue", durationMs: 100, verdict: "ok", budget: 10000, sessionKind: "first" },
      { component: "first-chat-e2e", durationMs: 12000, verdict: "ok", budget: 180000, sessionKind: "first" },
      { component: "first-chat-app", durationMs: 11000, verdict: "ok", budget: 180000, sessionKind: "first" },
      { component: "later-chat-e2e", durationMs: 7000, verdict: "ok", budget: 180000, sessionKind: "first", note: "later chat 2/2" },
      { component: "later-chat-app", durationMs: 5000, verdict: "ok", budget: 180000, sessionKind: "first",
        windowMs: 7000, modelMs: 2000, modelCalls: 1, modelNames: ["sd-mock"],
        chats: [{ windowMs: 5000, modelMs: 1500, appMs: 3500, modelCalls: 1 }, { windowMs: 7000, modelMs: 2000, appMs: 5000, modelCalls: 1 }] },
    ],
    summary: { hang: 0, regression: 0, ok: 5, blocked: 0, skipped: 0 },
    firstChat: {
      windowMs: 12000, sumMs: 12000, residualMs: 0, complete: true, missing: [],
      modelMs: 1000, appMs: 11000, modelCalls: 1,
      modelNames: ["sd-mock"], chatOrdinal: 1, dataDirCold: true,
      parts: [{ key: "run-enqueue", kind: "segment", ms: 100 }],
      nested: [],
    },
  }],
  exitCode: 0,
};

const laterCards = (html) => html.split('<section class="card"').slice(1).filter((s) => s.includes("⑤b 后续对话"));
const firstCards = (html) => html.split('<section class="card"').slice(1).filter((s) => s.includes("⑤ 首对话"));

test("[SD-PERF-⑤b] a measured later chat renders its own ⑤b card: big number = later-chat-e2e, mock-labelled, with the spread", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_LATER));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = laterCards(html)[0];
    assert.ok(card, "the ⑤b card renders");
    // [SD-PERF-⑤b] Q2 (2026-12-16): the big number is the WHOLE WINDOW of the
    // worst later chat (later-chat-e2e 7000ms).
    assert.match(card, /<span class="span-label">后续对话整窗（含模型往返）<\/span>\s*<span class="span-value">7\.0s<\/span>\s*<span class="model-kind kind-mock">mock 模型（打桩）<\/span>/,
      "big number = later-chat-e2e 7000ms with a mock tag");
    // [SD-PERF-小指标] later-chat-app (window − model) is a computed row, not a
    // stamped span, so it is not listed as a small metric.
    assert.ok(!card.includes("软件自身耗时"), "the model-removed later-chat-app is not listed");
    assert.match(card, /共 2 条后续对话，取整窗最大的一条（各条整窗：5\.0s \/ 7\.0s）/,
      "every chat's window is listed so the worst is seen next to the spread");
    // ⑤ and ⑤b never mix rows; ⑤b carries the window row only.
    assert.ok(card.includes("later-chat-e2e"), "⑤b carries its window row");
    assert.ok(!/<td>later-chat-app/.test(card), "⑤b does not list the computed app-time row");
    assert.ok(!card.includes("first-chat-app") && !card.includes("first-chat-e2e"), "⑤b never carries a first-chat row");
    const five = firstCards(html)[0];
    assert.ok(five, "the ⑤ card still renders");
    assert.ok(!five.includes("later-chat-app") && !five.includes("later-chat-e2e"), "⑤ never carries a later-chat row");
    assert.match(five, /<span class="span-value">12\.0s<\/span>/, "⑤'s big number (whole window) is untouched by the later chat");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[SD-PERF-⑤b] a real-model later chat is labelled 真实模型 and carries no mock caveat", () => {
  const dir = tmp();
  try {
    const doc = JSON.parse(JSON.stringify(SESSIONS_LATER));
    const app = doc.sessions[0].rows.find((r) => r.component === "later-chat-app");
    app.modelNames = ["deepseek-v3"];
    app.chats = [{ windowMs: 7000, modelMs: 2000, appMs: 5000, modelCalls: 1 }];
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(doc));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = laterCards(html)[0];
    assert.match(card, /<span class="model-kind kind-real">真实模型<\/span>/, "real model -> 真实模型 tag");
    assert.ok(!/mock 几乎不花时间/.test(card), "no mock caveat on a real-model run");
    assert.ok(!/共 \d+ 条后续对话/.test(card), "one chat -> no spread sentence");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[SD-PERF-⑤b] a not-applicable ⑤b (one message sent) reads 不适用 on its card and never un-passes the six metrics", () => {
  const dir = tmp();
  try {
    // The maintainer's no-later-chat shape: ⑤ judged, ⑤b rows present but
    // all notApplicable (the smoke sent ONE message).
    const doc = JSON.parse(JSON.stringify(SESSIONS_E2E));
    doc.sessions[0].rows.push(
      { component: "later-chat-e2e", durationMs: null, verdict: "skipped", budget: 180000, sessionKind: "first", notApplicable: true, note: "no later chat was answered, so ⑤b does not apply" },
      { component: "later-chat-app", durationMs: null, verdict: "skipped", budget: 180000, sessionKind: "first", notApplicable: true, note: "no later chat was answered, so ⑤b does not apply" },
    );
    // a warm session so ④ is judged too — the all-green banner needs all six.
    doc.sessions.push({
      kind: "warm",
      rows: [{ component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" }],
      summary: { hang: 0, regression: 0, ok: 1, blocked: 0, skipped: 0 },
    });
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
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(doc));
    writePromptSize(dir);
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = laterCards(html)[0];
    assert.ok(card, "the ⑤b card still renders (never dropped)");
    assert.match(card, /<header><span class="title">⑤b 后续对话<\/span>[^<]*<span[^>]*>不适用<\/span>/,
      "the badge reads 不适用, not 跳过（合理） and not 未判定");
    assert.match(card, /不适用——no later chat was answered/, "the reason is relayed verbatim");
    assert.ok(!/通过/.test(card.split("<table>")[0]), "a not-applicable card is never green");
    // The whole point: ⑤b is a sub-metric of ⑤, so "no 2nd message" must not
    // read as a metric left unmeasured — nor may the card claim ⑤b was
    // measured when nothing answered.
    assert.ok(html.includes("七指标全部通过"), "one-message smoke still earns the all-green banner when the seven are judged");
    assert.ok(html.includes("未测量 0/7"), "⑤b does not count toward /7");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[SD-PERF-⑤b] a product with no later-chat rows at all (pre-⑤b smoke) still reads 不适用 and keeps the six-metric banner honest", () => {
  const dir = tmp();
  try {
    // SESSIONS_E2E has no later-chat rows: the smoke pre-dates ⑤b. The card
    // must not claim the metric was measured, and must not un-pass the six.
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = laterCards(html)[0];
    assert.ok(card, "the ⑤b card renders even with no rows");
    assert.match(card, /不适用/, "it reads 不适用");
    assert.ok(card.includes("本次产物不含后续对话行"), "the reason says the product has no later-chat rows");
    // Read ONLY the banner label: a loose regex would run past it into the
    // cards below, where ⑤b legitimately appears.
    const label = html.match(/<span class="label">([^<]+)<\/span>/)?.[1] ?? "";
    assert.ok(!label.includes("⑤b"), `⑤b is never named in the 未测完 list (label: ${label})`);
    assert.ok(label.startsWith("未测完"), "the genuinely missing metrics are still named");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[SD-PERF-⑤b] ⑤b's trend curve is the later-chat window (later-chat-e2e) alone, model-labelled, and ⑤'s curve never draws it", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_LATER));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // [SD-PERF-⑤b] Q2 (2026-12-16): the big-number curve is the WHOLE WINDOW
    // of the later chat (later-chat-e2e), labelled so and wearing the model kind.
    assert.match(html, /指标曲线 · 后续对话整窗（含模型往返 · mock 模型（打桩））/,
      "⑤b's curve label names the later-chat window and the mock");
    // ⑤'s curve stays ⑤'s: the whole window of the FIRST chat, labelled so.
    assert.match(html, /指标曲线 · 首对话整窗（含模型往返 · mock 模型（打桩））/,
      "⑤'s curve label is unchanged and does not say 后续对话");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Linux D3 sessions[] multi-window ⑤b (later-chat) ---------------------------
const D3_ROW = (component, verdict, durationMs, extra = {}) => ({
  component, verdict, durationMs, budget: 180000, sessionKind: "first", ...extra,
});
const d3ChatLedger = (windowMs, modelMs, appMs, ordinal) => ({
  windowMs, sumMs: windowMs, residualMs: 0, complete: true, missing: [],
  modelMs, appMs, modelCalls: 1, modelNames: ["sd-mock"], chatOrdinal: ordinal, dataDirCold: true, answered: true,
  parts: [{ key: "run-enqueue", ms: 18 }], nested: [],
});
const linuxD3HtmlDoc = ({ firstE2e = 1418, laterE2e = 418, laterApp = 412 } = {}) => ({
  machine: "linux-x64", generatedAt: "2026-12-21T12:00:00.000Z", toleranceRatio: 1.4,
  kind: "first-chat", agentBackend: "jiuwenswarm", exitCode: 0,
  sessions: [
    {
      kind: "first", outcome: "answered",
      rows: [
        D3_ROW("first-chat-e2e", "ok", firstE2e),
        D3_ROW("first-chat-app", "ok", firstE2e - 756, {
          modelMs: 756, modelCalls: 1, windowMs: firstE2e, modelRemoved: true, modelNames: ["sd-mock"],
        }),
      ],
      summary: { hang: 0, regression: 0, ok: 2, blocked: 0, skipped: 0 },
      firstChat: d3ChatLedger(firstE2e, 756, firstE2e - 756, 1),
    },
    {
      kind: "first", outcome: "answered",
      rows: [
        D3_ROW("later-chat-e2e", "ok", laterE2e),
        D3_ROW("later-chat-app", "ok", laterApp, {
          windowMs: laterE2e, modelMs: laterE2e - laterApp, modelCalls: 1,
          modelRemoved: true, modelNames: ["sd-mock"],
          chats: [{ windowMs: laterE2e, modelMs: laterE2e - laterApp, appMs: laterApp, modelCalls: 1 }],
        }),
      ],
      summary: { hang: 0, regression: 0, ok: 2, blocked: 0, skipped: 0 },
      firstChat: d3ChatLedger(laterE2e, laterE2e - laterApp, laterApp, 2),
    },
  ],
});

for (const filename of ["perf-5-first-chat-linux.json", "sessions.json"]) {
  for (const [label, firstE2e, laterE2e, laterApp] of [["x64", 1418, 418, 412], ["arm64", 662, 188, 184]]) {
    test(`[SD-PERF-⑤b] Linux D3 multi-window ${filename} (${label}) renders the measured later-chat card with model name`, () => {
      const dir = tmp();
      try {
        writeFileSync(join(dir, filename), JSON.stringify(linuxD3HtmlDoc({ firstE2e, laterE2e, laterApp })));
        const res = runReport(dir);
        assert.equal(res.status, 0, `stderr: ${res.stderr}`);
        const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
        const card = laterCards(html)[0];
        assert.ok(card, "the ⑤b card renders");
        const expectedLater = laterE2e >= 1000 ? `${(laterE2e / 1000).toFixed(1)}s` : `${laterE2e}ms`;
        assert.match(card, new RegExp(`<span class="span-value">${expectedLater.replace(".", "\\.")}</span>`),
          "⑤b's big number is the measured later-chat-e2e from the later session");
        assert.match(card, /<span class="model-kind kind-mock">mock 模型（打桩）<\/span>/,
          "⑤b keeps the mock-model tag");
        assert.match(card, /sd-mock（打桩 mock，非真实模型）/,
          "⑤b keeps the recorded model name");
        assert.ok(!card.includes("不适用"), "a measured later chat must not hit the notApplicable card");
        assert.ok(!/badge[^>]*>(不适用|未判定|跳过（合理）)/.test(card), "it is a judged card");
        const five = firstCards(html)[0];
        assert.ok(five, "the ⑤ card renders");
        const expectedFirst = firstE2e >= 1000 ? `${(firstE2e / 1000).toFixed(1)}s` : `${firstE2e}ms`;
        assert.match(five, new RegExp(`<span class="span-value">${expectedFirst.replace(".", "\\.")}</span>`),
          "⑤ still shows the first answered window");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

test("[SD-PERF-⑤b] Windows/macOS multi-session docs pick the measured later-chat row over skipped/notApplicable twins", () => {
  const skippedLater = (r, extra = {}) => LATER_CHAT_ROW_IN_TEST(r)
    ? { ...r, verdict: "skipped", durationMs: null, notApplicable: true, note: "no later chat was answered", ...extra }
    : r;
  function LATER_CHAT_ROW_IN_TEST(r) { return r.component === "later-chat-e2e" || r.component === "later-chat-app"; }
  const cases = [
    {
      label: "Windows 3 launch",
      doc: {
        machine: "ci-test", generatedAt: "2026-12-21T12:00:00.000Z", toleranceRatio: 1.4, exitCode: 0,
        sessions: [
          { kind: "first", rows: [D3_ROW("first-chat-e2e", "skipped", null), skippedLater(D3_ROW("later-chat-e2e", "skipped", null))], summary: { hang: 0, regression: 0, ok: 0, blocked: 0, skipped: 2 } },
          {
            kind: "first",
            rows: [D3_ROW("first-chat-e2e", "ok", 3272), D3_ROW("later-chat-e2e", "ok", 612)],
            summary: { hang: 0, regression: 0, ok: 2, blocked: 0, skipped: 0 },
            firstChat: d3ChatLedger(3272, 100, 3172, 1),
          },
          { kind: "warm", rows: [skippedLater(D3_ROW("later-chat-e2e", "skipped", null, { sessionKind: "warm" }))], summary: { hang: 0, regression: 0, ok: 0, blocked: 0, skipped: 1 } },
        ],
      },
      expected: "612ms",
    },
    {
      label: "macOS 2 launch",
      doc: {
        machine: "ci-test", generatedAt: "2026-12-21T12:00:00.000Z", toleranceRatio: 1.4, exitCode: 0,
        sessions: [
          {
            kind: "first",
            rows: [D3_ROW("first-chat-e2e", "ok", 4100), D3_ROW("later-chat-e2e", "ok", 520)],
            summary: { hang: 0, regression: 0, ok: 2, blocked: 0, skipped: 0 },
            firstChat: d3ChatLedger(4100, 100, 4000, 1),
          },
          { kind: "warm", rows: [skippedLater(D3_ROW("later-chat-e2e", "skipped", null, { sessionKind: "warm" }))], summary: { hang: 0, regression: 0, ok: 0, blocked: 0, skipped: 1 } },
        ],
      },
      expected: "520ms",
    },
  ];
  for (const c of cases) {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "sessions.json"), JSON.stringify(c.doc));
      const res = runReport(dir);
      assert.equal(res.status, 0, `${c.label}: stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
      const card = laterCards(html)[0];
      assert.ok(card, `${c.label}: the ⑤b card renders`);
      assert.match(card, new RegExp(`<span class="span-value">${c.expected}</span>`),
        `${c.label}: ⑤b picks the measured later-chat row, not a skipped/notApplicable twin`);
      assert.ok(!card.includes("不适用"), `${c.label}: notApplicable must not fire over a measured later chat`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("[SD-PERF-⑤b] multi-window ⑤b counts a failing measured later chat once and never turns all-skipped into a pass", () => {
  const dir = tmp();
  try {
    const notApplicableLater = (r) => (r.component === "later-chat-e2e"
      ? { ...r, verdict: "skipped", durationMs: null, notApplicable: true, note: "no later chat was answered" }
      : r);
    const failing = {
      machine: "ci-test", generatedAt: "2026-12-21T12:00:00.000Z", toleranceRatio: 1.4, exitCode: 1,
      sessions: [
        { kind: "first", rows: [notApplicableLater(D3_ROW("later-chat-e2e", "skipped", null))], summary: { hang: 0, regression: 0, ok: 0, blocked: 0, skipped: 1 } },
        {
          kind: "first",
          rows: [D3_ROW("first-chat-e2e", "ok", 3272), D3_ROW("later-chat-e2e", "hang", 90000)],
          summary: { hang: 1, regression: 0, ok: 1, blocked: 0, skipped: 0 },
          firstChat: d3ChatLedger(3272, 100, 3172, 1),
        },
        { kind: "warm", rows: [notApplicableLater(D3_ROW("later-chat-e2e", "skipped", null, { sessionKind: "warm" }))], summary: { hang: 0, regression: 0, ok: 0, blocked: 0, skipped: 1 } },
      ],
    };
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(failing));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.match(html, /<span class="meta">hang 1 · 口径错误 0 · regression 0/,
      "the measured later-chat hang is counted once, not once per session");
    const card = laterCards(html)[0];
    assert.match(card, /<header><span class="title">⑤b 后续对话<\/span><span class="badge"[^>]*>超时\/超标<\/span>/,
      "⑤b's badge turns red for the measured hang");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const allSkipped = tmp();
  try {
    const doc = linuxD3HtmlDoc({ firstE2e: 1418 });
    doc.sessions[1].rows = [
      D3_ROW("later-chat-e2e", "skipped", null, { notApplicable: true, note: "no later chat was answered" }),
      D3_ROW("later-chat-app", "skipped", null, { notApplicable: true, note: "no later chat was answered" }),
    ];
    doc.sessions[1].summary = { hang: 0, regression: 0, ok: 0, blocked: 0, skipped: 2, notApplicable: 2 };
    writeFileSync(join(allSkipped, "perf-5-first-chat-linux.json"), JSON.stringify(doc));
    const res = runReport(allSkipped);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(allSkipped, "win安装包性能报告.html"), "utf8");
    const card = laterCards(html)[0];
    assert.match(card, /<header><span class="title">⑤b 后续对话<\/span>[^<]*<span[^>]*>不适用<\/span>/,
      "all-skipped/notApplicable ⑤b stays 不适用, never green");
    assert.ok(!/badge[^>]*>通过/.test(card), "it must not wear a passing badge");
  } finally {
    rmSync(allSkipped, { recursive: true, force: true });
  }
});

test("[SD-PERF-⑤b] Linux D3 multi-window ⑤b history plots the measured later-chat points from every run", () => {
  const parent = tmp();
  const cur = join(parent, "20261218-100000");
  const prev = join(parent, "20261217-100000");
  try {
    mkdirSync(cur, { recursive: true });
    mkdirSync(prev, { recursive: true });
    const prevDoc = linuxD3HtmlDoc({ firstE2e: 4000, laterE2e: 500, laterApp: 490 });
    prevDoc.generatedAt = "2026-12-17T12:00:00.000Z";
    prevDoc.sessions[0].rows.push(D3_ROW("later-chat-e2e", "skipped", null, { notApplicable: true, note: "no later chat was answered" }));
    writeFileSync(join(prev, "perf-5-first-chat-linux.json"), JSON.stringify(prevDoc));
    const curDoc = linuxD3HtmlDoc({ firstE2e: 1418, laterE2e: 418, laterApp: 412 });
    curDoc.generatedAt = "2026-12-18T12:00:00.000Z";
    curDoc.sessions[0].rows.push(D3_ROW("later-chat-e2e", "skipped", null, { notApplicable: true, note: "no later chat was answered" }));
    writeFileSync(join(cur, "perf-5-first-chat-linux.json"), JSON.stringify(curDoc));
    const res = runReport(cur);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(cur, "win安装包性能报告.html"), "utf8");
    const trend = html.split('<details class="card trend"').slice(1).find((s) => s.includes("⑤b 后续对话"));
    assert.ok(trend, "the ⑤b trend card renders");
    assert.match(trend, /<span class="title">⑤b 后续对话 · 趋势（左起最早 → 右最新：/,
      "both runs are on ⑤b's trend");
    assert.ok(trend.includes("500ms") && trend.includes("418ms"),
      "the trend plots the earlier measured later chat and the current one");
    assert.match(trend, /<polyline fill="none" stroke="#0ea5e9" stroke-width="2" points="[^"]+"/,
      "the two measured points are connected on ⑤b's curve (skipped twins are not counted)");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- [SD-PERF] G7: backend + fixture dimension --------------------------------------
// The report must state WHICH backend this run measured and (for a Hyperbot run)
// which fixture answered, so a JiuwenSwarm artifact is never read as Hyperbot and
// a stub-backed chat timing is never compared with a bundled-runtime one. These
// pin the two sources (size doc agentBackend, win smoke's scan-targets hand-off)
// and the inference fallback for older artifacts, plus the 「新增」 marker on the
// Hyperbot-only guard rows this plan introduced.

test("G7: size doc agentBackend + smoke hand-off fixture surface in the page header and overall bar", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "perf-1-installer-size-win.json"), JSON.stringify({
      ...SIZE_OK,
      machine: "ci-test",
      agentBackend: "hyperbot",
      rows: [{ component: "installer", durationMs: 587, verdict: "ok", budget: 830, sessionKind: "size" }],
    }));
    writeFileSync(join(dir, "perf-6-residue-scan-targets-win.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "residue-scan-targets",
      appCopy: "C:\\tmp\\a", dataDir: "C:\\tmp\\d", smokeDir: "C:\\tmp\\s",
      agentBackend: "hyperbot", fixture: "stub",
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const h1 = /<h1>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? "";
    assert.match(h1, /<span class="be-badge">后端 hyperbot · fixture stub<\/span>/,
      "the H1 badge names backend + fixture");
    assert.match(html, /<div class="overall">[\s\S]*?<span class="be-tag" title="本次测量的后端（version\.json agentBackend）">后端 <b>hyperbot<\/b> · fixture <b>stub<\/b><\/span>/,
      "the overall bar repeats backend + fixture with its source");
    assert.match(html, /后端 hyperbot（version\.json agentBackend） · fixture stub/,
      "the sub line states where the backend came from");
    assert.match(html, /class="be-tag">后端 hyperbot<\/span>/, "each card header carries the compact backend tag");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G7: without a recorded agentBackend the report infers it from the rows (hyperbot-* / jiuwenswarm-only)", () => {
  // Hyperbot inference: a hyperbot-* row with no agentBackend anywhere.
  {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "perf-1-installer-size-win.json"), JSON.stringify({
        ...SIZE_OK,
        rows: [{ component: "hyperbot", durationMs: 402.1, verdict: "observed", budget: null, sessionKind: "size" }],
      }));
      const res = runReport(dir);
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
      assert.match(html, /<h1>[\s\S]*?<span class="be-badge">后端 hyperbot<\/span>/,
        "a hyperbot row infers backend hyperbot and the H1 badge says so");
      assert.ok(!html.includes("fixture"), "no smoke hand-off means no fixture claim");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // JiuwenSwarm inference: only jiuwenswarm-only components present.
  {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "perf-3-cold-start-win.json"), JSON.stringify({
        machine: "ci-test", generatedAt: "t", kind: "cold-start", exitCode: 0,
        rows: [{ component: "jw-ready", durationMs: 8000, verdict: "ok", budget: 30000, sessionKind: "first" }],
      }));
      const res = runReport(dir);
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
      assert.match(html, /<h1>[\s\S]*?<span class="be-badge">后端 jiuwenswarm<\/span>/,
        "a jw-ready row infers backend jiuwenswarm");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // Nothing recorded and nothing to infer from: 未知, never a fabricated backend.
  {
    const dir = tmp();
    try {
      const res = runReport(dir);
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
      assert.match(html, /<h1>[\s\S]*?<span class="be-badge">后端 未知<\/span>/,
        "an empty artifact records no backend — 未知, never a guess");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("G7: the scan-targets hand-off is a fallback source when the size doc has no agentBackend", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "perf-1-installer-size-win.json"), JSON.stringify(SIZE_OK));
    writeFileSync(join(dir, "perf-6-residue-scan-targets-win.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "residue-scan-targets",
      appCopy: "C:\\tmp\\a", dataDir: "C:\\tmp\\d",
      agentBackend: "hyperbot", fixture: "bundled-runtime",
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.match(html, /<h1>[\s\S]*?<span class="be-badge">后端 hyperbot · fixture bundled-runtime<\/span>/);
    assert.match(html, /本次测量的后端（smoke 交接）/, "the source attribute names the smoke hand-off");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G7: the Hyperbot-only guard rows wear the 新增 marker; long-standing rows do not", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "perf-1-installer-size-win.json"), JSON.stringify({
      ...SIZE_OK,
      rows: [
        { component: "installer", durationMs: 587, verdict: "ok", budget: 830, sessionKind: "size" },
        { component: "hyperbot", durationMs: 402.1, verdict: "observed", budget: null, sessionKind: "size" },
      ],
    }));
    writeFileSync(join(dir, "perf-3-cold-start-win.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "cold-start", exitCode: 0,
      rows: [
        { component: "hyperbot-ready", durationMs: 12600, verdict: "observed", budget: 160000, sessionKind: "first" },
      ],
    }));
    // [SD-PERF-小指标] The chat segments are api-domain rows: they live in the
    // chat doc, not in a launch doc. This fixture used to file hyperbot-submit
    // under ③ and relied on the ⑤ card's old generic branch (a doc with no
    // ledger printed every row it was handed, wherever the row came from) to
    // put its marker on screen. Since the row filter applies to every judged
    // ⑤ (F19), the marker is asserted on a chat row the card does list —
    // hyperbot-dispatch, one of ⑤'s listed segments. hyperbot-submit is the
    // host round trip immediately before the dispatch and is deliberately not
    // listed (see SUBMETRIC_OF), so it is no longer a marker witness.
    writeFileSync(join(dir, "perf-5-first-chat-win.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "first-chat", exitCode: 0,
      firstChat: { windowMs: 12000, sumMs: 12000, residualMs: 0, complete: true, missing: [], modelMs: 1000, appMs: 11000, modelCalls: 1, modelNames: ["sd-mock"], chatOrdinal: 1, dataDirCold: true, parts: [], nested: [] },
      rows: [
        { component: "first-chat-e2e", durationMs: 12000, verdict: "ok", budget: 180000, sessionKind: "first" },
        { component: "hyperbot-submit", durationMs: 412, verdict: "observed", budget: 30000, sessionKind: "first" },
        { component: "hyperbot-dispatch", durationMs: 88, verdict: "observed", budget: null, sessionKind: "first" },
      ],
    }));
    writeFileSync(join(dir, "perf-4-warm-start-win.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "warm-start", exitCode: 0,
      rows: [
        { component: "shell-boot", durationMs: 2100, verdict: "ok", budget: 8000, sessionKind: "warm" },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const dot = '<span class="newdot" aria-hidden="true"></span><span class="new-tag">新增</span> ';
    for (const c of ["hyperbot", "hyperbot-ready", "hyperbot-dispatch"]) {
      assert.ok(html.includes(`<td>${dot}${c}`), `${c} must wear the 新增 marker`);
    }
    assert.ok(!html.includes(`<td>${dot}installer`) && !html.includes(`<td>${dot}shell-boot`),
      "long-standing rows never get the 新增 marker");
    assert.ok(html.includes(".newdot {") && html.includes(".new-tag {"),
      "the marker's CSS ships with the report (self-contained)");
    assert.ok(html.includes(".be-badge {") && html.includes(".be-tag {"),
      "the backend badges' CSS ships with the report");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- [SD-PERF] G7 part 2: the two-block layout + the two new table columns --------
// The owner asked for: a Chinese report filename, two fixed blocks (big-metric
// curves you can expand into small-metric curves, then a current test table
// that lists the big metric first and the small metrics under it), and two
// columns worth reading — 起止打点 (the real event pair `xxx -> xxx`) and
// 备注（计算方式）(how the number is produced). The section names tests have
// anchored on for a year (历史趋势曲线 / 七指标卡片) stay in the page as the
// block kickers, so every existing split-based assertion still lands.

test("G7: the two-block layout numbers the big blocks and keeps the anchored section names", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "size.json"), JSON.stringify(SIZE_OK));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // Block 1: big-metric curves, expandable into the small ones.
    assert.match(html, /<div class="section-title">一、大指标曲线图 <span class="section-sub">（点击卡片展开 \/ 收起该指标下的小指标曲线）<\/span><\/div>/,
      "block 1 is the big-metric curve block, numbered and titled");
    // Block 2: the current test table — big metric first, small metrics under it.
    assert.match(html, /<div class="section-title">二、当前测试表格 <span class="section-sub">（先大指标，再小指标；/,
      "block 2 is the current test table, numbered and titled");
    // The anchored names remain, AFTER the numbered title and BEFORE the block
    // content — every `split("历史趋势曲线")[1].split("CI 体系总览")[0]` in this
    // suite relies on that order.
    const iTrend = html.indexOf("历史趋势曲线");
    const iCards = html.indexOf("七指标卡片");
    const iGloss = html.indexOf("指标释义");
    const iCi = html.indexOf("CI 体系总览");
    assert.ok(iTrend > 0 && iCards > iTrend && iGloss > iCards && iCi > iGloss,
      "anchored section names keep their order: 历史趋势曲线 → 七指标卡片 → 指标释义 → CI 体系总览");
    assert.match(html, /<div class="section-kicker">大指标曲线 · 历史趋势曲线/);
    assert.match(html, /<div class="section-kicker">当前测试 · 七指标卡片/);
    // The "七指标卡片" block's slice (used by the ⑤ tests) still contains the cards.
    const cardsSection = html.split("七指标卡片")[1].split("CI 体系总览")[0];
    assert.ok(cardsSection.includes("① 安装包大小"), "the six cards still sit in the 七指标卡片 slice");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("G7: the current-test table carries 起止打点 (real event pair) and 备注（计算方式） columns", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "perf-1-installer-size-win.json"), JSON.stringify({
      ...SIZE_OK,
      rows: [
        { component: "installer", durationMs: 587, verdict: "ok", budget: 830, sessionKind: "size" },
        { component: "backend", durationMs: 934.6, verdict: "ok", budget: 1430, sessionKind: "size" },
        { component: "hyperbot", durationMs: 402.1, verdict: "observed", budget: null, sessionKind: "size" },
      ],
    }));
    writeFileSync(join(dir, "perf-3-cold-start-win.json"), JSON.stringify({
      machine: "ci-test", generatedAt: "t", kind: "cold-start", exitCode: 0,
      rows: [
        { component: "runner-ready", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
        { component: "hyperbot-ready", durationMs: 12600, verdict: "observed", budget: 160000, sessionKind: "first" },
        { component: "api-ready", durationMs: 3000, verdict: "ok", budget: 8000, sessionKind: "first", note: "cross-domain pair 豁免" },
        { component: "jw-ready", durationMs: null, verdict: "skipped", budget: 20000, sessionKind: "first", note: "jw-skipped 豁免" },
      ],
    }));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    // Header order: 组件 / 测量值 / 预算 / 判定 / 起止打点 / 备注（计算方式）.
    assert.match(html, /<thead><tr><th>组件<\/th><th>测量值<\/th><th>预算<\/th><th>判定<\/th><th>起止打点<\/th><th>备注（计算方式）<\/th><\/tr><\/thead>/,
      "the table header carries the two new columns in the asked-for order");
    // 起止打点 is the REAL event pair from the parser's pair table. Scope the
    // lookup to the 七指标卡片 block: the trend cards (part one) render rows
    // with the same component names but no 起止打点 cell.
    const cards = html.split("七指标卡片")[1].split("指标释义")[0];
    const stripTags = (s) => s.replace(/<[^>]+>/g, "");
    const rows = [...cards.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1].trim());
    const spanOf = (comp) => {
      const row = rows.find((r) => {
        const first = /^<td>([\s\S]*?)<\/td>/.exec(r)?.[1] ?? "";
        const head = stripTags(first.split("<div")[0]).replace(/^新增\s*/, "").trim();
        return head === comp;
      });
      return row ? /<td class="span-cell"><code>([^<]+)<\/code><\/td>/.exec(row)?.[1] : undefined;
    };
    // runner-ready, not shell-boot: only the big number's row and its listed
      // small metrics are rendered (SUBMETRIC_OF), and shell-boot is not one.
      assert.equal(spanOf("runner-ready"), "runner-spawn → runner-healthy", "pair-row span is the real `from → to` events");
      assert.equal(spanOf("shell-boot"), undefined, "a row that is not a small metric of ③ is not rendered");
    assert.equal(spanOf("hyperbot-ready"), "hyperbot-start → hyperbot-ready", "G1 pair row names its real events");
    assert.equal(spanOf("api-ready"), "api-spawn → HEALTH-200", "cross-domain pair names both events");
    // jw-ready is skipped on every Hyperbot run and is not a listed small
      // metric, so it has no row; a listed row that was skipped would still
      // state its pair (rowHtml reads the pair table for every row it renders).
      assert.equal(spanOf("jw-ready"), undefined, "an always-skipped row outside the window rule is not rendered");
    assert.match(spanOf("installer") ?? "", /statSync\(installer\)\.size → MB/,
      "a non-timing row says so instead of faking an arrow");
    assert.match(spanOf("hyperbot") ?? "", /piecesMB\.hyperbot → MB/,
      "a size piece names its manifest key");
    // Every span cell is `xxx → xxx` or an explicit non-timing statement —
    // never an empty cell and never a bare component name (pairEventsOf's
    // fallback for a component with no pair).
    const spans = [...html.matchAll(/<td class="span-cell"><code>([^<]+)<\/code><\/td>/g)].map((m) => m[1]);
    assert.ok(spans.length > 0, "span cells render");
    for (const s of spans) {
      assert.ok(s.includes("→") || s.includes("非时间量"), `span cell must be an arrow or an explicit non-timing note: ${s}`);
      assert.ok(!/^[a-z0-9-]+$/.test(s), `span cell must not fall back to a bare component name: ${s}`);
    }
    // 备注（计算方式） explains how: a hand-written derivation for the row
    // the owner reads first, and the gate's own note rides along for rows that
    // carry one.
    assert.match(html, /<td class="note">大指标 = setup\.exe 文件字节直接读取/,
      "installer's 备注（计算方式） says how the big number is read");
    // (the note carrier is api-ready, a listed small metric; jw-ready is
    // skipped on every run and is no longer rendered - see SUBMETRIC_OF.)
    assert.match(html, /<td class="note">[^<]*cross-domain pair 豁免/, "the gate's own note rides along in 备注（计算方式）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// [SD-PERF] G9: the three-end alignment's report side — the backend sources
// now include the mac smoke hand-off (same keys as win) and the Linux api
// gate's perf-5 doc (agentBackend from /health agentExecutor), and the fixture
// vocabulary is shared by all three platforms.
test("G9: mac smoke hand-off and Linux api-gate doc both feed the backend badge, with source labels", () => {
  // mac: hand-off only (no size doc) — smoke 交接 source.
  {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "perf-6-residue-scan-targets-mac.json"), JSON.stringify({
        machine: "macos-15-arm64", generatedAt: "t", kind: "residue-scan-targets",
        appCopy: "/tmp/a", dataDir: "/tmp/d", smokeDir: "/tmp/s",
        agentBackend: "hyperbot", fixture: "bundled-runtime",
      }));
      const res = runReport(dir);
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
      assert.match(html, /<h1>[\s\S]*?<span class="be-badge">后端 hyperbot · fixture bundled-runtime<\/span>/,
        "mac hand-off carries the same agentBackend + fixture keys as win");
      assert.match(html, /本次测量的后端（smoke 交接）/, "the source attribute names the smoke hand-off");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // Linux: api-gate perf-5 doc only (extract-only gate's size doc has null) —
  // the gate's agentBackend is the third source, labelled /health.
  {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "perf-5-first-chat-linux.json"), JSON.stringify({
        machine: "linux-x64", generatedAt: "t", kind: "first-chat", agentBackend: "hyperbot",
        sessions: [{ kind: "first", rows: [{ component: "first-chat-e2e", durationMs: 4000, verdict: "ok", sessionKind: "first" }] }],
        exitCode: 0,
      }));
      const res = runReport(dir);
      assert.equal(res.status, 0, `stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
      assert.match(html, /<h1>[\s\S]*?<span class="be-badge">后端 hyperbot<\/span>/,
        "the Linux api-gate doc names the backend when no size/hand-off doc does");
      assert.match(html, /本次测量的后端（api gate（\/health））/, "the source label names the api gate /health read");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("G9: mac smoke reads agentBackend from version.json, derives the fixture, and writes both on the hand-off", () => {
  const mac = readFileSync(join(here, "scripts", "perf-smoke-mac.sh"), "utf8");
  assert.ok(mac.includes("Contents/Resources/version.json"), "the mac manifest path is version.json under Contents/Resources");
  assert.ok(/AGENT_BACKEND="\$\(\/usr\/bin\/python3/.test(mac), "mac reads agentBackend from the manifest via python3 (no jq on runners)");
  assert.ok(mac.includes('HYPERBOT_FIXTURE="bundled-runtime"'), "a hyperbot package shipping the bundled runtime records fixture bundled-runtime");
  assert.ok(/\{"appCopy":"%s","dataDir":"%s","smokeDir":"%s","agentBackend":%s,"fixture":"%s"\}/.test(mac),
    "the mac scan-targets hand-off carries agentBackend + fixture (win G7 key parity)");
  assert.ok(mac.includes('AGENT_BACKEND_JSON="null"'), "a manifest without agentBackend writes JSON null, never a guessed string");
});

test("G9: linux smoke reads the backend from /health agentExecutor and passes it to the api gate", () => {
  const linux = readFileSync(join(here, "scripts", "perf-smoke-linux.sh"), "utf8");
  assert.ok(linux.includes('"$API_ORIGIN/health"') && linux.includes("agentExecutor"),
    "the smoke queries the authorized /health detail and reads agentExecutor");
  assert.ok(/BACKEND_ARGS=\(--agent-backend "\$AGENT_BACKEND"\)/.test(linux),
    "the backend is passed to perf-api-gate.mjs as --agent-backend");
  assert.ok(/perf-api-gate\.mjs" "\$API_LOG"[\s\S]{0,200}BACKEND_ARGS/.test(linux),
    "the gate invocation forwards BACKEND_ARGS");
});

// --- PR #2603 review round (2026-12-19): the small-metric table is display
// only, and a row it hides must never take its failure with it. Three
// findings (F17/F18/F19), each reproduced here on the shape the reviewer
// described before the fix.

const ROW = (component, durationMs, verdict = "ok") => ({ component, durationMs, verdict, budget: 180000, sessionKind: "first" });

test("[小指标/F18] ⑤: a failing row the card does not list is named on the card, next to a red badge", () => {
  // The group keeps every api row, so `worst` turns red on a hidden failure —
  // but the table listed only the window and its segments. A red badge over a
  // clean table is the contradiction the launch cards already prevent.
  const dir = tmp();
  try {
    const doc = JSON.parse(JSON.stringify(SESSIONS_E2E));
    doc.sessions[0].rows.push(ROW("model-dispatch", 90000, "hang"));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(doc));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = firstCards(html)[0];
    assert.ok(card, "the ⑤ card renders");
    assert.match(card, /<header><span class="title">⑤ 首对话<\/span><span class="badge"[^>]*>(超时\/超标|回归预警|挂死)[^<]*<\/span>/,
      "the badge is red: the hidden failure still counts");
    assert.match(card, /另有 1 项不计入小指标表[^。]*：model-dispatch 90\.0s/,
      "the failing hidden row is named with its value");
    assert.match(card, /判定仍计入总结果/, "the note says the hidden row's verdict still counts");
    // ...and it is NOT promoted into the small-metric table to achieve that.
    // (A row cell is `<td><code>name</code>gloss…</td>`, the shape the other
    // not-listed assertions below use.)
    assert.ok(!/<td>(?:<[^>]+>)*model-dispatch</.test(card), "the hidden row is not listed as a small metric");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[小指标/F17] ⑤b: a failing later-chat-app keeps the badge red and is named on the card", () => {
  // later-chat-app is filtered out of the group's rows (a computed row), so
  // `worst` no longer saw it: the banner said hang 1 while the ⑤b card said
  // 通过 over a one-row table.
  const dir = tmp();
  try {
    const doc = JSON.parse(JSON.stringify(SESSIONS_LATER));
    const app = doc.sessions[0].rows.find((r) => r.component === "later-chat-app");
    app.verdict = "hang";
    app.durationMs = 4000;
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(doc));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = laterCards(html)[0];
    assert.ok(card, "the ⑤b card renders");
    assert.match(card, /<header><span class="title">⑤b 后续对话<\/span><span class="badge"[^>]*>(超时\/超标|回归预警|挂死)[^<]*<\/span>/,
      "the ⑤b badge is red, not green, when a hidden row failed");
    assert.match(card, /另有 1 项不计入小指标表[^。]*：later-chat-app 4\.0s/,
      "the failing hidden row is named on the ⑤b card");
    assert.ok(!/<td>(?:<[^>]+>)*later-chat-app</.test(card), "it is still not listed as a small metric");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[小指标/F19] ⑤: a legacy doc with no first-chat ledger still gets the filtered table and its glossary", () => {
  // The filter lived only inside the `accounting.complete` branch. A legacy
  // sessions.json (no firstChat ledger) fell through to the generic branch and
  // printed every row — nested segments and the computed app row included —
  // which the plan report (always filtered) and the glossary disagreed with.
  const dir = tmp();
  try {
    const doc = JSON.parse(JSON.stringify(SESSIONS_E2E));
    delete doc.sessions[0].firstChat; // the legacy shape: rows only
    // A nested and a computed row, both passing, both unlisted by the rule.
    doc.sessions[0].rows.push(ROW("model-dispatch", 500), ROW("skills-list", 300));
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(doc));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    const card = firstCards(html)[0];
    assert.ok(card, "the ⑤ card renders");
    // Not-listed is asserted on the card's TABLE only: the note that names a
    // failing hidden row (F18) legitimately carries the name outside a <td>.
    const table = card.slice(card.indexOf("<table>"), card.indexOf("</table>"));
    assert.ok(table, "the card has a table");
    for (const hidden of ["model-dispatch", "skills-list", "first-chat-app"]) {
      assert.ok(!new RegExp(`<td>(?:<[^>]+>)*${hidden}<`).test(table),
        `${hidden} is not listed on a legacy doc`);
    }
    assert.ok(!/软件自己花了多久|软件自身/.test(card), "the model-removed app time is not shown on a legacy doc either");
    assert.ok(/<td>(?:<[^>]+>)*first-chat-e2e</.test(table) && /<td>(?:<[^>]+>)*run-enqueue</.test(table),
      "the big row and a listed segment are shown");
    // The glossary lists only rows the report shows, so it names no hidden row.
    const gloss = html.slice(html.indexOf("指标释义"), html.indexOf("</details>", html.indexOf("指标释义")));
    assert.ok(!/<code>(model-dispatch|skills-list|first-chat-app)<\/code>/.test(gloss),
      "the glossary carries no entry for a row the report does not show");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("[小指标/F3] ⑤: the e2e gloss does not promise a reconciliation table the card does not show", () => {
  // PR #2603 review F3 fixed the LEDGER (firstChatAccounting now names the
  // Hyperbot submission pair inside the idle:build->first-byte gap); the
  // owner's display rule (2026-12-19) keeps that reconciliation out of the
  // card. The row note used to say 「分区对账见下方表格」 while no such table
  // rendered — a promise the page did not keep. The note now says the check
  // is the gate's, which is true wherever the table is shown or not.
  const dir = tmp();
  try {
    writeFileSync(join(dir, "sessions.json"), JSON.stringify(SESSIONS_E2E));
    const res = runReport(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
    assert.ok(!/分区对账见下方表格/.test(html), "no promise of a table below");
    assert.match(html, /残差非 0 即判失败/, "the reconciliation is described as the gate's check");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
