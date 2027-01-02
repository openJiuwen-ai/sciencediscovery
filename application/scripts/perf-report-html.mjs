#!/usr/bin/env node
// perf-report-html: render the six-metric guard's JSON outputs (the D3
// unified-metrics contract) into ONE self-contained HTML report — the
// local one-click run's deliverable.
//
// INPUT: a directory holding the gate JSON files the runner wrapper
// collected (any subset is loadable; a missing file reads as "not run",
// never as green). Names come from lib/perf-metrics-files.mjs — never
// hard-coded here; the pre-rename names (size.json / install.json /
// sessions.json / uninstall.json / smoke-paths.json / trend.json) are still
// READ as a fallback so 14-day-old artifacts keep rendering:
//   perf-1-installer-size-<plat>.json        perf-1-installer-size.mjs  (kind "size")
//   perf-2-install-duration-<plat>.json      perf-2-install-duration-mac.sh / -win.ps1 (kind "install")
//   perf-3-cold-start-<plat>.json            perf-gate.mjs (first session, non-api rows)
//   perf-4-warm-start-<plat>.json            perf-gate.mjs (warm session, non-api rows)
//   perf-5-first-chat-<plat>.json            perf-gate.mjs (api-domain rows + e2e ledger)
//   perf-6-uninstall-residue-<plat>.json     perf-6-uninstall-residue-mac.sh / -win.ps1 (kind "uninstall")
//   perf-6-residue-scan-targets-<plat>.json  perf-smoke-mac.sh (throwaway path hand-off, D7)
//   perf-history-<plat>.json                 OPTIONAL history hand-off (CI artifact chain).
//                    When present its per-run entries extend the sparkline
//                    history; local runs fall back to sibling timestamped
//                    dirs (see "trend history" below).
//   *.log            any *.log in the dir is folded into a collapsible
//                    evidence panel (perf-gate human report, gate stdout)
//
// Each of those may instead arrive under the pre-rename name
// (size.json / install.json / sessions.json / uninstall.json /
// smoke-paths.json / trend.json). Both conventions load, new name first, and
// every platform tag the shared table knows is tried. A missing file reads as
// "not run" either way, so a name that fails to load looks exactly like a
// gate that never ran; that is why the candidates are enumerated in
// lib/perf-metrics-files.mjs rather than discovered here.
//
// TREND HISTORY (sparkline data source — the reason this report has curves):
//   1. perf-history-<plat>.json in <json-dir> (CI: two-strike re-chains the
//      previous runs' entries into it, capped at 30) — each entry's gate
//      rows are one data point per component.
//   2. sibling dirs named ^\d{8}-\d{6}$ next to <json-dir> (the local
//      one-click run's release/perf-local/<stamp>/ layout) — each dir's
//      gate JSONs are one run's points.
//   The current dir's own rows are ALWAYS the last point (it is the
//   freshest measurement). Points are colored by that run's verdict; the
//   budget draws as an orange dashed line; skipped/null durations leave a
//   GAP (an exemption is not a measurement — it must not read as a dip
//   to zero).
//
// OUTPUT: <dir>/win安装包性能报告.html (plus --out <path> override). Self-contained:
// inline CSS only, no network, no JS dependencies. The verdict color
// semantics are fixed project-wide:
//   ok          green    #22c55e
//   regression  orange   #f59e0b
//   hang        red      #ef4444
//   blocked     orange   #f59e0b (cascade, attributed upstream)
//   skipped     bluegray #64748b
//   not-judged  gray     #94a3b8
//
// Exit codes: 0 report written; 2 usage error (no dir / unreadable).
//
// Usage:
//   node scripts/perf-report-html.mjs <json-dir> [--out <path>]
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readMetricDoc,
  readSessionsView,
  metricFileName,
  writerPlatform,
  METRIC_IDS,
  CHAT_ROWS,
} from "./lib/perf-metrics-files.mjs";
// The per-metric prose lives in ONE module so this report and the real-install
// report cannot describe the same metric differently. ⑤ in particular is a
// single window row, never a sum of its nested segments — a renderer that
// restates that in its own words is how the two drift apart.
import { glossaryHtml, cardDerivationHtml } from "./lib/perf-metric-glossary.mjs";
// [SD-PERF] G7: the "起止打点" column is generated from the SAME pair table the
// gates judge against, so a report row can never name an event pair the parser
// does not actually pair. Derived / non-pair rows carry overrides below.
import { pairEventsOf } from "./lib/parse-perf-timeline.mjs";
// [SD-PERF-小指标] WHICH small metrics belong under which big one lives in
// lib/perf-submetrics.mjs (one table, read by this report and checked against
// the pair table by a test). Only rows whose two events both fall inside the
// big metric's own window are a breakdown of it.
import { submetricsOf, isSubmetricOf } from "./lib/perf-submetrics.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function usage() {
  console.log(`usage: node scripts/perf-report-html.mjs <json-dir> [--out <path>] [--machine-filter <off|auto>]`);
}
function failUsage(msg) {
  console.error(`perf-report-html: ${msg}`);
  usage();
  process.exit(2);
}

// --- argv ---------------------------------------------------------------------
// Flag parsing BEFORE positional resolution (F20): `--out <path>` before the
// directory used to swallow the directory — argv filtered the flags but not
// the flag's VALUE, so `--out /tmp/out.html /tmp/dir` resolved jsonDir to
// /tmp/out.html and died with a misleading "dir not found" on a documented
// invocation. Extract the value out of the token stream first, then what
// remains is purely positional.
const rawArgv = process.argv.slice(2);
const positional = [];
let outPath = null;
let machineFilterMode = "auto"; // auto (default): filter when the local chain mixes machines; off: never filter
for (let i = 0; i < rawArgv.length; i++) {
  if (rawArgv[i] === "--out") {
    if (i + 1 >= rawArgv.length) failUsage("--out needs a <path> value");
    outPath = resolve(rawArgv[++i]);
  } else if (rawArgv[i] === "--machine-filter") {
    const v = rawArgv[i + 1];
    if (v !== "off" && v !== "auto") failUsage(`--machine-filter needs off|auto (got "${v ?? ""}")`);
    machineFilterMode = v;
    i++;
  } else if (rawArgv[i].startsWith("--machine-filter=")) {
    // F59: the GNU `--flag=value` form. The report's own hints print
    // `--machine-filter=off` (and have since the machine-split feature
    // landed), but the parser only accepted the two-token form, so a reader
    // who copied the hint out of the report got `unknown flag` and exit 2 —
    // a documented invocation that cannot run. Accept both spellings rather
    // than pick a side: the hint text is user-facing prose, the two-token
    // form is what the tests and scripts already use, and neither is wrong.
    const v = rawArgv[i].slice("--machine-filter=".length);
    if (v !== "off" && v !== "auto") failUsage(`--machine-filter needs off|auto (got "${v}")`);
    machineFilterMode = v;
  } else if (rawArgv[i].startsWith("--")) {
    failUsage(`unknown flag: ${rawArgv[i]} (only --out and --machine-filter are supported)`);
  } else {
    positional.push(rawArgv[i]);
  }
}
if (positional.length < 1) failUsage("missing <json-dir> path");
const jsonDir = resolve(positional[0]);

if (!existsSync(jsonDir)) failUsage(`json dir not found: ${jsonDir}`);

// --- load what is there (missing files read as not-run, never green) ------------
// Every metric is read through the shared name table (new name first, legacy
// name as fallback), so a 14-day-old artifact still renders. The doc shapes
// this renderer consumes are unchanged — only where they are read from moved.
//
// ③④⑤ arrive as ONE session array: `readSessionsView` reassembles the three
// files (or hands back a legacy `sessions.json` whole), which is why the ⑤
// two-round merge and every fix inside it (F24/F27/F28/F29/F30) need no change.
// A corrupt file still comes back as `{ parseError, path, kind: "corrupt" }`
// (F19: a bad gate output is a "not run" with a reason, never a usable doc).
//
// There is deliberately no per-platform name list here. An earlier version of
// this renderer hard-coded `perf-<id>-linux.json` beside each legacy name;
// that list knew one platform, so the same metric was discoverable on Linux and
// invisible on win/mac. `readMetricDoc` tries EVERY platform tag the shared
// table knows, which is what makes a dir downloaded on any machine readable.
const metricDocOf = (id) => readMetricDoc(jsonDir, id)?.doc ?? null;
const sizeDoc = metricDocOf("1-installer-size");
const installDoc = metricDocOf("2-install-duration");
const uninstallDoc = metricDocOf("6-uninstall-residue");
// [SD-PERF] 7th metric — prompt characters (observation only, hyperbot backend).
const promptSizeDoc = metricDocOf("7-prompt-size");
const smokePaths = metricDocOf("6-residue-scan-targets");
const sessionsView = readSessionsView(jsonDir);
const sessionsDoc = sessionsView.doc;
// ③④⑤ no longer share a file, so each card's reason must name ITS OWN file
// (`perf-3-cold-start-win.json`, not "sessions.json" — that name is gone and
// pointing a reader at it sends them looking for a file the artifact never
// had). When the metric really was read from a legacy `sessions.json` the
// reader still gets the truth: readMetricDoc hands back the file it opened.
const sessionMetricFile = (id) => readMetricDoc(jsonDir, id)?.file ?? metricFile(id);
// The platform tag for the 未运行 reasons. A reason names the file that was
// NOT found, so the name has to carry THIS artifact's platform — a hard-coded
// "win" would tell a mac reader to look for a file that never existed.
//
// Order, most authoritative first:
//   1. a platform tag already seen on a file that WAS read in this dir;
//   2. the D3 machine tag (SD_PERF_MACHINE, e.g. macos-15-arm64);
//   3. the process's own platform;
//   4. "win" — only reachable on a dir with nothing in it and no machine tag.
const platformTag = (() => {
  for (const id of METRIC_IDS) {
    const m = /-(win|mac|linux)\.json$/.exec(readMetricDoc(jsonDir, id)?.file ?? "");
    if (m) return m[1];
  }
  for (const doc of [sizeDoc, installDoc, uninstallDoc, sessionsDoc, promptSizeDoc]) {
    const tag = String(doc?.machine ?? "").toLowerCase();
    if (tag.includes("win")) return "win";
    if (tag.includes("mac") || tag.includes("darwin") || tag.includes("osx")) return "mac";
    if (tag.includes("linux")) return "linux";
  }
  try {
    return writerPlatform();
  } catch {
    return "win";
  }
})();
const metricFile = (id) => readMetricDoc(jsonDir, id)?.file ?? metricFileName(id, platformTag);

// fold *.log files (max 200KB each, evidence panels)
const logFiles = [];
if (existsSync(jsonDir)) {
  for (const f of readdirSync(jsonDir)) {
    if (f.endsWith(".log")) {
      const p = join(jsonDir, f);
      try {
        const text = readFileSync(p, "utf8");
        logFiles.push({ name: f, text: text.length > 200000 ? text.slice(-200000) + "\n…(truncated, full log at " + p + ")" : text });
      } catch {}
    }
  }
}

// --- helpers --------------------------------------------------------------------
const VERDICT_COLOR = {
  ok: "#22c55e",
  regression: "#f59e0b",
  hang: "#ef4444",
  // Same red as hang: perf-gate exits 1 on both, so a card must not wear
  // amber for one and red for the other. The WORD differs (口径错误, not
  // 超时) because the failure does — nothing stalled, the pair is unusable.
  misordered: "#ef4444",
  blocked: "#f59e0b",
  skipped: "#64748b",
  // [SD-PERF] G10 观测 — a measured value with no line yet (phase 1). Same
  // grey/blue family as not-judged, a different WORD: nothing is missing, the
  // budget simply has not been set.
  observed: "#0ea5e9",
  "not-judged": "#94a3b8",
  // [SD-PERF-⑤b] 不适用 — the sub-metric had nothing to answer (one message
  // sent). Same grey family as skipped (nothing was measured), a different
  // WORD: 跳过 means "this round did not send a chat", 不适用 means "there is
  // no 2nd chat to time". Neither is ever green.
  notApplicable: "#64748b",
};
// `not-judged` reads 未判定, matching real-install-report.mjs. The two
// renderers carry separate tables, so the same verdict key wore two names
// (未判定 there, 未测量 here) and a reader comparing ①/② across the two reports
// could take them for two different states.
//
// 未判定 says only that no verdict was reached — never WHY, because the sources
// disagree about the reason (an exit-3 size doc whose manifest lacks a piece, a
// blocked row, an empty group) and the note column states each one precisely.
//
// Note what this label is NOT: the meta line's 未测量 N/6 counts whole
// UNMEASURED groups and stays 未测量, as does the ⑤ exemption badge and the
// skipped-row note fallback — those genuinely mean nothing was measured. The
// badge is different: worstRowVerdict puts it on a card that can carry measured
// rows, so 未测量 there contradicted the 554.2MB printed under it (the card-level
// form of the F20 contradiction).
const VERDICT_LABEL = {
  ok: "通过",
  regression: "回归预警",
  hang: "超时/超标",
  // Not 超时: nothing stalled. The pair's two events arrived in an order the
  // pair table says cannot happen, so the row has no duration to judge.
  misordered: "口径错误",
  blocked: "被上游阻塞",
  skipped: "跳过（合理）",
  observed: "观测中",
  "not-judged": "未判定",
  notApplicable: "不适用",
};

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return "—";
  // F44: tick values are division products ((yMax/4)*k) and arrive as
  // 0.30000000000000004-style floats — the integer-ms fast path would
  // print the residue into the SVG. Non-integer inputs round to one
  // decimal; integer ms keep the exact value.
  const v = Number.isInteger(ms) ? ms : Math.round(ms * 10) / 10;
  if (v >= 1000) return (v / 1000).toFixed(1) + "s";
  return v + "ms";
}
function fmtMB(mb) {
  if (mb === null || mb === undefined) return "—";
  // F42: sizes are floats on the wire (version.json piecesMB) — a 600→554.2
  // move printed 54.200000000000045MB; round to one decimal, the same
  // precision the gate rows themselves report.
  return (Math.round(mb * 10) / 10) + "MB";
}
// [SD-PERF] 7th metric: prompt characters are counts, never a duration/size —
// printed as an integer with the unit suffix so a reader cannot take them for ms.
function fmtChars(n) {
  if (n === null || n === undefined) return "—";
  return Math.round(n) + " chars";
}

function verdictBadge(v) {
  const c = VERDICT_COLOR[v] || "#94a3b8";
  const l = VERDICT_LABEL[v] || v;
  return `<span class="badge" style="background:${c}1a;color:${c};border:1px solid ${c}55">${esc(l)}</span>`;
}

// The api-domain rows are named by the SHARED table, not a local copy: this
// renderer splits a session's rows into the ③④ launch cards and ⑤, and the
// writers split the same rows into files — if the two lists ever drifted, a row
// would be filed under one metric and rendered under another. CHAT_ROWS is the
// twelve rows (the eight segments, the e2e window, the derived app row and the
// two ⑤b later-chat rows) both sides agree on. The later-chat pair is split
// out into its own ⑤b card below, so ⑤ itself still shows the first chat only.
const CHAT_ONLY_COMPONENTS = CHAT_ROWS;
const LATER_CHAT = ["later-chat-e2e", "later-chat-app"];

// [SD-PERF-③④] THE SPAN EACH LAUNCH CARD'S BIG NUMBER TAKES.
// Mirrors LAUNCH_SPAN_COMPONENT in real-install-report.mjs — the two reports
// must plot the same quantity or their ③ curves stop sharing an axis.
//
// ③ = wizard-ui-ready  「正在准备工作环境」→「选择一个模型提供方」（无用户数据冷启动，B 口径 2026-12-16）
// ④ = ui-ready         「正在准备工作环境」→ 对话界面（热启动）
//
// These replace the SUM of that launch's components, which was never a span:
// agent-ready already contains shell-boot and ui-ready (same origin), so adding
// the column counted one launch several times. Measured on the 12-15 run this
// replaced: the sum printed ③ 99.2s / ④ 40.5s while the same log's
// user-perceived rows read 18.3s / 11.2s — the two numbers the owner
// hand-timed (18s / 12s). The report's own glossary warned that the sum is
// not what a user waits for, one fold above the number — and then printed the
// sum as the number. (The trap wording itself lives in
// lib/perf-metric-glossary.mjs only; this comment deliberately does not quote
// it, because the drift test greps this file for it.)
const LAUNCH_SPAN_COMPONENT = { first: "wizard-ui-ready", warm: "ui-ready" };


// What each component MEASURES, in the report's own words. A row that says
// "agent-build 2.6s" is a number without a claim: the reader cannot tell
// whether it is a sum, a span or a sample, nor which product moment it
// brackets. These entries name the two events the span is taken between, so
// every number in the table can be read back to the log line that produced it.
const COMPONENT_GLOSS = {
  "shell-boot": "壳进程从加载模块到拉起技术栈",
  "unpack": "首次运行解包运行时载荷（热启动会短路，刻意报缺失）",
  "runner-ready": "runner 进程从 spawn 到健康",
  "memory-graph-ready": "记忆图服务从 spawn 到健康",
  "evolve-ready": "Evolve 服务从 spawn 到健康",
  "api-ready": "技术栈 spawn API → 壳自己的 HEALTH-200 探针返回",
  "jw-ready": "JiuwenSwarm 从 spawn 到 IS-UP",
  "agent-ready": "壳从加载模块到 AGENT-READY（集群可达）",
  // ui-ready is the launch a USER perceives; agent-ready above is a different
  // question (is the cluster reachable) answered by a poll that runs in
  // PARALLEL with the UI load. The gloss says so, because a reader comparing
  // the two rows otherwise assumes one contains the other.
  "ui-ready": "★ 用户感知：壳从加载模块到加载页消失、对话界面出图（有数据启动）",
  // The no-user-data twin of ui-ready (SD-PERF-③). A reader who has both rows
  // side by side needs to see that they are not two measurements of one thing:
  // different origin, different screen, different launch.
  "wizard-ui-ready": "★ 用户感知：「正在准备工作环境」→「选择一个模型提供方」出图（无用户数据冷启动）",
  "shell-ui": "界面自己的渲染耗时：loadUi-loadURL → 界面出图",
  "warmup-done": "AGENT-READY → 预热发起首个对话",
  "run-enqueue": "API 接受提问 → 入队完成",
  "run-schedule": "调度器接手 → 调度完成",
  "agent-build": "构建 agent → 构建完成（内含 skills-list 与 skills-import）",
  "skills-list": "列出技能清单（嵌套在 agent-build 内）",
  "skills-import": "导入技能（嵌套在 agent-build 内）",
  "model-dispatch": "模型网关发出请求 → 首个阶段完成（嵌套在 first-byte 内）",
  "first-byte": "首个回答字节进入 → 该段完成（内含 model-dispatch）",
  "recording-done": "录制收尾（嵌套在首字节之后的 tail 内）",
  // [SD-PERF-⑤] Q1 (2026-12-16): the BIG number is the whole window
  // (first-chat-e2e, run-enqueue-enter → first-chat-run-end-mark) — the user's
  // own timing definition. first-chat-app is the model-removed small metric
  // listed separately, never mixed with the big number.
  "first-chat-e2e": "★ 大指标（整窗）：run-enqueue-enter → run 终态标记 的墙钟跨度（含模型往返；非各段相加）",
  "first-chat-app": "小指标（已去除模型）：整窗减去落在窗内的模型段 —— 软件自己花了多久",
  // ⑤b (SD-PERF-⑤b). The LATER chats of one launch: the 2nd message onward on
  // the same session, after the first chat has finished. A reader with ⑤ and ⑤b
  // side by side must not read them as one thing measured twice — the first chat
  // pays the one-off costs (skills import, cold caches), a later chat does not.
  // A session with no second message reports both rows "not applicable".
  // [SD-PERF-⑤b] Q2 (2026-12-16): same rule as ⑤ — the BIG number is the whole
  // window (later-chat-e2e); later-chat-app (model removed) is a small metric.
  "later-chat-e2e": "★ 大指标（整窗）：后续对话（同一会话第 2 条起）run-enqueue-enter → run 终态标记 的墙钟跨度（含模型往返；多条取最差）",
  "later-chat-app": "小指标（已去除模型）：后续对话整窗减去落在窗内的模型段 —— 软件自己花了多久（多条取最差）",
  // [SD-PERF] G1/G3 hyperbot rows. They only exist on a packaged Hyperbot
  // launch (a session with no hyperbot-* runtime evidence emits none of them),
  // so a reader sees them appear/disappear by backend, not by failure.
  "hyperbot-ready": "内嵌 Hyperbot 运行时从启动到就绪（仅 Hyperbot 包；启动 160s 超时之上判 hang）",
  "hyperbot-submit": "提交 host execution 的往返：agent-build 结束 → 提交返回（仅 Hyperbot 包）",
  "hyperbot-dispatch": "提交返回到首个模型请求到达网关：hyperbot-submit-done → model-dispatch-enter（仅 Hyperbot 包；fixed 路由豁免）",
  // The three gates below are SHARED: perf-size-gate.mjs weighs mac/win
  // installers and this PR's Linux binary with the same renderer, and the
  // install/residue gates differ per platform in what they actually sweep.
  // So these entries name only WHAT is measured, never HOW — no "always ok",
  // no argv, no "does the directory still exist". An implementation detail in
  // a gloss becomes a false statement the moment that implementation changes,
  // and on the other two platforms it already was one: mac's port sweep uses
  // lsof and can judge `hang` (perf-uninstall-check-mac.sh:150), and win's
  // data footprint counts ENTRIES under the install dir, where an install
  // directory that survives EMPTY is not residue (perf-uninstall-check-win.ps1).
  // Platform-specific facts stay in each row's own `note`, which the producing
  // gate writes — Linux's ports row already carries
  // "extract-only path; serve not started by this gate".
  "installer": "安装包体积（MB）",
  "backend": "后端载荷体积（MB）",
  "envs-template": "环境模板体积（MB）",
  "python": "Python 运行时体积（MB）",
  "micromamba": "micromamba 体积（MB）",
  // [SD-PERF] G10: embedded Hyperbot runtime, a subset of `backend` recorded
  // separately for observation only (no line yet).
  "hyperbot": "内嵌 Hyperbot 运行时体积（MB；已含在 backend 内，单列是为了按名字看见它的增长；阶段 1 仅观测）",
  "install-extract": "用户显式解包（`extract --to`）的墙钟耗时",
  "install-dit": "macOS 用 `ditto` 拷入应用的墙钟耗时",
  "install-nsis": "Windows 静默安装（安装器 /S + 停表）的墙钟耗时——显式 opt-in（-Silent 或 SD_INSTALL_MODE=silent）才走这条；与向导计时不是同一个量，趋势不混画",
  "install-wizard": "Windows 驱动安装向导装一遍，读安装器自己掐的那一段（点「下一步」→ 完成页出现）",
  "processes": "残留进程数（卸载后仍指向安装位置或数据目录的进程）",
  "ports": "监听端口占用（仍由本应用进程持有的监听套接字数）",
  "data-footprint": "数据残留（安装位置或数据目录里还剩多少东西）",
  // [SD-PERF] 7th metric (prompt-size): unit is CHARACTERS, not ms/MB. The
  // big row is the sum chars = system + history + tools; the three part rows
  // are its composition, each a length, not a duration. Phase 1 is
  // observation only (no line).
  "prompt-size": "首对话首轮任务请求发出前提示词字符数合计（system + history + tools；仅 hyperbot 后端；一期仅观测）",
  "prompt-size-system": "system prompt 字符数（最终 systemPrompt.length）",
  "prompt-size-history": "history 字符数（消息列表 JSON.stringify 后的长度）",
  "prompt-size-tools": "tools 字符数（工具定义 JSON.stringify 后的长度）",
};

// The first-chat window is NOT the sum of the eight segments, and a report
// that lets it look like one is wrong in a way the numbers hide: on the
// 2026-12-10 x64 run the nine rows add up to 10338ms against a 5048ms window,
// so a reader who sums the column is off by 104.8%.
//
// What the window IS: the wall-clock span from run-enqueue-enter to the run's
// terminal mark. What DOES add up is a disjoint partition of that span — four
// instrumented segments, three explicitly named idle gaps between them, and
// the tail after the first answer byte. `sumMs === windowMs` with residual 0
// is the checkable form of that claim, and the gate fails the run when the
// residual is not 0 (accountingVerdict).
//
// The four NESTED segments are measured and reported but never added: their
// containment is exactly why the column cannot be summed.
const FIRST_CHAT_PARTITION_GLOSS = {
  "run-enqueue": "API 接受提问 → 入队完成",
  "idle:enqueue->schedule": "间隙：入队完成 → 调度器接手",
  "run-schedule": "调度器接手 → 调度完成",
  "idle:schedule->build": "间隙：调度完成 → 开始构建 agent",
  "agent-build": "构建 agent（内含两个 skills 段）",
  "idle:build->first-byte": "间隙：构建完成 → 首个回答字节",
  "first-byte": "首个回答字节（内含 model-dispatch）",
  "tail:first-byte->run-end": "首字节之后到 run 终态：后续轮次 + 录制 + 收尾（内含 recording-done）",
};
const FIRST_CHAT_NESTED_GLOSS = {
  "skills-list": "已含在 agent-build 内，不参与求和",
  "skills-import": "已含在 agent-build 内，不参与求和",
  "model-dispatch": "已含在 first-byte 内，不参与求和",
  "recording-done": "已含在 tail 内，不参与求和",
};

// [SD-PERF] G7: the Hyperbot-only guard rows added by this plan (G1/G3/G10).
// They exist only on a packaged Hyperbot launch; the report marks them with a
// purple dot + 新增 so a reader can tell which lines the plan introduced from
// the long-standing ones.
const HYPERBOT_NEW_COMPONENTS = new Set(["hyperbot", "hyperbot-ready", "hyperbot-submit", "hyperbot-dispatch"]);
function newTagOf(component) {
  return HYPERBOT_NEW_COMPONENTS.has(component)
    ? `<span class="newdot" aria-hidden="true"></span><span class="new-tag">新增</span> `
    : "";
}

// [SD-PERF] G7: the 「起止打点」 column (真实事件口径 `xxx -> xxx`) and the
// 「备注（计算方式）」 column (how the number is derived). The event pair comes
// from the pair table via pairEventsOf() so the report can never name a pair
// the parser does not judge; derived / non-pair rows carry explicit overrides
// below. Values are plain strings (escaped at render), never HTML.
const ROW_SPAN_OVERRIDES = {
  // size: no time span, a byte read — say exactly that rather than a fake arrow.
  "installer": "statSync(installer).size → MB（非时间量，无打点）",
  "backend": "version.json piecesMB.backend → MB（非时间量）",
  "envs-template": "version.json piecesMB[\"envs-template\"] → MB（非时间量）",
  "python": "version.json piecesMB.python → MB（非时间量）",
  "micromamba": "version.json piecesMB.micromamba → MB（非时间量）",
  "hyperbot": "version.json piecesMB.hyperbot → MB（非时间量）",
  // install: the span each platform's installer actually timed.
  "install-nsis": "Start-Process setup.exe /S → 进程退出（脚本停表，无日志打点）",
  "install-wizard": "目录页点「下一步」(sd-install-wizard-tick) → 完成页出现 (SdFinishPageShown)",
  "install-dit": "ditto 开始 → ditto 退出（脚本墙钟，无日志打点）",
  "install-extract": "extract-enter → extract-done（脚本墙钟，无日志打点）",
  "install-dit-unknown": "ditto 开始 → ditto 退出（脚本墙钟，无日志打点）",
  // uninstall: three scans, no duration — verdict only.
  "processes": "卸载完成后扫描进程表（非时间量，取判定）",
  "ports": "卸载完成后扫描监听端口（非时间量，取判定）",
  "data-footprint": "卸载完成后扫描残留条目（非时间量，取判定）",
  // ⑤b derived rows: the later chat's own window.
  "first-chat-app": "run-enqueue-enter → first-chat-run-end-mark（整窗）− [model-sse-summary] 模型段",
  "later-chat-e2e": "第 2 条消息 run-enqueue-enter → first-chat-run-end-mark",
  "later-chat-app": "第 2 条消息 run-enqueue-enter → first-chat-run-end-mark（整窗）− [model-sse-summary] 模型段",
  // ⑦ prompt-size: one point-in-time marker (not a two-event span).
  "prompt-size": "[api] sd-perf component=prompt-size phase=mark chars=…（单点打点，非两事件对）",
  "prompt-size-system": "[api] sd-perf component=prompt-size phase=mark systemChars=…（单点打点）",
  "prompt-size-history": "[api] sd-perf component=prompt-size phase=mark historyChars=…（单点打点）",
  "prompt-size-tools": "[api] sd-perf component=prompt-size phase=mark toolsChars=…（单点打点）",
};
const ROW_HOW_OVERRIDES = {
  "installer": "大指标 = setup.exe 文件字节直接读取，不是小指标相加；小指标是 version.json 体积分项（压缩后 vs 解压后口径不同），用于定位体积来源。",
  "backend": "分项直接读 version.json piecesMB，不相加。",
  "envs-template": "分项直接读 version.json piecesMB，不相加。",
  "python": "分项直接读 version.json piecesMB，不相加。",
  "micromamba": "分项直接读 version.json piecesMB，不相加。",
  "hyperbot": "Hyperbot 内嵌 runtime 分项（已含在 backend 内），直接读；阶段 1 仅观测，阶段 2 定线后纳入回归判定。",
  "install-nsis": "大指标 = NSIS /S 静默安装进程墙钟（脚本停表），不是小指标相加；仅在显式 -Silent / SD_INSTALL_MODE=silent 时走这条（Q3 起所有包默认走向导计时）。",
  "install-wizard": "向导分支：读安装器自己掐的「目录页下一步 → 完成页」两跳（installer.nsh SdFinishPageShown 写 wizard duration）。",
  "install-dit": "macOS：ditto 把 .app 拷入临时目标目录的墙钟。",
  "install-extract": "Linux：`extract --to` 解包临时目录的墙钟。",
  "processes": "独立判定：卸载后仍指向安装位置或数据目录的进程数，命中即 hang（非数值相加）。",
  "ports": "独立判定：卸载后仍由本应用进程持有的监听套接字数，命中即 hang。",
  "data-footprint": "独立判定：安装位置或数据目录剩余条目数，非空即 hang。",
  "first-chat-e2e": "大指标 = 首对话整窗（run-enqueue-enter → first-chat-run-end-mark 的墙钟跨度），不是各段直接相加；下列小指标互相重叠，不可相加（整窗由互不重叠的分区对账，该核对由门禁执行，残差非 0 即判失败）。",
  "first-chat-app": "软件自身耗时 = 整窗 first-chat-e2e − 落在窗内的模型段（[model-sse-summary]）的差值。",
  "later-chat-e2e": "整窗 = 第 2 条消息 run-enqueue-enter → first-chat-run-end-mark 的墙钟跨度（含模型往返；多条取最差）。",
  "later-chat-app": "软件自身耗时 = 整窗 later-chat-e2e − 模型段（[model-sse-summary]）的差值（多条取最差）。",
  "prompt-size": "大指标 = 合计字符数 chars = systemChars + historyChars + toolsChars；下方三行是它的构成分项（不是时长；不是 token 数）。仅 hyperbot 后端首轮任务请求；一期仅观测，无数值线，不影响退出码。",
  "prompt-size-system": "分项直接取 systemChars（最终 systemPrompt.length），不相加。",
  "prompt-size-history": "分项直接取 historyChars（消息列表 JSON.stringify().length），不相加。",
  "prompt-size-tools": "分项直接取 toolsChars（工具定义 JSON.stringify().length），不相加。",
};
function rowSpanHow(r) {
  const comp = r.component;
  const span = ROW_SPAN_OVERRIDES[comp] ?? (COMPONENT_GLOSS[comp] ? pairEventsOf(comp) : "—");
  // The "how" column combines the hand-written derivation (when there is one)
  // with the row's own gate note (when the gate wrote one) — the note is the
  // gate's fact, the override is the renderer's explanation; both are shown.
  const how = [ROW_HOW_OVERRIDES[comp], r.note || r.missing || (r.blockedBy ? `blocked by ${r.blockedBy}` : "")].filter(Boolean).join(" · ");
  return { span, how: how || "—" };
}

function rowHtml(r, unit = "ms") {
  const val = unit === "MB" ? fmtMB(r.durationMs) : unit === "chars" ? fmtChars(r.durationMs) : fmtMs(r.durationMs);
  // The gloss travels with the row. A reader looking at "agent-build 2.6s"
  // should not have to scroll to a separate table to learn what it brackets,
  // and a collapsed card at the bottom of the page is not a place anyone
  // looks while reading a number. The component name's own markup is left
  // exactly as it was — existing row-shape assertions match `<td>name</td>`.
  const gloss = COMPONENT_GLOSS[r.component];
  const { span, how } = rowSpanHow(r);
  return `<tr>
  <td>${newTagOf(r.component)}${esc(r.component)}${gloss ? `<div class="row-gloss">${esc(gloss)}</div>` : ""}</td>
  <td>${val}</td>
  <td>${esc(r.budget ?? "—")}</td>
  <td>${verdictBadge(r.verdict)}</td>
  <td class="span-cell"><code>${esc(span)}</code></td>
  <td class="note">${esc(how)}</td>
</tr>`;
}

// --- trend history (sparkline data) -------------------------------------------------
// The curves' data: one entry per historical run, NEWEST LAST, the current
// dir's own rows always the last point. Sources:
//   1. trend.json inside <json-dir> (CI artifact chain, capped at 30) —
//      when present it IS the history: two-strike re-chains the previous
//      runs' entries into it every CI run.
//   2. sibling dirs named ^\d{8}-\d{6}$ next to <json-dir> — the local
//      one-click run's release/perf-local/<stamp>/ layout.
// A malformed source is skipped (its run leaves a gap in the curve), never
// fatal — the report's deliverable is the current run; history is context.
const STAMP_DIR_RE = /^\d{8}-\d{6}$/;
// the same ranking the ⑤ merge uses: only measured verdicts compete for
// the worse one; skipped/not-judged are exemptions, never measurements.
// misordered ties with hang: the gate exits 1 on both, so a trend point must
// not rank one above the other.
const TREND_SEVERITY = { hang: 5, misordered: 5, regression: 4, blocked: 3, ok: 2, observed: 1, "not-judged": 1, skipped: 0 };

function gateRowsFromDir(dir) {
  // one run dir -> { rows, machine } (rows: the flat gate rows of any
  // subset of the four docs, each keeping its own sessionKind so
  // ③(first)/④(warm) never mix) or null when the dir holds no readable
  // rows at all. machine: the run's D3 machine tag when any doc carries
  // one — the trend chain filters on it (a mac run and a win run are
  // different machines; their durations are not comparable points on one
  // curve, and a mixed chain would fake deltas between hardware).
  const out = [];
  let sawRows = false;
  let machine = null;
  let generatedAt = null; // the run's own timestamp — the current run's x label
  // ①②⑥ are read one metric at a time; ③④⑤ go through the session view, which
  // reassembles the three files (or hands back a legacy `sessions.json` whole).
  // Reading each of the three separately would open a legacy `sessions.json`
  // three times and file every row three times — the curve would show a run
  // three times over. The view is what guarantees "each row exactly once".
  const docs = [];
  for (const id of ["1-installer-size", "2-install-duration", "6-uninstall-residue", "7-prompt-size"]) {
    const hit = readMetricDoc(dir, id);
    if (hit && hit.doc && !hit.doc.parseError) docs.push(hit.doc);
  }
  const view = readSessionsView(dir);
  if (view.doc && !view.doc.parseError) docs.push(view.doc);
  for (const doc of docs) {
    if (!machine && typeof doc.machine === "string" && doc.machine) machine = doc.machine;
    if (!generatedAt && typeof doc.generatedAt === "string" && doc.generatedAt) generatedAt = doc.generatedAt;
    const rows = Array.isArray(doc.sessions)
      ? doc.sessions.flatMap((s) => s.rows || [])
      : doc.rows || [];
    for (const r of rows) {
      if (!r || !r.component) continue;
      sawRows = true;
      out.push(r);
    }
  }
  return sawRows ? { rows: out, machine, generatedAt } : null;
}

function mergeApiRow(rows) {
  // one run's ⑤ point for a component: the same worse-verdict merge the
  // current-run ⑤ block applies — a round's skipped exemption can never
  // bury the other round's real measurement.
  let best = null;
  for (const r of rows) {
    if (!best || (TREND_SEVERITY[r.verdict] ?? 0) > (TREND_SEVERITY[best.verdict] ?? 0)) best = r;
  }
  return best;
}

// sparkline: one polyline per row, x = run index, y = durationMs.
// Points are colored by THAT run's verdict; skipped/null durations leave a
// GAP (an exemption is not a measurement — it must not read as a dip to
// zero); the budget draws as an orange dashed line when in range.
function sparklineSvg(series, opts = {}) {
  // series: [ row | null, ... ] (newest last; null = that run has no point)
  const W = opts.width ?? 300;
  const H = opts.height ?? 44;
  const measured = series.filter((r) => r && typeof r.durationMs === "number");
  if (measured.length === 0) return "";
  const maxV = Math.max(...measured.map((r) => r.durationMs), 1);
  const budget = typeof opts.budget === "number" ? opts.budget : null;
  // THE BUDGET ONLY SETS THE SCALE WHEN IT IS NEAR THE DATA.
  //
  // It used to always win: `yMax = max(maxV, budget) * 1.08`. On ③ the
  // automation's per-component budgets SUM to 557s while the measured runs are
  // 17.5s and 56.7s, so the plot spent 90% of its height on empty space and the
  // data collapsed into a line lying on the axis. A reference line 10x away is
  // not context, it is a rescale.
  const budgetNearData = budget !== null && budget <= maxV * 2;
  const yMax = budgetNearData ? Math.max(maxV, budget) * 1.08 : maxV * 1.15;
  const y = (v) => (H - 5 - (v / yMax) * (H - 12)).toFixed(1);
  const x = (i) => (series.length === 1 ? W - 6 : 4 + (i * (W - 10)) / (series.length - 1)).toFixed(1);
  const parts = [];
  if (budgetNearData) {
    parts.push(`<line x1="2" y1="${y(budget)}" x2="${W - 2}" y2="${y(budget)}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="4 3" opacity="0.8"/>`);
  }
  // contiguous segments of measured points; a lone point renders its dot
  let seg = [];
  const flush = () => {
    if (seg.length >= 2) {
      parts.push(`<polyline fill="none" stroke="${opts.color ?? "#64748b"}" stroke-width="1.4" points="${seg.map((i) => `${x(i)},${y(series[i].durationMs)}`).join(" ")}"/>`);
    }
    seg = [];
  };
  series.forEach((r, i) => {
    if (!r || typeof r.durationMs !== "number") {
      flush();
      return;
    }
    parts.push(`<circle cx="${x(i)}" cy="${y(r.durationMs)}" r="2.2" fill="${VERDICT_COLOR[r.verdict] || "#94a3b8"}"/>`);
    seg.push(i);
  });
  flush();
  // F63: a decorative mini-chart carries aria-hidden and must NOT also claim
  // role="img" — that told a screen reader "here is a meaningful image" and
  // then "ignore it", and different readers resolve that contradiction
  // differently (some announce a nameless graphic). The sparkline is a
  // glance-level aid; the big chart below it is the readable one.
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${parts.join("")}</svg>`;
}

// run label for the x axis: DATES, not opaque ids — the user reads the
// axis to see WHEN each point was measured. A stamp dir "20261201-110000"
// or a trend entry's generatedAt becomes "12-01 11:00". The string parts
// are sliced directly (no Date re-zoning): a local-chain stamp IS machine
// local time, and the CI chain's ISO string is UTC — re-zoning either
// would move points across day boundaries and lie about both. A runId
// (GitHub's numeric run id) is traceability data, not an axis label; it
// stays in trend.json for forensics.
//
// Because neither form is re-zoned, the TWO forms must never share one axis:
// an ISO/UTC point next to a stamp/local point would sit hours apart while
// claiming to be the same clock. `historyRuns` therefore picks ONE source per
// chain (see `labelSource` below) and labels the current run the same way, so
// every tick on the axis comes from the same clock.
function stampDateLabel(s) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(String(s ?? ""));
  return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : "";
}
function isoDateLabel(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(iso ?? ""));
  return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : "";
}
function runLabelShort(label, idx, total) {
  const s = String(label ?? "");
  const stamp = stampDateLabel(s);
  if (stamp) return stamp; // "20261201-110000" -> "12-01 11:00" (date first)
  if (s === "当前" || s.length <= 12) return s;
  return `${s.slice(0, 10)}…`;
}

// big chart: the expanded view of one row — axis ticks, per-point value
// labels, run labels on the x axis, budget dashed. The same verdict/gap
// discipline as the sparkline, at reading size (one chart to study, not
// twenty to scan).
function bigChartSvg(series, opts = {}) {
  // F66: >6 runs rotate the date labels -40° so they stop colliding, but the
  // bottom padding stayed at 30px — sized for unrotated text. A rotated
  // "12-01 11:00" needs ~39px of vertical projection while only 16px were
  // available below the baseline, so the labels were clipped by the viewBox
  // (the CSS `overflow: hidden` on the card then hid the evidence). Widen
  // the bottom gutter AND grow the box by the same amount, so the plot area
  // keeps its height instead of shrinking to pay for the labels.
  //
  // F68: 58 fit, but only just — measured in headless Chromium the projected
  // label is 43px, not the 38.9px the old test's 0.55 × font-size estimate
  // assumed, leaving ~1px of slack. Any font whose digits are a shade wider
  // clips again. 64 keeps ~6px of headroom at the same font size, and the
  // test now asserts against the measured width instead of that factor.
  //
  // F69: the rotated label overflows the LEFT edge too, not just the bottom.
  // `text-anchor="end"` pins the text's right edge to the tick's x, and the
  // −40° rotation then swings the rest up AND left, so the box reaches
  // x − (w·cos40° + h·sin40°). Measured in headless Chromium (getBBox ×
  // getCTM, not estimated): "12-01 10:00" at font-size 10 is 66.18 × 11.03,
  // so it reaches 56.54px left of its anchor. The first tick sits ON the
  // y-axis gutter, so at the old 56px that put its bounding box at x = −0.49
  // and the viewBox silently dropped the leading digit. Widening the left
  // gutter to 72 under the same condition as the bottom one moves that box
  // to x = +15.46 and keeps the y ticks (drawn at P.l − 6, right-aligned,
  // so they end at 66) inside as well. It costs 16px of plot width, which is
  // the honest price: this gutter has to clear a label whose width is set by
  // the font, and the plot is what gives way. A font whose advances grew 20%
  // would reach 70.4px and still fit, with 1.6px left.
  const rotated = series.length > 6;
  const W = opts.width ?? 640;
  const padBottom = rotated ? 64 : 30;
  const padLeft = rotated ? 72 : 56;
  const H = (opts.height ?? 190) + (padBottom - 30);
  const P = { l: padLeft, r: 14, t: 18, b: padBottom }; // room for y ticks + value labels + run labels
  const unit = opts.unit ?? "ms";
  const measured = series.filter((r) => r && typeof r.durationMs === "number");
  if (measured.length === 0) return "";
  const maxV = Math.max(...measured.map((r) => r.durationMs), 1);
  const budget = typeof opts.budget === "number" ? opts.budget : null;
  // Same rule as the sparkline, and here it is the difference between a chart
  // and a flat line: see the note there.
  const budgetNearData = budget !== null && budget <= maxV * 2;
  const yMax = budgetNearData ? Math.max(maxV, budget) * 1.12 : maxV * 1.18;
  const iw = W - P.l - P.r;
  const ih = H - P.t - P.b;
  const x = (i) => (series.length === 1 ? P.l + iw / 2 : P.l + (i * iw) / (series.length - 1));
  const y = (v) => P.t + ih - (v / yMax) * ih;
  const fmt = (v) => (unit === "MB" ? fmtMB(v) : unit === "chars" ? fmtChars(v) : fmtMs(v));
  const parts = [];
  // gridlines + y ticks (4 bands)
  for (let k = 0; k <= 4; k++) {
    const v = (yMax / 4) * k;
    const yy = y(v);
    parts.push(`<line x1="${P.l}" y1="${yy.toFixed(1)}" x2="${W - P.r}" y2="${yy.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`);
    parts.push(`<text x="${P.l - 6}" y="${(yy + 4).toFixed(1)}" text-anchor="end" class="tick">${fmt(v)}</text>`);
  }
  // x axis: DATE labels (rotated when >6 runs); the raw stamp/run id rides
  // a <title> so the axis reads as a timeline while traceability survives.
  // The FRESHEST run's tick is bolded — every point now carries a date, so
  // "which one is the newest" needs a visual cue, not a special word.
  const manyRuns = series.length > 6;  const lastIdx = series.length - 1;
  series.forEach((r, i) => {
    if (!r && series.length > 1) return; // gap slot: no dot, no label
    const lbl = esc(runLabelShort(opts.runLabels?.[i] ?? "", i, series.length));
    const tip = esc(opts.runTitles?.[i] || opts.runLabels?.[i] || "");
    const tx = x(i).toFixed(1);
    const ty = H - P.b + 14;
    const tipTag = tip ? `<title>${tip}</title>` : "";
    const w = i === lastIdx ? ' font-weight="700"' : "";
    if (manyRuns) {
      parts.push(`<text x="${tx}" y="${ty}" text-anchor="end"${w} transform="rotate(-40 ${tx} ${ty})" class="tick">${tipTag}${lbl}</text>`);
    } else {
      parts.push(`<text x="${tx}" y="${ty}" text-anchor="middle"${w} class="tick">${tipTag}${lbl}</text>`);
    }
  });
  // budget line
  if (budgetNearData) {
    const by = y(budget).toFixed(1);
    parts.push(`<line x1="${P.l}" y1="${by}" x2="${W - P.r}" y2="${by}" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="6 4" opacity="0.85"/>`);
    parts.push(`<text x="${W - P.r}" y="${(Number(by) - 4).toFixed(1)}" text-anchor="end" class="tick" fill="#b45309">预算 ${fmt(budget)}</text>`);
  } else if (budget !== null && opts.noteOffScaleBudget) {
    // Stated once per CARD, on the card-level chart only: the same rule pushes
    // the budget off-scale on all twenty folded per-row charts too, and
    // repeating the sentence there buried them. The table's budget column still
    // carries the figure, so nothing is lost by keeping the plot quiet. Not
    // saying it at all would let a reader take a missing line for a budget that
    // was met.
    parts.push(`<text x="${W - P.r}" y="${P.t + 10}" text-anchor="end" class="tick" fill="#b45309">预算 ${fmt(budget)}，超出本图范围</text>`);
  }
  // line segments (gaps preserved — an exemption is not a measurement)
  let seg = [];
  const flush = () => {
    if (seg.length >= 2) {
      parts.push(`<polyline fill="none" stroke="${opts.color ?? "#64748b"}" stroke-width="2" points="${seg.map((i) => `${x(i).toFixed(1)},${y(series[i].durationMs).toFixed(1)}`).join(" ")}"/>`);
    }
    seg = [];
  };
  series.forEach((r, i) => {
    if (!r || typeof r.durationMs !== "number") {
      flush();
      return;
    }
    seg.push(i);
  });
  flush();
  // dots + value labels: the latest measured point is always labeled;
  // earlier points label every one when <=5 measured, every 2nd when more
  const lastMeasuredIdx = series.reduce((acc, r, i) => (r && typeof r.durationMs === "number" ? i : acc), -1);
  const labelEvery = measured.length <= 5 ? 1 : 2;
  let mIdx = 0;
  series.forEach((r, i) => {
    if (!r || typeof r.durationMs !== "number") return;
    const cx = x(i).toFixed(1);
    const cy = y(r.durationMs).toFixed(1);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="3.4" fill="${VERDICT_COLOR[r.verdict] || "#94a3b8"}"/>`);
    const isLast = i === lastMeasuredIdx;
    const doLabel = isLast || mIdx % labelEvery === 0;
    if (doLabel) {
      parts.push(`<text x="${cx}" y="${(Number(cy) - 9).toFixed(1)}" text-anchor="middle" class="tick val">${fmt(r.durationMs)}</text>`);
    }
    mIdx++;
  });
  // F63: role="img" without a name is an unlabelled graphic — a screen
  // reader announces "image" and nothing else, so the chart is present but
  // unreadable. Every bigchart now carries a label naming what is plotted
  // and over how many runs; callers pass it, and the fallback still says
  // something better than nothing.
  const label = opts.label
    ? esc(String(opts.label))
    : `趋势图：${series.filter((p) => p && typeof p.durationMs === "number").length} 个测量点`;
  return `<svg class="bigchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">${parts.join("")}</svg>`;
}

// collect the history chain (newest last, current run LAST):
//   trend.json present?   -> its entries + the current dir
//   else                  -> sibling stamp dirs + the current dir
// machine split (the local-chain case when the same perf-local dir serves
// two machines — the user's mac and the user's win box): a run from
// another machine is NOT a comparable point on this machine's curves —
// durations across hardware are not deltas, and a mixed chain would fake
// them. These three outer-scope values carry the split's outcome to
// trendSectionHtml (the note under the section title) and the card header.
let currentMachineTag = null; // the CURRENT run's D3 machine tag, if any
let machineFiltered = 0; // runs dropped from the curve chain (other machines)
const trendDoc = readMetricDoc(jsonDir, "history")?.doc ?? null;
const historyRuns = (() => {
  let runs = []; // { label, rows, machine? } — rows: flat gate rows of that run
  // F38: a malformed trend entry must degrade to "no history", never take
  // the whole report down — the report's deliverable is the CURRENT run's
  // six cards; history is context. The old shape only checked the container
  // (`Array.isArray(trendDoc.history)`) while iterating each entry's
  // `gates`/`rows` unchecked, so `{"history":[{"gates":{}}]}` threw during
  // module evaluation and no report was written at all.
  const trendHistory = (() => {
    try {
      const h = trendDoc && !trendDoc.parseError && Array.isArray(trendDoc.history) ? trendDoc.history : [];
      const out = [];
      for (const e of h) {
        if (!e || typeof e !== "object") continue;
        const rows = [];
        for (const g of Array.isArray(e.gates) ? e.gates : []) {
          for (const r of Array.isArray(g && g.rows) ? g.rows : []) {
            if (r && r.component) rows.push(r);
          }
        }
        if (rows.length === 0) continue;
        // label: the DATE the run was measured (generatedAt), not the runId —
        // a GitHub run id is an opaque number on an axis; the id itself stays
        // as the hover title (and in trend.json) for forensics.
        //
        // F70: a legacy entry without a parseable generatedAt used to render
        // its bare runId HERE, in the same slot where every other tick shows
        // "MM-DD HH:MM" — "999888777" sitting between "11-29 01:00" and
        // "12-01 04:00" reads as a reading of the same kind and is not one.
        // The axis is a timeline; a point with no time is labelled as a point
        // with no time ("无时间戳"), and the title carries the run id so it
        // stays traceable.
        const dateLbl = isoDateLabel(e.generatedAt);
        const label = dateLbl || "无时间戳";
        // F70: the run id used to ride the title only when a date existed, so
        // the one entry that had nothing BUT an id lost its only identifier
        // along with its label. It belongs in the title on its own terms.
        const title = [e.runId != null ? `run ${e.runId}` : null, e.sha && `sha ${String(e.sha).slice(0, 10)}`, e.branch && `branch ${e.branch}`]
          .filter(Boolean).join(" · ") || label;
        out.push({ label, title, rows, dated: Boolean(dateLbl) });
      }
      return out;
    } catch {
      return [];
    }
  })();
  // Which clock this chain's ticks are on. A trend.json chain labels every
  // entry from its ISO `generatedAt` (UTC in CI); a sibling-stamp chain labels
  // every point from the directory name (machine-local time). Both forms are
  // sliced literally — see `stampDateLabel` — so the current run has to be
  // labelled from the SAME source as the chain it joins, or one tick sits
  // hours off its neighbours while claiming the same clock. This is the case
  // that used to slip through: a `perf-local/20261201-110000` directory that
  // also carries a `trend.json` (the two-strike chain re-chained into it) drew
  // its history in UTC and its own point in local time.
  let labelSource = "none"; // "iso" | "stamp" | "none" — the clock the axis is on
  if (trendHistory.length > 0) {
    runs.push(...trendHistory);
    // F70: a chain is only ON the ISO clock if it actually states one. Legacy
    // chains carry runIds and no parseable `generatedAt` at all, and their
    // ticks now read 无时间戳 — an axis with no clock cannot be mixed with
    // another one, so it must not force the current point to claim a reading
    // it does not have. Only a chain with at least one real ISO timestamp
    // pins the axis to UTC; a clockless chain stays "none" and the current
    // run keeps its own preference order.
    labelSource = trendHistory.some((r) => r.dated) ? "iso" : "none";
  } else {
    // local chain: sibling stamp dirs (the current dir excluded, appended below)
    const parent = dirname(jsonDir);
    let stamps = [];
    try {
      stamps = readdirSync(parent)
        .filter((d) => STAMP_DIR_RE.test(d) && join(parent, d) !== jsonDir)
        .sort();
    } catch {}
    for (const s of stamps) {
      const g = gateRowsFromDir(join(parent, s));
      if (g) {
        // label: the DATE the run was measured (a stamp IS machine-local
        // time — "20261201-110000" -> "12-01 11:00"); the raw stamp stays
        // as the hover title for traceability.
        runs.push({ label: stampDateLabel(s) || s, title: s, rows: g.rows, machine: g.machine });
        labelSource = "stamp";
      }
    }
  }
  // the current run is always the freshest point — EXCEPT when the trend
  // chain's last entry already IS this run (F36): perf-two-strike appends
  // this run's entry to trend.json inside the metrics dir before upload, so
  // a downloaded CI artifact dir carries a chain whose last entry is the
  // run being reported. Appending the dir again drew the same measurement
  // twice, and prevMeasured() returned the current run itself — delta 0,
  // the 环比 column dead exactly where the history is authoritative. Match
  // on the row signature: same component+sessionKind+durationMs set means
  // the entry already carries this run's numbers.
  const current = gateRowsFromDir(jsonDir);
  if (current) {
    const last = runs.length > 0 ? runs[runs.length - 1] : null;
    // [SD-PERF] 7th metric (prompt-size) and the CLI compat window: a chain
    // entry written before perf-two-strike collected ⑦ (or a current dir whose
    // ⑦ file is absent) makes the two row sets differ by the four ⑦ rows
    // alone. Exact signature equality then failed, the current run was
    // appended a second time, and EVERY curve — ① through ⑥ included — drew
    // the same measurement twice (prevMeasured returned the current run
    // itself: delta 0). Strip ⑦ rows from the signature so "same run" still
    // holds across the compat window; if the chain's last entry is the current
    // run but predates ⑦, graft this run's ⑦ rows onto it below so the ⑦ curve
    // keeps its current point instead of losing it to the relabel.
    const isPromptSizeRow = (r) => typeof r?.component === "string" && r.component.startsWith("prompt-size");
    const signature = (rows) => rows.filter((r) => !isPromptSizeRow(r))
      .map((r) => `${r.component}|${r.sessionKind ?? ""}|${r.durationMs}`).sort().join(";");
    const duplicate = last && signature(last.rows) === signature(current.rows);
    // the current run's own label: its DATE, not the word 当前 (the user
    // reads the axis to see WHEN — "当前" answers neither). Which field that
    // DATE comes from follows `labelSource`, so this tick is on the same clock
    // as the chain it joins: a trend.json chain is ISO/UTC end to end, so the
    // current point reads `generatedAt` too even when its directory happens to
    // be stamp-named (the perf-local dir that also carries a trend.json); a
    // sibling-stamp chain is machine-local end to end. 当前 survives only as
    // the last resort when nothing parses. The freshest tick is bolded so the
    // newest point still stands out on the axis.
    const stampName = stampDateLabel(basename(jsonDir)) ? basename(jsonDir) : "";
    // F70: the `||` chains here crossed clocks. On an ISO axis the current run
    // fell back to its directory stamp — a machine-local hour — whenever its
    // own `generatedAt` did not parse, which is the exact lie `labelSource`
    // exists to prevent: a tick reading 12:00 local sitting next to a
    // neighbour reading 02:00 UTC, ten hours apart while claiming one clock.
    // Which clock a tick is on is not negotiable, so on an ISO axis an
    // unparseable `generatedAt` degrades to 当前 — a point that claims no
    // clock — instead of borrowing a reading from the other clock. The raw
    // stamp still rides the title, so the tick stays traceable to the
    // directory it came from. `none` (no chain at all, so no axis to agree
    // with) keeps the old preference order.
    const isoLbl = isoDateLabel(current.generatedAt);
    const stampLbl = stampDateLabel(basename(jsonDir));
    const currentLabel = labelSource === "iso"
      ? (isoLbl || "当前")
      : labelSource === "stamp"
        ? (stampLbl || "当前")
        : (stampLbl || isoLbl || "当前");
    // The hover title names whichever raw value produced the label, so the
    // axis reading can always be traced back to the file or directory it came
    // from — and it follows the same choice as the label.
    const currentTitle = labelSource === "iso"
      ? (current.generatedAt || stampName || null)
      : (stampName || current.generatedAt || null);
    if (duplicate) {
      last.label = currentLabel; // relabel, never draw twice
      if (!last.title) last.title = currentTitle;
      // Compat window (see the signature note above): the chain's last entry
      // IS this run but was written before ⑦ was collected (or the dir's ⑦
      // file was not part of the upload), so it may carry no prompt-size rows
      // or stale ones. Take this run's ⑦ rows, and only those — the ①–⑥ set
      // already matched exactly — so the ⑦ curve shows the current point
      // without touching anything else the entry records. When the dir has no
      // ⑦ rows at all, keep whatever the chain entry already holds.
      const psRows = current.rows.filter(isPromptSizeRow);
      if (psRows.length > 0) last.rows = [...last.rows.filter((r) => !isPromptSizeRow(r)), ...psRows];
    } else {
      runs.push({
        label: currentLabel,
        title: currentTitle,
        rows: current.rows,
        machine: current.machine,
      });
    }
  }
  // machine split (see the declaration block above): keep this machine's
  // runs (and machine-less legacy runs — pre-machine-tag dirs stay
  // comparable rather than vanishing); count what was filtered so the
  // report can SAY it (never silently).
  currentMachineTag = current?.machine || null;
  if (currentMachineTag && machineFilterMode !== "off" && !trendDoc) {
    const kept = [];
    for (const r of runs) {
      if (r.machine && r.machine !== currentMachineTag) {
        machineFiltered++;
        continue;
      }
      kept.push(r);
    }
    if (machineFiltered > 0) runs = kept;
  }
  return runs;
})();
// A single measured run is still worth DRAWING - it is the one point that says
// how far this measurement sits from its budget, which is the first question a
// reader has. This was `>= 2`, chosen when the section was read as "trend"
// only, and it contradicted sparklineSvg below: that function carries an
// explicit `series.length === 1` x-coordinate branch and a comment saying "a
// lone point renders its dot", so the drawing code supported one point all
// along and the gate above it made that path unreachable.
//
// What a single point must NOT do is pretend to be a trend: with one run there
// is no prior measurement, so `prevMeasured()` returns null and the 环比 column
// stays empty (it is already written that way). The section title says
// 本次测量 (this measurement) instead of 趋势 (trend) so the axis is not read
// as a series that happens to be short. Two or more runs keep the old wording
// and the old behaviour.
const hasRealHistory = historyRuns.length >= 1;
// F19/F24: the cards and the headline are built from SIX metric GROUPS, each
// tracked as judged / not-run (with reason). The old shape counted only
// hang/regression into the banner, so a missing sessions.json (skip-smoke,
// a dead smoke) or a corrupt gate output read as ALL-OK — the exact
// false-green the file's own header promises never to produce.
const groups = []; // { id, title, unit, rows, hint, judged, reason?, worst }
// `overallMisordered` counts alongside hang because perf-gate exits 1 on both.
// A banner that counted only hang would read 全部通过 over a run the gate
// rejected — the report contradicting the exit code is the F1/F19 false-green
// this whole banner exists to prevent.
let overallHang = 0;
let overallRegression = 0;
let overallMisordered = 0;

function worstRowVerdict(rows) {
  // hang/misordered > regression > not-judged/blocked > skipped > ok — the card
  // badge carries the worst thing its own rows say (F24: an exit-3 size doc
  // with a not-judged piece must not wear a green 通过 badge; F27: a skipped
  // row keeps the verdict layer's own 跳过（合理） label instead of collapsing
  // into 未测量 — relayed, not laundered).
  //
  // misordered sits with hang because the gate exits 1 on both. It must NOT
  // fall through to the 未判定 bucket: that bucket means "no verdict was
  // reached", and this row did reach one — a red one. Burying it there would
  // let a card whose pair is unusable wear a badge that reads as "not judged".
  const has = (v) => rows.some((r) => r.verdict === v);
  if (rows.length === 0) return "not-judged";
  if (has("hang")) return "hang";
  if (has("misordered")) return "misordered";
  if (has("regression")) return "regression";
  if (has("not-judged") || has("blocked")) return "not-judged";
  if (has("skipped")) return "skipped";
  // [SD-PERF] G10: an observation row (measured, no line yet) must not make
  // the card read green on its own, but it also must not be laundered into
  // 未判定 — a card with a real ok row plus an observation row keeps its ok.
  if (has("ok")) return "ok";
  if (has("observed")) return "observed";
  return "ok";
}

function docWithRows(doc, id, title, unit, makeHint, metricId = null) {
  if (!doc) {
    // Name the file that was NOT found — a reader can go look for it in the
    // artifact instead of guessing which of the eight files is missing.
    const why = metricId
      ? `未运行（${metricFile(metricId)} 不存在）`
      : "未运行（文件不存在）";
    groups.push({ id, title, unit, rows: [], judged: false, reason: why });
    return;
  }
  if (doc.parseError) {
    const file = metricId ? `${metricFile(metricId)} ` : "";
    groups.push({ id, title, unit, rows: [], judged: false, reason: `${file}解析失败：${doc.parseError}` });
    return;
  }
  const rows = doc.rows || [];
  overallHang += rows.filter((r) => r.verdict === "hang").length;
  overallRegression += rows.filter((r) => r.verdict === "regression").length;
  overallMisordered += rows.filter((r) => r.verdict === "misordered").length;
  groups.push({ id, title, unit, rows, judged: true, hint: makeHint() });
}

docWithRows(sizeDoc, "size", "① 安装包大小", "MB", () => `installer ${sizeDoc.installer?.mb ?? "—"}MB · platform ${sizeDoc.platform ?? "—"}`, "1-installer-size");
// ②'s automation line is not the same shape on both platforms, and the hint
// must not claim it is: macOS times a `ditto` copy into a temp dir, Windows
// drives the install wizard and reads the installer's own two page ticks for
// EVERY package (Q3: hyperbot and jiuwenswarm alike); upstream's /S
// stopwatch is kept as an explicit opt-in (install-nsis).
// `span` names the quantity that was read and `component` the branch that
// ran; a pre-stamp row carries only the component. An unrecognised component
// falls back to a neutral label rather than naming a tool that did not run.
const installTimerLabel = (doc) => {
  const row = doc?.rows?.[0];
  const span = row?.span;
  if (span === "wizard") return "向导计时（点下一步→完成页）";
  if (span === "onInit") return ".onInit 计时（向导开始→解压，旧包回退）";
  if (span === "silent") return "NSIS /S 计时（静默安装）";
  if (row?.component === "install-nsis") return "NSIS /S 计时（静默安装）";
  if (row?.component === "install-dit") return "ditto 计时";
  if (row?.component === "install-wizard") return "向导计时（点下一步→完成页）";
  return "安装计时";
};
docWithRows(installDoc, "install", "② 安装时长", "ms", () => `${installTimerLabel(installDoc)} · ${basename(installDoc.installer || "")}`, "2-install-duration");

// ③④ first / warm sessions, ⑤ the api-domain rows split OUT of them (F24:
// all six groups always render — a single-session doc used to drop ④
// entirely while the banner still claimed all six passed). ⑤'s rows are the
// api-domain components judged inside whichever session saw a chat; the
// no-chat smoke exemption reports them skipped, which is the verdict
// layer's own design decision — relayed, not laundered.
const SESSION_GROUPS = [
  { kind: "first", title: "③ 首次初始化", metricId: "3-cold-start" },
  { kind: "warm", title: "④ 热启动", metricId: "4-warm-start" },
];
const sessionsPresent = sessionsDoc && !sessionsDoc.parseError;
const judgedSessions = sessionsPresent ? (sessionsDoc.sessions || []) : [];
// ⑤ rows: api-domain rows split OUT of the session cards, collected per
// session (F29: pooling them across sessions rendered every component
// twice in the normal two-round smoke). The ⑤ table shows ONE row per
// component — from the session that actually judged a chat, falling back
// to the first session's exemption shape when no chat was sent.
const apiRowsBySession = new Map(); // session kind -> api rows
// [SD-PERF-③] ③ keeps ONE launch: the no-user-data cold start.
//
// The smoke runs two `first` sessions — round 0 provisions and walks the
// wizard, round 1 seeds wizard-state.json and lands on the workspace — and
// readSessionsView merges both into ONE `first` session, so the ③ card used to
// render BOTH rounds' rows as if they were one launch: 22 rows, half of them
// from a launch the owner never timed. The owner's decision is 「冷启动保留
// 一种就可以了，考虑到 ci 机器都是新的，就看无数据冷启动就可以了」.
//
// So ③ shows the round that actually walked the wizard (the one carrying a
// measured wizard-ui-ready). When NO round did, ③ is not judged and says so —
// it must not borrow ④'s row or the with-data ui-ready, because that is the
// 15.04s launch the owner removed from this metric on purpose.
//
// `sessionIndex` is stamped per row by perf-gate; rows from an older artifact
// carry none, and those fall back to "every first row" so a pre-stamp pack
// still renders rather than going blank.
//
// Picking a round narrows what is MEASURED under ③; it must not narrow what
// can FAIL. A hang, a regression or a misordered pair in the other `first`
// round is still a broken launch, and the gate's exit code is red for it, so
// the banner stays red for it too. Dropping those rows rendered
// "六指标全部通过" over a gate that had exited 1 — the same false green the
// window rule above exists to prevent.
//
// They are COUNTED, not displayed: the other round's rows are kept out of the
// card's rows and out of the trend, because their durations belong to a launch
// the owner never timed (the with-data cold start they removed from ③). The
// card says how many failures came from the other round, so a red banner is
// never a mystery.
const LAUNCH_FAILURES = new Set(["hang", "regression", "misordered"]);
const launchRowsFor = (kind) => {
  const all = judgedSessions
    .filter((x) => x.kind === kind)
    .flatMap((s) => s.rows || []);
  const shell = all.filter((r) => !CHAT_ONLY_COMPONENTS.includes(r.component));
  if (kind !== "first") return { rows: shell, picked: true, otherRoundFailures: [] };
  const indexed = shell.some((r) => typeof r.sessionIndex === "number");
  if (!indexed) return { rows: shell, picked: true, otherRoundFailures: [] };
  // The wizard round is the one that CARRIES a wizard-ui-ready row, measured
  // or not. Testing for a numeric durationMs would miss a wizard round whose
  // own wizard-ui-ready hung (durationMs null) and report "no wizard was
  // walked" instead of the hang.
  const wizardRound = shell.find((r) => r.component === "wizard-ui-ready")?.sessionIndex;
  const otherRoundFailures = shell.filter(
    (r) => r.sessionIndex !== wizardRound && LAUNCH_FAILURES.has(r.verdict),
  );
  if (wizardRound === undefined) return { rows: [], picked: false, otherRoundFailures };
  return {
    rows: shell.filter((r) => r.sessionIndex === wizardRound),
    picked: true,
    otherRoundFailures,
  };
};
for (const spec of SESSION_GROUPS) {
  const sessionsOfKind = judgedSessions.filter((x) => x.kind === spec.kind);
  const s = sessionsOfKind[0];
  if (s) {
    // CHAT_ONLY_COMPONENTS, not API_DOMAIN_COMPONENTS: the e2e window is the
    // ninth api row and it belongs to ⑤. Filtering on the eight made it vanish
    // from the chat card entirely, which left ⑤ unable to state how long the
    // chat took.
    // A D3 doc can carry several chat windows of the same kind (perf-api-gate
    // writes one per chat, and the later-chat pair is judged on the last one).
    // Collecting only the first session dropped ⑤b on a multi-window doc, so
    // every session of the kind contributes its api rows; the ⑤/⑤b merge below
    // already collapses a component to one row with a measured verdict winning
    // over a skipped/notApplicable twin.
    const sessionApiRows = sessionsOfKind.flatMap((x) =>
      (x.rows || []).filter((r) => CHAT_ONLY_COMPONENTS.includes(r.component)));
    apiRowsBySession.set(spec.kind, sessionApiRows);
    // F28: count each row ONCE — the session summary's hang/regression
    // covers the api rows too, and the ⑤ block below counts those again;
    // a single hanging api row used to render "hang 2". Derive this card's
    // counters from the rows it actually renders (the shell rows), and let
    // the ⑤ block own the api rows' counters.
    const { rows: shellRows, picked, otherRoundFailures } = launchRowsFor(spec.kind);
    const hang = shellRows.filter((r) => r.verdict === "hang").length;
    const reg = shellRows.filter((r) => r.verdict === "regression").length;
    const mis = shellRows.filter((r) => r.verdict === "misordered").length;
    const ok = shellRows.filter((r) => r.verdict === "ok").length;
    // Failures from the other `first` round count towards the banner even
    // though their rows are not shown under ③ (see launchRowsFor).
    const otherHang = otherRoundFailures.filter((r) => r.verdict === "hang").length;
    const otherReg = otherRoundFailures.filter((r) => r.verdict === "regression").length;
    const otherMis = otherRoundFailures.filter((r) => r.verdict === "misordered").length;
    overallHang += hang + otherHang;
    overallRegression += reg + otherReg;
    overallMisordered += mis + otherMis;
    const otherNote = otherRoundFailures.length
      ? `另一轮启动有 ${otherRoundFailures.length} 项失败（${otherHang} hang / ${otherReg} regression${otherMis ? ` / ${otherMis} 口径错误` : ""}），不计入 ③ 的时长，但计入总判定`
      : "";
    if (!picked) {
      // A ③ run whose cold start never walked the wizard measured the WRONG
      // launch for this metric. Reporting the with-data launch's rows under a
      // card that says 无数据冷启动 would be the same "two different things on
      // one axis" error this whole change exists to remove.
      groups.push({
        id: `session-${spec.kind}`, title: spec.title, unit: "ms", rows: [], judged: false,
        reason: "本次启动没有走首次向导（未测到 wizard-ui-ready）——③ 只看无用户数据冷启动，这一轮量的不是它"
          + (otherNote ? `。${otherNote}` : ""),
      });
      continue;
    }
    groups.push({
      id: `session-${spec.kind}`, title: spec.title, unit: "ms",
      rows: shellRows, judged: true,
      hint: [s.note || `${ok} ok / ${reg} regression / ${hang} hang${mis ? ` / ${mis} 口径错误` : ""}`, otherNote].filter(Boolean).join("；"),
      // The ③ card leads with the wizard span and folds the rows, so `hint`
      // alone is not rendered there (see cardHtml); the other round's
      // failures need their own line or the red banner is a mystery.
      otherNote,
      // The badge must agree with the banner: the other round's failures are
      // not in `rows` (not displayed), so `worst` is computed over both.
      failureRowsForWorst: otherRoundFailures,
    });
  } else if (sessionsPresent) {
    // The session view loaded, but this kind is not in it — measured less
    // than the chain expects; judged: false keeps the banner honest (F1).
    //
    // Naming a file here would MISLEAD in the legacy case: all three metrics
    // read the SAME `sessions.json`, so that file DOES exist — it simply
    // holds no session of this kind. Say what happened instead.
    groups.push({
      id: `session-${spec.kind}`, title: spec.title, unit: "ms", rows: [],
      judged: false,
      reason: judgedSessions.length === 0
        ? "无 session 被判定（F1：宁可红，不可假绿）"
        : spec.kind === "warm"
          ? "未运行（单轮冒烟只测了首次初始化）"
          : "未运行（单轮冒烟只测了热启动）",
    });
  } else {
    // A corrupt ③④⑤ file fails the WHOLE session view (readSessionsView
    // hands back the first corrupt one with its real file name), so the
    // name shown is the file that is actually broken.
    const why = sessionsDoc?.parseError
      ? `${sessionsDoc.file ?? sessionMetricFile(spec.metricId)} 解析失败：${sessionsDoc.parseError}`
      : `未运行（${sessionMetricFile(spec.metricId)} 不存在）`;
    groups.push({ id: `session-${spec.kind}`, title: spec.title, unit: "ms", rows: [], judged: false, reason: why });
  }
}
// ⑤ 首对话: ONE row per component (F29: pooling api rows across both smoke
// rounds rendered every component twice in the normal two-round smoke),
// MERGED across rounds so no measured verdict is ever discarded (F30: the
// F29 one-session selection dropped the other round's api rows entirely —
// a warm-round hang could vanish from the whole report while the banner
// read 六指标全部通过). Per component: the worse verdict wins; a tie keeps
// the first session's row (it is the ⑤ metric's own definition — 首对话),
// with the other round's verdict noted. judged ONLY when some api row
// carries a real verdict — an all-skipped ⑤ (the no-chat smoke exemption)
// or an empty one is NOT a measurement (F27); the exemption is relayed
// verbatim as the reason, never laundered into green.
//
// `laterRows` is declared here, outside the block, because the ⑤b card below
// reads it after the block closes.
let laterRows = [];
{
  const firstApi = apiRowsBySession.get("first") || [];
  const warmApi = apiRowsBySession.get("warm") || [];
  // Severity notes (maintainer round): skipped means "this ROUND sent no
  // chat" (the no-chat exemption) — it is not a measured result and must
  // never out-rank the other round's real verdict; not-judged likewise
  // yields to any real measurement. Only measured verdicts compete for
  // the worse one, so one real round keeps ⑤ judged while the other's
  // exemption rides in the note.
  // misordered ties with hang for the same reason as TREND_SEVERITY: the gate
  // exits 1 on both, so a merge must never rank one above the other.
  const VERDICT_SEVERITY = { hang: 5, misordered: 5, regression: 4, blocked: 3, ok: 2, observed: 1, "not-judged": 1, skipped: 0 };
  // merge by component: keep ONE row per component, preferring the worse
  // verdict; a tie prefers the first session (⑤'s own definition); the
  // other round's verdict is appended to the note so it is never lost.
  const merged = new Map();
  for (const [rows, roundLabel] of [[firstApi, "first"], [warmApi, "warm"]]) {
    for (const r of rows) {
      const prev = merged.get(r.component);
      if (!prev) {
        merged.set(r.component, { ...r });
        continue;
      }
      const prevSev = VERDICT_SEVERITY[prev.verdict] ?? 0;
      const curSev = VERDICT_SEVERITY[r.verdict] ?? 0;
      // T6: only a round that actually JUDGED the chat has a verdict worth
      // noting. A `skipped` round is the no-chat exemption — it says nothing
      // about this component, and writing "warm 轮判定（first 轮 skipped）"
      // reads like a second judgement that disagreed, when in fact that round
      // never sent a chat at all (this run: session 0 and session 2 are all
      // skipped; only session 1 sent one).
      const otherJudged = (v) => v !== "skipped" && v !== "not-judged";
      if (curSev > prevSev) {
        merged.set(r.component, otherJudged(prev.verdict)
          ? { ...r, note: `${r.note ? r.note + " · " : ""}warm 轮判定（first 轮 ${prev.verdict}）` }
          : { ...r });
      } else {
        const other = prev.note || "";
        merged.set(r.component, otherJudged(r.verdict)
          ? { ...prev, note: `${other ? other + " · " : ""}first 轮判定（warm 轮 ${r.verdict}）` }
          : { ...prev });
      }
    }
  }
  // [SD-PERF-⑤b] The later-chat pair is merged the same way (both rounds'
  // verdicts compete) but rendered on its OWN card: ⑤ is the first chat and
  // must keep saying so, while the later chat answers a different question
  // (no one-off skills import, no cold caches). Keep both halves here.
  const allMerged = [...merged.values()];
  const apiRows = allMerged.filter((r) => !LATER_CHAT.includes(r.component));
  laterRows = allMerged.filter((r) => LATER_CHAT.includes(r.component));
  const hasJudgedApi = apiRows.some((r) => r.verdict !== "skipped");
  // The reconciliation, taken from the session that judged the chat. It is
  // the reason the 8 segments are shown WITHOUT claiming they add up: they
  // are nested (agent-build wraps the two skills segments, first-byte
  // contains model-dispatch, recording-done sits in the tail), so the
  // window is reconciled through a disjoint partition instead. When the
  // ledger is absent (an older sessions.json) or incomplete, no claim is
  // made — an incomplete sum is never published as a total.
  const acctSource = [judgedSessions.find((x) => x.kind === "first"), judgedSessions.find((x) => x.kind === "warm")]
    .find((s) => s && s.firstChat && s.firstChat.complete);
  const acct = acctSource ? acctSource.firstChat : null;
  // [SD-PERF-⑤] WHICH chat and WHICH model, stated on the card itself. The
  // owner's own words are 「首对话」/「后续对话」 and mock/真实模型, and they
  // are not interchangeable: on a cold data dir the adapter imports the skills
  // (2351-4960ms measured on this machine), on a warm one the import is
  // idempotent (9-10ms), so the same software reports ~10s and ~2.5s for the
  // same question. A card that prints the number without saying which one
  // cannot be compared to a hand timing — which is the whole point of ⑤.
  const chatOrdinal = acct?.chatOrdinal ?? null;
  const whichChat = acct === null
    ? ""
    : chatOrdinal === null
      ? "第几次对话未知（日志片段无法定位窗口起点）"
      : chatOrdinal === 1
        ? "首对话（该数据目录第 1 次，冷数据目录：含首次装载技能）"
        : `后续对话（该数据目录第 ${chatOrdinal} 次，热数据目录：技能装载幂等）`;
  const modelNames = acct?.modelNames ?? [];
  const whichModel = acct === null
    ? ""
    : modelNames.length === 0
      ? "模型名未知（窗口内没有模型记录）"
      : modelNames.map((n) => (/mock/i.test(n) ? `${n}（打桩 mock，非真实模型）` : `${n}（真实模型）`)).join("、");
  const provenance = acct === null ? "" : `${whichChat} · 模型 ${whichModel} · `;
  if (hasJudgedApi) {
    const hang = apiRows.filter((r) => r.verdict === "hang").length;
    const reg = apiRows.filter((r) => r.verdict === "regression").length;
    const mis = apiRows.filter((r) => r.verdict === "misordered").length;
    overallHang += hang; overallRegression += reg; overallMisordered += mis;
    groups.push({
      id: "first-chat", title: "⑤ 首对话", unit: "ms",
      rows: apiRows, judged: true,
      // [SD-PERF-小指标] the card lists the window row and its outermost
      // in-window segments only; there is no partition to reconcile and no
      // model-removed row, so the hint names just the window and the rule.
      hint: `${provenance}大数字（整窗）${typeof acct?.windowMs === "number" ? ` ${fmtMs(acct.windowMs)}` : ""} = run-enqueue-enter → first-chat-run-end-mark · 小指标为窗口内的最外层分段，互相重叠，不可相加 · 两轮判定按组件合并（差者胜出，另轮判定注于备注）`,
      ...(acct ? { accounting: acct } : {}),
    });
  } else if (apiRows.length > 0) {
    groups.push({
      id: "first-chat", title: "⑤ 首对话", unit: "ms",
      rows: apiRows, judged: false,
      reason: "未发送对话（无对话豁免）——api 域 10 组件按豁免跳过（真实首对话由 CI/发布跑覆盖）",
    });
  } else if (sessionsPresent) {
    groups.push({ id: "first-chat", title: "⑤ 首对话", unit: "ms", rows: [], judged: false, reason: "无 first 会话承载 api 域判定" });
  } else {
    const why = sessionsDoc?.parseError
      ? `${sessionsDoc.file ?? sessionMetricFile("5-first-chat")} 解析失败：${sessionsDoc.parseError}`
      : `未运行（${sessionMetricFile("5-first-chat")} 不存在）`;
    groups.push({ id: "first-chat", title: "⑤ 首对话", unit: "ms", rows: [], judged: false, reason: why });
  }
}

// [SD-PERF-⑤b] ⑤b 后续对话: the session's 2nd answered message onward, on its
// own card next to ⑤. Same two rows as ⑤ (whole window, window minus model),
// same merge across rounds, but a different question: a later chat no longer
// pays the first chat's one-off costs (skills import 2351-4960ms cold vs
// 9-10ms warm), and the owner asked to see that difference as its own number
// rather than infer it from ⑤.
//
// [SD-PERF-⑤b] Q2 (2026-12-16): the big number is the WHOLE WINDOW
// (later-chat-e2e) — same rule as ⑤ — described with the worst chat's window.
// later-chat-app (model removed) is a small metric listed separately. When
// several later chats were sent, the parser files the WORST one (largest app
// time) and lists every window on the row (`chats`); the card shows that list
// so a reader can see the spread, not just the worst.
//
// Not applicable (one message sent, or SD_SMOKE_NO_LATER_CHAT=1) is rendered
// as NOT JUDGED with the reason verbatim — never green, never a zero.
{
  const laterApp = laterRows.find((r) => r.component === "later-chat-app");
  const laterE2e = laterRows.find((r) => r.component === "later-chat-e2e");
  const laterJudged = laterRows.some((r) => r.verdict !== "skipped");
  const laterNotApplicable = laterRows.length > 0 && laterRows.every((r) => r.notApplicable);
  if (laterJudged) {
    const hang = laterRows.filter((r) => r.verdict === "hang").length;
    const reg = laterRows.filter((r) => r.verdict === "regression").length;
    const mis = laterRows.filter((r) => r.verdict === "misordered").length;
    overallHang += hang; overallRegression += reg; overallMisordered += mis;
    const modelNames = laterApp?.modelNames ?? [];
    const whichModel = modelNames.length === 0
      ? "模型名未知（窗口内没有模型记录）"
      : modelNames.map((n) => (/mock/i.test(n) ? `${n}（打桩 mock，非真实模型）` : `${n}（真实模型）`)).join("、");
    const chats = Array.isArray(laterApp?.chats) ? laterApp.chats : [];
    const spread = chats.length > 1
      ? ` · 共 ${chats.length} 条后续对话，取整窗最大的一条（各条整窗：${chats.map((c) => (typeof c.windowMs === "number" ? fmtMs(c.windowMs) : "未量到")).join(" / ")}）`
      : "";
    const e2eWin = laterE2e?.durationMs ?? laterApp?.windowMs;
    // [SD-PERF-小指标] later-chat-app is a computed row (window − model), not a
    // stamped span, so it is not listed; the card carries the window row only.
    // The parser files `modelNames` on the app row alone, so the kind (mock vs
    // real) is copied onto the window row here — a headline that cannot say
    // which model answered is the gap the model-kind rule exists to close.
    if (laterE2e && laterApp?.modelNames && !laterE2e.modelNames) laterE2e.modelNames = laterApp.modelNames;
    if (laterE2e && Array.isArray(laterApp?.chats) && !laterE2e.chats) laterE2e.chats = laterApp.chats;
    const hint = laterE2e && typeof laterE2e.durationMs === "number"
      ? `后续对话（同一会话第 2 条起）· 模型 ${whichModel} · 大数字（整窗） ${fmtMs(e2eWin)} = run-enqueue-enter → first-chat-run-end-mark${spread}`
      : "后续对话（同一会话第 2 条起）· 大数字 整窗 later-chat-e2e";
    // The app row is not SHOWN, but it is still JUDGED, and the banner still
    // counts it (the hang/reg sums above run over all of laterRows). Leaving it
    // out of the group's rows left the badge computing over the window row
    // alone, so a hanging app row made the banner red over a green ⑤b card
    // (PR #2603 review, F17). It rides `failureRowsForWorst` — the channel the
    // launch cards already use for failures they count but do not display —
    // and `unlistedRows` hands it to the card so it can be named.
    const hidden = laterApp ? [laterApp] : [];
    groups.push({
      id: "later-chat", title: "⑤b 后续对话", unit: "ms", rows: laterRows.filter((r) => r !== laterApp), judged: true, hint,
      failureRowsForWorst: hidden, unlistedRows: hidden,
    });
  } else if (laterNotApplicable) {
    groups.push({
      id: "later-chat", title: "⑤b 后续对话", unit: "ms",
      rows: laterRows, judged: false, notApplicable: true,
      reason: `不适用——${laterApp?.note ?? laterE2e?.note ?? "本次未发送第 2 条消息"}`,
    });
  } else if (laterRows.length > 0) {
    groups.push({
      id: "later-chat", title: "⑤b 后续对话", unit: "ms",
      rows: laterRows, judged: false,
      reason: `未判定——${laterRows.map((r) => r.note ?? r.verdict).filter(Boolean).join("；") || "无判定"}`,
    });
  } else if (sessionsPresent) {
    // No later-chat rows in the product at all: the smoke pre-dates ⑤b (or
    // ran with SD_SMOKE_NO_LATER_CHAT=1). Not a seventh metric left unmeasured
    // — ⑤b simply has nothing to answer in this product.
    groups.push({ id: "later-chat", title: "⑤b 后续对话", unit: "ms", rows: [], judged: false, notApplicable: true, reason: "本次产物不含后续对话行（冒烟未发第 2 条消息，或产物早于 ⑤b）" });
  }
}

docWithRows(uninstallDoc, "uninstall", "⑥ 卸载残留", "ms", () => "进程 / 端口 / 数据目录足迹扫描", "6-uninstall-residue");
docWithRows(promptSizeDoc, "prompt-size", "⑦ 提示词数量", "chars", () => "首对话首轮任务请求发出前字符数（system + history + tools）· 仅 hyperbot 后端 · 一期仅观测无数值线", "7-prompt-size");

// cards = groups with per-card worst verdict for the badge
const cards = groups.map((g) => ({
  ...g,
  // `failureRowsForWorst` are failures this card counts but does not display
  // (the other `first` round, see launchRowsFor); the badge must wear them
  // or a red banner sits over a green card.
  worst: worstRowVerdict([...(g.rows || []), ...(g.failureRowsForWorst || [])]),
}));

// --- HTML build --------------------------------------------------------------------
const generatedAt = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
const machine = sizeDoc?.machine || installDoc?.machine || sessionsDoc?.machine || uninstallDoc?.machine || promptSizeDoc?.machine || "unknown";

// [SD-PERF] G7: which backend this run measured, and which Hyperbot fixture
// answered it. Both are facts the report must state so a reader can tell a
// Hyperbot run from a JiuwenSwarm run, and a bundled-runtime measurement from
// one backed by the mock stub (the two answer with different model latency and
// must not be read as the same number).
//
// Sources, most authoritative first:
//   - agentBackend: size doc (perf-1 carries manifest.agentBackend), then the
//     smoke's scan-targets hand-off (perf-smoke-win/linux/mac writes it), then
//     the api gate's perf-5 doc (Linux /health agentExecutor, G9);
//   - inference when none is present: any hyperbot-* row ⇒ hyperbot, any
//     jiuwenswarm-only row (jw-ready / skills-list) ⇒ jiuwenswarm, else null.
// fixture: the smoke's hand-off value (bundled-runtime / stub / external /
// none); absent for a dir produced without a smoke hand-off.
const backendInfo = (() => {
  const raw = sizeDoc?.agentBackend ?? smokePaths?.agentBackend ?? sessionsDoc?.agentBackend ?? null;
  let backend = typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : null;
  if (!backend) {
    const comps = cards.flatMap((g) => g.rows ?? []).map((r) => r.component);
    if (comps.some((c) => typeof c === "string" && c.startsWith("hyperbot"))) backend = "hyperbot";
    else if (comps.some((c) => c === "jw-ready" || c === "skills-list" || c === "skills-import")) backend = "jiuwenswarm";
  }
  const fxRaw = smokePaths?.fixture;
  const fixture = typeof fxRaw === "string" && fxRaw.trim() ? fxRaw.trim() : null;
  return { backend, fixture };
})();
// A reader-facing label; null renders as 未知 so a legacy artifact is never
// silently stamped with a backend it did not record.
const backendLabel = backendInfo.backend ?? "未知";
const backendSource = sizeDoc?.agentBackend ? "version.json agentBackend"
  : smokePaths?.agentBackend ? "smoke 交接"
    : sessionsDoc?.agentBackend ? "api gate（/health）"
      : backendInfo.backend ? "按组件行推断" : "未记录";
const backendBadgeHtml = () =>
  `<span class="be-tag" title="本次测量的后端（${esc(backendSource)}）">后端 <b>${esc(backendLabel)}</b>${backendInfo.fixture ? ` · fixture <b>${esc(backendInfo.fixture)}</b>` : ""}</span>`;
// Per-card compact badge (the card header sits next to a verdict badge; the
// fixture detail stays in the page header / overall bar, not repeated 6 times).
const cardBackendTag = `<span class="be-tag">后端 ${esc(backendLabel)}</span>`;

// F19: the headline derives from the SIX GROUPS, not just the counters — a
// run that measured everything and found nothing says 全部通过; anything
// unmeasured (missing file, corrupt json, absent session kind) says
// 未测完 and NAMES the groups, so the report's own deliverable can never
// claim a pass it did not measure. F31: the honesty gate is per group AND
// per row — a judged group carrying a not-judged/blocked row (an exit-3
// size doc whose manifest lacks a piece) is partially unmeasured, and the
// banner must not pass over the gap its own card badge names 未测量.
// [SD-PERF-⑤b] A `notApplicable` group is exempt from the SIX-metric count:
// ⑤b is a sub-metric of ⑤ (same smoke, same session, 2nd message onward), so
// "the smoke sent one message" is not a seventh metric left unmeasured — it
// is ⑤b having nothing to answer. Its card still says 不适用 (never green);
// a judged ⑤b still counts its hang/regression into the totals above.
const unmeasured = groups.filter((g) => !g.notApplicable && (!g.judged || g.rows.some((r) => r.verdict === "not-judged" || r.verdict === "blocked")));
const overallHangAny = overallHang > 0;
const overallRegAny = overallRegression > 0;
// Red alongside hang, and ahead of the 未测完 branch: the gate exits 1 on a
// misordered pair, so a banner that reached 未测完 or 全部通过 over it would
// contradict the exit code the reader is about to trust.
const overallMisorderedAny = overallMisordered > 0;
const overallColor = overallHangAny || overallMisorderedAny ? "#ef4444" : overallRegAny ? "#f59e0b" : unmeasured.length > 0 ? "#94a3b8" : "#22c55e";
const overallLabel = overallHangAny
  ? "存在超标（需修复）"
  : overallMisorderedAny
    ? "存在口径错误（需修复）"
    : overallRegAny
      ? (unmeasured.length > 0 ? "存在回归预警 + 未测完" : "存在回归预警（两连击规则监控中）")
      : unmeasured.length > 0
        ? `未测完（${unmeasured.map((g) => g.title.split("（")[0]).join("、")}）`
        : "七指标全部通过";
const overallMeta = `hang ${overallHang} · 口径错误 ${overallMisordered} · regression ${overallRegression} · 未测量 ${unmeasured.length}/7`;
// [SD-PERF-⑤] One sentence in the banner: WHICH model answered ⑤ this run.
// The owner's rule: 「需要写清楚是真实模型还是 mock，不然谁知道」. The card says
// it next to its number; the banner says it too, because the banner is what a
// reader sees first and a mock-backed ⑤ must never be read as a real-model one
// from the summary alone. Empty when no chat was measured (nothing to claim).
const firstChatModelNote = (() => {
  const chatCard = groups.find((g) => g.id === "first-chat");
  const names = chatCard?.accounting?.modelNames ?? [];
  if (!chatCard?.judged || !chatCard.accounting || names.length === 0) return "";
  const which = names.every((n) => /mock/i.test(n)) ? "mock 模型（打桩，非真实模型）" : "真实模型";
  const a = chatCard.accounting;
  return `${which}（${names.join("、")}，模型段 ${fmtMs(a.modelMs)}）`;
})();

// card list -> sections (F21: a not-run card renders its REASON — the one
// thing that keeps "未测量" from reading as green — instead of dropping it;
// F27: a not-run card that still HAS rows (the all-skipped ⑤ exemption)
// renders them too, with the card badge relaying worstRowVerdict — the
// verdict layer judged those rows skipped, and 跳过（合理） is its own
// label, never laundered into 未测量)
// The accounting block for ⑤. Rendered only when the ledger is COMPLETE — an
// incomplete sum compared against a window is the "looks measured, means
// nothing" shape the verdict layer refuses, so an incomplete ledger prints no
// equality at all (the row's own missing event is named instead).
//
// Two tables, because the two questions are different:
//   ① 大指标从哪来 — the disjoint partition, whose sum IS the window.
//   ② 哪些段不能相加 — the nested segments, measured but never added.
// Plus the arithmetic that makes the caveat concrete: what summing the whole
// column would have produced on THIS run.
function accountingHtml(acct, apiRows) {
  if (!acct || !acct.complete) return "";
  // [SD-PERF-⑤] WHICH chat and WHICH model, stated where the reader is already
  // looking at the window. Derived here rather than passed in because this
  // function's only input IS the ledger that carries both facts.
  const ordinal = acct.chatOrdinal ?? null;
  const whichChat = ordinal === null
    ? "第几次对话未知（日志片段无法定位窗口起点）"
    : ordinal === 1
      ? "首对话（该数据目录第 1 次，冷数据目录：含首次装载技能）"
      : `后续对话（该数据目录第 ${ordinal} 次，热数据目录：技能装载幂等）`;
  const names = acct.modelNames ?? [];
  const whichModel = names.length === 0
    ? "模型名未知（窗口内没有模型记录）"
    : names.map((n) => (/mock/i.test(n) ? `${n}（打桩 mock，非真实模型）` : `${n}（真实模型）`)).join("、");
  const segs = acct.parts.filter((p) => p.kind === "segment");
  const gaps = acct.parts.filter((p) => p.kind === "gap");
  const segSum = segs.reduce((a, p) => a + p.ms, 0);
  const gapSum = gaps.reduce((a, p) => a + p.ms, 0);
  const partRow = (p) => `<tr class="${p.kind === "gap" ? "gap-row" : ""}">
  <td>${esc(p.key)}</td>
  <td>${p.kind === "gap" ? "间隙" : "分段"}</td>
  <td class="num">${fmtMs(p.ms)}</td>
  <td class="note">${esc(FIRST_CHAT_PARTITION_GLOSS[p.key] || "")}</td>
</tr>`;
  const nestedRow = (n) => `<tr>
  <td>${esc(n.key)}</td>
  <td class="num">${fmtMs(n.ms)}</td>
  <td>⊂ ${esc(n.inside)}</td>
  <td class="note">${esc(FIRST_CHAT_NESTED_GLOSS[n.key] || "已含在外层段内，不参与求和")}</td>
</tr>`;
  // What a reader gets if they add the whole column. Measured on this run,
  // not a hypothetical — the overage is the whole point.
  //
  // [SD-PERF-⑤] `first-chat-app` is EXCLUDED from this sum even though it is a
  // measured number in the same column: it is not a segment of the window, it
  // is the window MINUS the model segment, so adding it would inflate the
  // "how much did the column over-count" figure by the app's own time and make
  // the warning describe a sum nobody would perform.
  const columnSum = (apiRows || [])
    .filter((r) => typeof r.durationMs === "number" && r.component !== "first-chat-app")
    .reduce((a, r) => a + r.durationMs, 0);
  const overPct = acct.windowMs ? ((columnSum - acct.windowMs) / acct.windowMs) * 100 : 0;
  // [SD-PERF-⑤] The model split, stated where the reader is already looking at
  // the window. The owner's requirement is that the report SAY the model time
  // was removed — an unlabelled app-time number is indistinguishable from a
  // whole-window number, and the two differ by more than 2x on the same machine.
  const splitHtml = acct.modelMs === null || acct.modelMs === undefined
    ? `<p class="acct-warn">本次<b>没有</b>落在窗口内的 <code>[model-sse-summary]</code> 记录，
  ⑤ 的「软件自身耗时」小指标<b>无法拆分</b>（门禁按 <code>no-model-record</code> 判失败，不会给出一个没量过的数）；大数字仍是整窗。</p>`
    : `<p class="acct-lead"><b>这次量的是</b>：${esc(whichChat)} · 模型 <b>${esc(whichModel)}</p>
  <p class="acct-lead"><b>⑤ 大指标（整窗，含模型往返）</b>：<b>${fmtMs(acct.windowMs)}</b>
  （<code>run-enqueue-enter</code> → <code>first-chat-run-end-mark</code>）。</p>
  <p class="acct-lead"><b>小指标（另列，不混用）软件自身耗时（已去除模型）</b>：整窗 <b>${fmtMs(acct.windowMs)}</b>
  减去落在窗内的模型段 <b>${fmtMs(acct.modelMs)}</b>（${acct.modelCalls} 次调用）
  = 软件自身 <b>${fmtMs(acct.appMs)}</b>。</p>
  <p class="acct-lead">模型段按 <code>requestId</code> 去重、裁到窗口内、按区间<b>并集</b>合并，
  所以重试和重叠的请求不会被重复扣。整窗 <code>first-chat-e2e</code> 就是大数字本身，含模型往返时间。</p>
  <p class="acct-warn">冷热数据目录不是同一段耗时：冷目录（第 1 次）要首次装载技能（本机实测 2351~4960ms），
  热目录（后续）装载幂等（9~10ms）。所以同一台机器、同一个问题，首对话和后续对话的软件自身耗时可以差 4 倍——
  <b>不能拿首对话的数和后续对话的数直接比</b>。</p>`;
  return `<div class="acct">
  <h4>大指标 <code>first-chat-e2e</code>（整窗）与小指标 <code>first-chat-app</code>（已去除模型）是怎么来的</h4>
  ${splitHtml}
  <h4>整窗 <code>first-chat-e2e</code> 是怎么来的</h4>
  <p class="acct-lead">它<b>不是</b>下面各行相加，而是<b>一个墙钟跨度</b>：从 <code>run-enqueue-enter</code>（API 接受提问）
  到 <code>first-chat-run-end-mark</code>（run 走到终态），两点相减。</p>
  <p class="acct-lead">真正能相加的是这个跨度的<b>不相交分区</b>——${segs.length} 个埋点分段 + ${gaps.length} 个具名间隙，
  各自占一段互不重叠的区间，合起来正好盖满整窗：</p>
  <table class="acct-table">
    <thead><tr><th>分区项</th><th>类型</th><th>耗时</th><th>含义</th></tr></thead>
    <tbody>
      ${acct.parts.map(partRow).join("")}
      <tr class="sum-row">
        <td><b>合计</b></td>
        <td>分段 ${fmtMs(segSum)} + 间隙 ${fmtMs(gapSum)}</td>
        <td class="num"><b>${fmtMs(acct.sumMs)}</b></td>
        <td class="note">整窗 ${fmtMs(acct.windowMs)} · 余量 ${acct.residualMs}ms（0 即对得上）</td>
      </tr>
    </tbody>
  </table>
  <h4>为什么不能把各行直接加起来</h4>
  <p class="acct-lead">那 ${(apiRows || []).length} 行里有一部分是<b>嵌套</b>的——外层段已经包含内层段，相加会重复计算：</p>
  <table class="acct-table">
    <thead><tr><th>嵌套段</th><th>耗时</th><th>被谁包含</th><th>说明</th></tr></thead>
    <tbody>${acct.nested.map(nestedRow).join("")}</tbody>
  </table>
  <p class="acct-warn">本次若把整列直接相加 = <b>${fmtMs(columnSum)}</b>，而真实整窗只有 <b>${fmtMs(acct.windowMs)}</b>
  —— 多算 <b>${fmtMs(columnSum - acct.windowMs)}</b>（${overPct.toFixed(1)}%）。</p>
</div>`;
}

// The COMPONENT glossary: every component name that appears anywhere in the
// report, with the two events its span is taken between. Rendered once, OPEN —
// the reader who wants to know what a row means is usually reading a number at
// the top of the page, and a collapsed card at the bottom is not where they
// will look. Each row also carries its own gloss inline (see rowHtml), so
// this table is the full reference, not the only place the answer exists.
//
// Named for what it glosses, not just `glossaryHtml`: the METRIC-level
// explainer imported from lib/perf-metric-glossary.mjs already owns that name
// and answers a different question ("how is the card's big number derived" vs
// "what two events does this row bracket"). Both render in the same document,
// so two functions called `glossaryHtml` in one module was a duplicate
// declaration — a SyntaxError, not a shadow.
function componentGlossaryHtml() {
  // [SD-PERF-小指标] Gloss ONLY the rows this report actually lists, grouped
  // under the big metric each one belongs to. The table used to print every
  // entry of COMPONENT_GLOSS (41 rows) regardless of what ran, so a reader
  // hunting one row's meaning met ten they had never seen — including rows
  // for another platform (install-dit on Windows) or another backend.
  const entry = ([name, text]) => `<tr><td><code>${esc(name)}</code></td><td>${esc(text)}</td></tr>`;
  const CARD_TITLE = { size: "① 安装包大小", install: "② 安装时长", "session-first": "③ 首次初始化", "session-warm": "④ 热启动", "first-chat": "⑤ 首对话", "later-chat": "⑤b 后续对话", uninstall: "⑥ 卸载残留", "prompt-size": "⑦ 提示词数量" };
  const rowsOf = (id) => cards.find((g) => g.id === id)?.rows ?? [];
  const section = (id, names) => {
    const listed = names.filter((n) => rowsOf(id).some((r) => r.component === n) && COMPONENT_GLOSS[n]);
    if (listed.length === 0) return "";
    return `<tr class="gloss-group"><th colspan="2">${esc(CARD_TITLE[id] ?? id)}</th></tr>${listed.map((n) => entry([n, COMPONENT_GLOSS[n]])).join("")}`;
  };
  const body = [
    section("size", ["installer", ...submetricsOf("size")]),
    // ② has no small metrics: whatever row the card shows IS the big number
  // (install-wizard on Windows, install-dit on macOS, install-nsis when a
  // silent install was asked for), so its gloss is whatever row is present.
  section("install", rowsOf("install").map((r) => r.component)),
    section("session-first", [LAUNCH_SPAN_COMPONENT.first, ...submetricsOf("session-first")]),
    section("session-warm", [LAUNCH_SPAN_COMPONENT.warm, ...submetricsOf("session-warm")]),
    section("first-chat", ["first-chat-e2e", ...submetricsOf("first-chat")]),
    section("later-chat", ["later-chat-e2e"]),
    section("uninstall", submetricsOf("uninstall")),
    section("prompt-size", ["prompt-size", ...submetricsOf("prompt-size")]),
  ].join("");
  return `<details class="card wide gloss" open>
  <summary><span class="title">指标释义：报告里每一行测的是什么</span><span class="chev">▾</span></summary>
  <p class="hint">按大指标分组，只列本报告实际显示的行。每行都是<b>两个埋点事件之间的墙钟差</b>，不是采样也不是累加。</p>
  <table>
    <thead><tr><th>组件</th><th>测的是什么</th></tr></thead>
    <tbody>${body}</tbody>
  </table>
</details>`;
}

// The note a card prints for a row it does NOT list but whose failure it still
// counts (PR #2603 review, F17/F18). The small-metric rule hides rows — a
// nested segment, a computed row — without un-judging them, so the badge can
// go red over a table that reads clean. Every card that filters its rows
// prints this note, computed the same way: the hidden rows that carry a
// failing verdict, named with their value. One function for all three card
// kinds, because the first version of this rule implemented the note for the
// launch cards only and left ⑤ and ⑤b with the contradiction.
function unlistedFailureNote(hiddenRows, why) {
  const failing = hiddenRows.filter((r) => r && LAUNCH_FAILURES.has(r.verdict));
  if (failing.length === 0) return "";
  const names = failing.map((r) => `${r.component} ${typeof r.durationMs === "number" ? fmtMs(r.durationMs) : "未量到"}`);
  return `<p class="hint">另有 ${failing.length} 项不计入小指标表（${why}）：${esc(names.join("、"))}。它们不是这个数的组成部分，但判定仍计入总结果。</p>`;
}

function cardSection(c) {
  // The derivation line is printed in all three shapes, not just the judged
  // one: a not-run card still has a metric, and "why is this card empty" and
  // "what would this number have been" are different questions a reader asks
  // at the same moment.
  // ② reads a different quantity per branch (wizard ticks vs /S stopwatch),
  // so its derivation line follows the span the row actually carries.
  const derivationSpan = c.id === "install" ? installDoc?.rows?.[0]?.span : undefined;
  const derive = cardDerivationHtml(esc, c.id, derivationSpan);
  const tableHead = `<thead><tr><th>组件</th><th>测量值</th><th>预算</th><th>判定</th><th>起止打点</th><th>备注（计算方式）</th></tr></thead>`;
  // [SD-PERF-③④] The launch cards lead with the ONE span the owner times and
  // fold the components under it.
  //
  // The owner's complaint was 「为什么下面一堆指标」, and it was literal: ③
  // rendered 11 component rows (shell-boot, runner-ready, memory-graph-ready,
  // evolve-ready, api-ready, jw-ready, agent-ready, ui-ready, wizard-ui-ready,
  // shell-ui, warmup-done) under a headline that was itself the wrong number.
  // The components stay — a reader chasing a regression needs them, and they
  // carry the verdicts the banner counts — but they are a breakdown the reader
  // opens, not the first thing they see.
  //
  // Folding, not deleting: every row is still in the document, so the verdict
  // counters, the row-gloss assertions and any reader who wants the detail all
  // still get it.
  if (c.id.startsWith("session-")) {
    if (c.rows.length === 0) {
      return `<section class="card">
  <header><span class="title">${esc(c.title)}</span>${verdictBadge(c.judged ? c.worst : "not-judged")}${cardBackendTag}</header>
  ${derive}
  <p class="hint">${esc(c.reason || c.hint || "未运行")}</p>
</section>`;
    }
    const target = LAUNCH_SPAN_COMPONENT[c.id === "session-first" ? "first" : "warm"];
    const spanRow = c.rows.find((r) => r.component === target && typeof r.durationMs === "number");
    // [SD-PERF-小指标] ONLY the listed small metrics, in the table's order — the
    // card used to print every other row of the launch as "窗口内其余 N 个组
    // 件", including warmup-done whose end lies past the window, so the heading
    // promised a containment the rows did not have. Rows outside SUBMETRIC_OF
    // are still judged and still counted in the banner; they are not a
    // breakdown of this number, so they are not shown as one.
    const subRows = submetricsOf(c.id)
      .map((comp) => c.rows.find((r) => r.component === comp))
      .filter(Boolean);
    const restCount = subRows.length;
    const headline = spanRow
      ? `<div class="span-headline">
  <span class="span-label">人工掐秒表量的那一段</span>
  <span class="span-value">${fmtMs(spanRow.durationMs)}</span>
  <span class="span-what">${esc(COMPONENT_GLOSS[target] ?? target)}</span>
</div>
  <p class="hint">小指标只列起点、终点都落在这一段里的（大指标有差异时，用它看是哪一段变了；各行互相重叠，不可相加）。</p>`
      : `<p class="hint">本次启动没有测到 <code>${esc(target)}</code>（未到达该行量取的界面），所以这张卡没有可比的数。</p>`;
    // Failures from the other `first` round are counted in the banner but
    // their rows are not shown here (a different launch, see launchRowsFor).
    // Say so on the card: a red banner whose card reads clean is a mystery.
    const otherNoteLine = c.otherNote
      ? `<p class="hint">${esc(c.otherNote)}</p>`
      : "";
    // A failure on a row this card does not list still counts towards the
    // banner (see launchRowsFor). Name it here, or a red badge over a clean
    // table is the same mystery the other-round note above exists to prevent.
    const unlistedNote = unlistedFailureNote(
      [...c.rows.filter((r) => r !== spanRow && !subRows.includes(r)), ...(c.unlistedRows ?? [])],
      "起点或终点在这一段之外",
    );
    return `<section class="card">
  <header><span class="title">${esc(c.title)}</span>${verdictBadge(c.worst)}${cardBackendTag}</header>
  ${derive}
  ${headline}
  ${otherNoteLine}
  ${unlistedNote}
  <details class="comp-fold"${restCount === 0 ? " hidden" : ""}>
    <summary><span>小指标 ${restCount} 项（都在这一段之内 · 拆开看是哪一段变了 · 互相重叠，不可相加）</span><span class="chev" aria-hidden="true">▸</span></summary>
    <table>
      ${tableHead}
      <tbody>${subRows.map((r) => rowHtml(r, c.unit)).join("")}</tbody>
    </table>
  </details>
</section>`;
  }
  if (!c.judged && c.rows.length === 0) {
    return `<section class="card">
  <header><span class="title">${esc(c.title)}</span>${verdictBadge(c.notApplicable ? "notApplicable" : "not-judged")}${cardBackendTag}</header>
  ${derive}
  <p class="hint">${esc(c.reason || "未运行")}</p>
</section>`;
  }
  if (!c.judged) {
    // the ⑤ exemption shape: rows exist (all skipped) but the metric was
    // not measured — reason first, rows beneath, badge relays the rows'
    // own worst verdict. [SD-PERF-⑤b] a notApplicable group wears 不适用
    // instead: its rows are skipped too, but the word must say why.
    const rowsHtml = c.rows.map((r) => rowHtml(r, c.unit)).join("");
    return `<section class="card">
  <header><span class="title">${esc(c.title)}</span>${verdictBadge(c.notApplicable ? "notApplicable" : worstRowVerdict(c.rows))}${cardBackendTag}</header>
  ${derive}
  <p class="hint">${esc(c.reason || "未运行")}</p>
  <table>
    ${tableHead}
    <tbody>${rowsHtml}</tbody>
  </table>
</section>`;
  }
  if (c.id === "first-chat" && c.judged) {
    // [SD-PERF-⑤] Q1 (2026-12-16): the big number is the WHOLE WINDOW
    // (first-chat-e2e, run-enqueue-enter → first-chat-run-end-mark), the
    // owner's own timing definition; the segments beneath it are listed
    // beside it and never mixed with it. The model kind still leads the card
    // (the owner's rule 「需要写清楚是真实模型还是 mock，不然谁知道」), because a
    // window timing without knowing which model answered cannot be compared
    // to a hand timing.
    //
    // [SD-PERF-小指标] (PR #2603 review, F19) This branch used to require a
    // COMPLETE first-chat ledger. A legacy sessions.json (rows only, no
    // `firstChat`) then fell through to the generic branch below, which prints
    // every row — the nested segments and the computed app-time row the
    // owner's rule takes out — and did so with a hint the glossary could not
    // back. The row filter is the owner's rule and does not depend on the
    // ledger; only the model-kind headline does (it reads the ledger's model
    // names). So every JUDGED ⑤ is rendered here, filtered; a doc without a
    // ledger gets the plain headline instead of a guess.
    const a = c.accounting && c.accounting.complete ? c.accounting : null;
    const e2eRow = c.rows.find((r) => r.component === "first-chat-e2e");
    const bigVal = typeof e2eRow?.durationMs === "number" ? e2eRow.durationMs : a?.windowMs;
    const names = a?.modelNames ?? [];
    const isMock = names.length > 0 && names.every((n) => /mock/i.test(n));
    const whichModel = names.length === 0
      ? "模型名未知（窗口内没有模型记录）"
      : names.map((n) => (/mock/i.test(n) ? `${n}（打桩 mock，非真实模型）` : `${n}（真实模型）`)).join("、");
    const kindTag = names.length === 0
      ? `<span class="model-kind kind-unknown">模型未知</span>`
      : isMock
        ? `<span class="model-kind kind-mock">mock 模型（打桩）</span>`
        : `<span class="model-kind kind-real">真实模型</span>`;
    const headline = typeof bigVal === "number"
      ? `<div class="span-headline">
  <span class="span-label">首对话整窗（含模型往返）</span>
  <span class="span-value">${fmtMs(bigVal)}</span>
  ${kindTag}
  <span class="span-what">${esc(whichModel)} · 整窗 = run-enqueue-enter → first-chat-run-end-mark${isMock ? " —— mock 几乎不花时间，这个数不能和真实模型的手测整段直接比" : ""}</span>
</div>`
      : "";
    // [SD-PERF-小指标] The big number's own row leads; beneath it ONLY the
    // listed small metrics, in the table's order. The card used to print all
    // thirteen rows flat — the big number among its own parts, the nested
    // segments, rows that are skipped on every run, and first-chat-app (a
    // computed row) — followed by a partition table and a nesting table that
    // existed to explain why those rows cannot be added.
    //
    // [SD-PERF-小指标] (2026-12-19, the owner's rule) the reconciliation
    // tables are NOT rendered: a small metric is listed only when both of its
    // events lie inside the big number's window AND it is not nested in a
    // listed row, and the owner asked for the model-removed app time to go.
    // The ledger itself still reconciles (the gate asserts residual 0, and
    // firstChatAccounting names the Hyperbot submission pair inside the
    // idle:build->first-byte gap — PR #2603 review F3), but that is a check
    // the gate runs, not a table the owner asked to read. PR #2603 review
    // F19 asked for the accounting block to stay "conditional"; it is — on
    // the owner's rule, which is the stricter of the two. Model kind stays in
    // the headline (mock vs real is the one fact a window timing cannot be
    // read without).
    const shownRows = [e2eRow, ...submetricsOf(c.id)
      .map((comp) => c.rows.find((r) => r.component === comp))
      .filter(Boolean)].filter(Boolean);
    const rowsHtml = shownRows.map((r) => rowHtml(r, c.unit)).join("");
    // ...and a hidden row that FAILED is named (F18): `c.rows` keeps every
    // api row, so the badge is red on it — the table must say why.
    const unlistedNote = unlistedFailureNote(c.rows.filter((r) => !shownRows.includes(r)), "嵌在已列分段内，或由整窗算出");
    return `<section class="card">
  <header><span class="title">${esc(c.title)}</span>${verdictBadge(c.worst)}${cardBackendTag}</header>
  ${derive}
  ${headline}
  <p class="hint">小指标只列起点、终点都落在整窗之内的分段（首行是大指标本身；各行互相重叠，不可相加）。</p>
  ${unlistedNote}
  <table>
    ${tableHead}
    <tbody>${rowsHtml}</tbody>
  </table>
</section>`;
  }
  if (c.id === "later-chat" && c.judged) {
    // [SD-PERF-⑤b] Same headline shape as ⑤: the big number is the software's
    // own time (later-chat-app, model removed), wearing the model-kind tag,
    // with the split spelled out beside it. Several later chats → the list of
    // every window's app time, so the worst one the gate filed is seen next
    // to the spread it came from.
    // [SD-PERF-⑤b] Q2 (2026-12-16): same rule as ⑤ — the big number is the
    // WHOLE WINDOW of the worst later chat (later-chat-e2e, run-enqueue-enter
    // → first-chat-run-end-mark), wearing the model-kind tag.
    // [SD-PERF-小指标] later-chat-app is not listed (computed row); modelNames
    // and chats were copied onto the window row where the card is assembled.
    const e2eRow = c.rows.find((r) => r.component === "later-chat-e2e");
    const appRow = c.rows.find((r) => r.component === "later-chat-app") ?? e2eRow;
    const names = e2eRow?.modelNames ?? [];
    const isMock = names.length > 0 && names.every((n) => /mock/i.test(n));
    const whichModel = names.length === 0
      ? "模型名未知（窗口内没有模型记录）"
      : names.map((n) => (/mock/i.test(n) ? `${n}（打桩 mock，非真实模型）` : `${n}（真实模型）`)).join("、");
    const kindTag = names.length === 0
      ? `<span class="model-kind kind-unknown">模型未知</span>`
      : isMock
        ? `<span class="model-kind kind-mock">mock 模型（打桩）</span>`
        : `<span class="model-kind kind-real">真实模型</span>`;
    const chats = Array.isArray(appRow?.chats) ? appRow.chats : [];
    const spread = chats.length > 1
      ? ` · 共 ${chats.length} 条后续对话，取整窗最大的一条（各条整窗：${chats.map((x) => (typeof x.windowMs === "number" ? fmtMs(x.windowMs) : "未量到")).join(" / ")}）`
      : "";
    const bigVal = typeof e2eRow?.durationMs === "number" ? e2eRow.durationMs : appRow?.windowMs;
    const headline = typeof bigVal === "number"
      ? `<div class="span-headline">
  <span class="span-label">后续对话整窗（含模型往返）</span>
  <span class="span-value">${fmtMs(bigVal)}</span>
  ${kindTag}
  <span class="span-what">${esc(whichModel)} · 整窗 = run-enqueue-enter → first-chat-run-end-mark${isMock ? " —— mock 几乎不花时间，这个数不能和真实模型的手测整段直接比" : ""}${esc(spread)}</span>
</div>`
      : "";
    // [SD-PERF-小指标] later-chat-app is a computed row (window − model), not a
    // span between two stamped events, so it is not a small metric of this
    // card; only the big number's own row is listed. It is still JUDGED, and
    // a failing app row is named here (F17) — `unlistedRows` carries it from
    // the group, where it is also fed to the badge.
    const rowsHtml = [e2eRow].filter(Boolean).map((r) => rowHtml(r, c.unit)).join("");
    const unlistedNote = unlistedFailureNote(c.unlistedRows ?? [], "由整窗算出，不是两个埋点之间的跨度");
    return `<section class="card">
  <header><span class="title">${esc(c.title)}</span>${verdictBadge(c.worst)}${cardBackendTag}</header>
  ${derive}
  ${headline || `<p class="hint">${esc(c.hint || "")}</p>`}
  ${unlistedNote}
  <table>
    ${tableHead}
    <tbody>${rowsHtml}</tbody>
  </table>
</section>`;
  }
  const rowsHtml = c.rows.map((r) => rowHtml(r, c.unit)).join("");
  return `<section class="card">
  <header><span class="title">${esc(c.title)}</span>${verdictBadge(c.worst)}${cardBackendTag}</header>
  ${derive}
  <p class="hint">${esc(c.hint || "")}</p>
  <table>
    ${tableHead}
    <tbody>${rowsHtml}</tbody>
  </table>
  ${c.accounting ? accountingHtml(c.accounting, c.rows) : ""}
</section>`;
}

const cardsHtml = cards.map(cardSection).join("\n");

// --- trend section (the curves) ---------------------------------------------------
// one card per metric, one row per component: sparkline (x = run, y = ms,
// budget dashed) + the latest value + delta-vs-previous-run. ⑥ is skipped
// (a residue sweep is pass/fail — there is no duration to curve).
// hasRealHistory is >= 1, not >= 2: a single run still draws its point and
// its budget line, titled 本次测量 rather than 趋势 because one point has no
// direction to describe. Only a metric with NO drawable measurement at all
// falls through to the hint line below.
function trendRowFor(runs, comp, sessionKind) {
  // rows aligned to the run chain, null where that run lacks the point
  const series = runs.map((run) => {
    const cands = run.rows.filter((r) => r.component === comp && (r.sessionKind ?? "") === sessionKind);
    if (cands.length === 0) return null;
    return cands[0];
  });
  return series;
}

function latestMeasured(series) {
  for (let i = series.length - 1; i >= 0; i--) {
    if (series[i] && typeof series[i].durationMs === "number") return { idx: i, row: series[i] };
  }
  return null;
}

function prevMeasured(series, afterIdx) {
  for (let i = afterIdx - 1; i >= 0; i--) {
    if (series[i] && typeof series[i].durationMs === "number") return series[i];
  }
  return null;
}

function trendSectionHtml() {
  if (!hasRealHistory) {
    const filteredNote = machineFiltered > 0
      ? `（已过滤 ${machineFiltered} 个其他机器的 run：跨机器时长不可比——见卡头机器标注；--machine-filter=off 可关闭）`
      : "";
    // Reachable only when there is no measurement at all to draw (this run's
    // own rows were missing or unreadable) - a single measured run now renders
    // its point, so the old wording ("本次为第一个数据点") would describe a card
    // that is no longer hidden.
    return `<p class="hint" style="margin:4px 0 12px">历史趋势：没有可绘制的测量点（本次 run 未产出门禁行）${filteredNote}。</p>`;
  }
  const labels = historyRuns.map((r) => esc(r.label));
  // One run is a measurement, not a trend. Same cards, same points, honest
  // word: with a single point there is no "left to right" direction to state,
  // so the arrow narrative would describe an axis that does not exist yet.
  const isSinglePoint = labels.length === 1;
  const headerLabel = isSinglePoint
    ? `本次测量（1 个数据点：${labels[0]}；再次运行后此处将变为趋势曲线）`
    : labels.length > 8
      ? `趋势（${labels.length} 个 run，左起最早 → 右最新：${esc(labels[0])} … ${esc(labels[labels.length - 1])}）`
      : `趋势（左起最早 → 右最新：${labels.join(" → ")}）`;
  // machine split note: the chain is THIS machine's runs only — the other
  // machine's runs (the win box next to this mac, or vice versa) were
  // filtered out, and the report says so instead of silently narrowing.
  const machineNote = machineFiltered > 0
    ? `<p class="hint" style="margin:2px 0 10px">曲线仅含本机（${esc(currentMachineTag || "unknown")}）的 run——已过滤 ${machineFiltered} 个其他机器的 run（跨机器时长不可比，混合链会产生假环比）。用 --machine-filter=off 渲染全链。</p>`
    : (currentMachineTag ? `<p class="hint" style="margin:2px 0 10px">趋势链按机器（${esc(currentMachineTag)}）区分——不同机器的 run 不进同一条曲线。</p>` : "");
  const parts = [];
  let seq = 0; // per-card sequence for the detail-row ids
  let chatExemptAnywhere = false; // ⑤ placeholder rendered — suppress the no-data hint
  for (const c of cards) {
    // ⑥ is NOT skipped. The old reasoning — "a residue sweep is pass/fail,
    // there is no duration to curve" — is true of the CURVE and false of the
    // CARD: a reader counting the cards in 历史趋势曲线 against the six in
    // 六指标卡片 came up one short and could not tell whether the sixth metric
    // was missing from the product or from the picture. ⑥ renders its sweep
    // result per run instead of a curve: same information, same place, nothing
    // invented to fill the plot.
    const body = [];
    const detailRows = [];
    // F65 (direction corrected): ① and ② hold exactly one row, so the card-top
    // metric curve IS that row's series — the same line was drawn twice.
    // The duplicate to drop is the FOLDED one, not the visible one: 组件明细
    // defaults CLOSED, so removing the card-top curve left those cards showing
    // no curve at all until the reader opened a fold (measured: ② fell to zero
    // visible lines). Keep the at-a-glance curve, drop the copy behind the
    // fold; the row keeps its sparkline and its numbers.
    const rowChartDuplicatesMetricCurve = (c.id === "size" || c.id === "install") && c.rows.length === 1;
    // [SD-PERF-小指标] The trend's component list follows the same table as the
    // current-run tables: the big number's own row plus the listed small
    // metrics, nothing else. A curve for a row that is not part of the big
    // number is a line the reader cannot map onto the headline above it.
    const trendRows = c.rows.filter((r) => {
      if (c.id === "session-first" || c.id === "session-warm") return r.component === LAUNCH_SPAN_COMPONENT[c.id === "session-first" ? "first" : "warm"] || isSubmetricOf(c.id, r.component);
      if (c.id === "first-chat") return r.component === "first-chat-e2e" || isSubmetricOf(c.id, r.component);
      if (c.id === "later-chat") return r.component === "later-chat-e2e";
      if (c.id === "size") return r.component === "installer" || isSubmetricOf(c.id, r.component);
      return true;
    });
    trendRows.forEach((r, ri) => {
      const sessionKind = r.sessionKind ?? "";
      let series;
      if (c.id === "first-chat" || c.id === "later-chat") {
        // ⑤ / ⑤b: one point per run — the same worse-verdict merge as the
        // current-run block (both rounds' rows live in the run's rows). The
        // chat-only guard keeps a card to its OWN rows: ⑤ never draws a
        // later-chat line and ⑤b never draws a first-chat one.
        const own = c.id === "first-chat"
          ? (x) => CHAT_ONLY_COMPONENTS.includes(x) && !LATER_CHAT.includes(x)
          : (x) => LATER_CHAT.includes(x);
        series = historyRuns.map((run) => {
          const cands = run.rows.filter((x) => x.component === r.component && own(x.component));
          if (cands.length === 0) return null;
          return mergeApiRow(cands);
        });
      } else {
        series = trendRowFor(historyRuns, r.component, sessionKind);
      }
      const latest = latestMeasured(series);
      const svg = sparklineSvg(series, { budget: r.budget, color: c.unit === "MB" ? "#8b5cf6" : "#0ea5e9" });
      // ⑤'s exemption rows stay VISIBLE (the user asked for the small
      // metrics, not silence): a skipped api row renders as a row with a
      // skipped badge + its budget — an exemption is not a measurement, so
      // no curve, no fake zero, but the row itself never vanishes.
      const isModelCall = r.component === "model-dispatch" || r.component === "first-byte";
      if (!latest && !svg) {
        if (c.id === "first-chat" || c.id === "later-chat") {
          const skippedNote = r.notApplicable
            ? `不适用（${r.note ?? "本次未发送第 2 条消息"}）`
            : r.verdict === "skipped"
            ? (isModelCall
              ? "skipped（无对话豁免 · 真实模型调用未发生——此段计时的是调度链，非模型推理）"
              : "skipped（无对话豁免 · 未发送对话，此段未计时）")
            : (r.note || "未测量");
          body.push(`<tr class="trend-row skipped-row">
  <td>${newTagOf(r.component)}${esc(r.component)}</td>
  <td><span class="skip-note">${esc(skippedNote)}</span></td>
  <td class="num">—</td>
  <td class="num">—</td>
</tr>`);
        }
        return; // never measured anywhere — no curve row for other cards
      }
      // the expandable big chart: only when the series has something to
      // chart (measured points exist — same discipline as the sparkline)
      const big = rowChartDuplicatesMetricCurve ? "" : bigChartSvg(series, {
        budget: r.budget,
        unit: c.unit,
        color: c.unit === "MB" ? "#8b5cf6" : "#0ea5e9",
        runLabels: historyRuns.map((h) => h.label),
        runTitles: historyRuns.map((h) => h.title || h.label),
        label: `${c.title} · ${r.component} ${historyRuns.length === 1 ? "本次测量（1 个数据点，虚线为预算）" : `跨 ${historyRuns.length} 个 run 的趋势（虚线为预算）`}`,
      });
      const val = c.unit === "MB" ? fmtMB(latest?.row.durationMs) : c.unit === "chars" ? fmtChars(latest?.row.durationMs) : fmtMs(latest?.row.durationMs);
      const prev = latest ? prevMeasured(series, latest.idx) : null;
      let delta = "";
      if (latest && prev) {
        const d = latest.row.durationMs - prev.durationMs;
        const pct = prev.durationMs > 0 ? Math.round((d / prev.durationMs) * 100) : null;
        if (Math.abs(d) > 0) {
          // F42: the sign is explicit for BOTH directions — d > 0 ? "+" : "-".
          // The F37 shape (`sign = d > 0 ? "+" : ""` + Math.abs) lost the
          // minus on every shrink, so a 600→554.2 MB move printed a
          // positive-looking number; fmtMs(d) keeps its own minus, so the
          // two branches now agree. fmtMB rounds (see F42 note there).
          // The percent is Math.round output (already signed), so it never
          // takes the wrapper sign — that printed "--8%" on a shrink.
          const sign = d > 0 ? "+" : "-";
          const cls = d > 0 ? "delta-up" : "delta-down";
          // F37: the size rows carry MB in durationMs — the delta must wear
          // the row's own unit, never a time unit.
          const deltaText = c.unit === "MB" ? fmtMB(Math.abs(d)) : c.unit === "chars" ? fmtChars(Math.abs(d)) : fmtMs(Math.abs(d));
          // F60: the percent used to ride Math.round's own sign, so a shrink
          // printed （-25%）but a growth printed （25%）— asymmetric, and an
          // unsigned number reads as neutral exactly where the reader needs
          // to know the direction. Note the F42 comment above is right that
          // the percent must not take the WRAPPER sign (that printed "--8%"
          // on a shrink); it needs its OWN explicit sign, derived from the
          // same `d` the outer sign came from so the two can never disagree.
          const pctText = pct === null ? "" : `（${pct > 0 ? "+" : pct < 0 ? "-" : ""}${Math.abs(pct)}%）`;
          delta = `<span class="${cls}">${sign}${deltaText}${pctText}</span>`;
        }
      }
      // measured model-call rows wear their own callout: the user asked for
      // the model cost to be legible at a glance — dispatch latency and the
      // first response byte, each tagged 模型调用 so they read as the
      // model-facing cost of the chat chain, separate from the scheduling
      // segments around them.
      const measuredModelCall = c.id === "first-chat" && isModelCall && latest
        ? ` <span class="model-tag">模型调用 ${esc(val)}</span>`
        : "";
      // F64: the expander was mouse-only — the row carried aria-expanded but
      // no focusable control, so a keyboard user could see the ▸ and never
      // open the chart.
      //
      // F67: the first repair put `role="button"` on the <tr> itself. That is
      // not a permitted role for a table row (ARIA in HTML: `tr` allows
      // row/heading/cell/gridcell/none), and Chromium acts on it — measured on
      // a rendered report, the two expandable rows are exposed as `button`
      // nodes instead of `row` (19 rows for 21 <tr>s) and their cells degrade
      // to generic containers, so a screen-reader user loses both the rows and
      // their column association. The row keeps `role="row"` now and the
      // control lives inside it: a real <button> in the chevron cell, which
      // brings native Enter/Space activation and focus management instead of
      // the hand-rolled keydown handler this used to need.
      //
      // F65: data-t is only meaningful when `big` exists — it is the key the
      // toggle script uses to find id="d-<data-t>", and it now also names the
      // button's aria-controls target. A row whose chart was dropped
      // (single-row ① ② cards) must not carry a data-t, or the report ships a
      // hover cursor and an expander that opens nothing.
      body.push(`<tr class="trend-row"${big ? ` data-t="${seq}-${ri}"` : ""}>
  <td>${newTagOf(r.component)}${esc(r.component)}${measuredModelCall}</td>
  <td>${svg || "—"}${big ? `<button type="button" class="chev row-chev" aria-expanded="false" aria-controls="d-${seq}-${ri}" aria-label="展开 ${esc(r.component)} 曲线">▸</button>` : ""}</td>
  <td class="num">${esc(val)}</td>
  <td class="num">${delta || "—"}</td>
</tr>`);
      if (big) {
        const kindTag = c.id === "session-first" || c.id === "session-warm" ? `（${sessionKind === "first" ? "first" : "warm"}）` : "";
        detailRows.push(`<tr class="trend-detail" id="d-${seq}-${ri}" hidden>
  <td colspan="4">${big}<p class="hint" style="margin:2px 0 0">${esc(r.component)}${esc(kindTag)} · 点 = run（按当次判定着色）· 虚线 = 预算 · 空隙 = 该 run 未测量（豁免不是测量）</p></td>
</tr>`);
      }
    });
    // ⑤ absent from the trend: the card must NOT vanish silently. When the
    // history carries ⑤'s rows but every point is skipped (the no-chat
    // exemption — "pure launch smoke"), an honest placeholder card renders
    // with the exemption note; never a fake zero-point curve (an exemption
    // is not a measurement), never silence (the user cannot tell "not
    // measured" from "not rendered"). F49: the banner means "no api point
    // anywhere is measured" — a chain that ever measured a chat must never
    // wear the exemption notice (that would print 未测量 over a measured
    // curve, F27's contract violated from the other side).
    let chatExemptHtml = "";
    if (c.id === "first-chat") {
      const noApiPointMeasuredAnywhere = historyRuns.every((run) => {
        const apiRows = run.rows.filter((x) => CHAT_ONLY_COMPONENTS.includes(x.component));
        return apiRows.every((x) => x.verdict === "skipped" || typeof x.durationMs !== "number");
      });
      if (noApiPointMeasuredAnywhere) {
        chatExemptAnywhere = true;
        chatExemptHtml = `<div class="chat-exempt">
  <span class="exempt-badge">未测量</span>
  <span class="hint">历史 run 均未发送对话（无对话豁免）——api 域 10 组件全为 skipped：无数据点，不画假曲线。发送真实对话的 run（CI macOS job / 带 chat 的本地链）将在此出现曲线。</span>
</div>`;
      }
    }
    // ⑥ has no duration in EITHER world, so its card carries the sweep verdict
    // per run. Built BEFORE the empty-guard below, or the guard would drop it.
    let passFailHtml = "";
    if (c.id === "uninstall") {
      const cells = historyRuns.map((run, i) => {
        const rows = run.rows.filter((x) => (x.sessionKind ?? "") === "uninstall");
        const worst = rows.length === 0 ? "not-judged" : worstRowVerdict(rows);
        const lbl = rows.length === 0 ? "未跑" : worst === "ok" ? "通过" : "未通过";
        return `<li><span class="tick-lbl">${esc(runLabelShort(run.label, i, historyRuns.length))}</span><span class="pf" style="color:${VERDICT_COLOR[worst] || "#94a3b8"}">${lbl}</span></li>`;
      }).join("");
      passFailHtml = `<div class="pf-strip">
  <div class="m-label">残留扫描（进程 / 端口 / 数据足迹）· 每次 run 的判定</div>
  <ul class="pf-list">${cells}</ul>
  <p class="hint" style="margin:6px 0 0">这一项没有时长可画：扫描给的是「有残留」/「没残留」的二分结果，曲线会假装它有一个连续的量。判定色沿用全局语义。</p>
</div>`;
    }
    // [SD-PERF] 7th metric (prompt-size): ⑦'s card must NOT vanish silently
    // when this run has no prompt-size sample. `docWithRows(promptSizeDoc, …)`
    // always adds the ⑦ group, so the current-run table renders its not-run
    // card (未测量 1/7) — but with no rows the loop above never builds a body
    // row, and without a placeholder the empty-guard below skipped the whole
    // group: 历史趋势曲线 then showed six cards under a heading that says seven,
    // the same card-count mismatch the ⑥ note above exists to prevent. Same
    // treatment as ⑤'s exemption banner and ⑥'s pass/fail strip: an honest
    // not-run card carrying the reason, never a fabricated zero-point curve.
    let promptSizeNotRunHtml = "";
    let promptSizeHasHistoryPoint = false;
    let promptSizeGapNoteHtml = "";
    if (c.id === "prompt-size") {
      // A ⑦ point in THIS run puts rows in `body` and draws the row curves.
      // A point only in an earlier chain entry puts nothing in `body`, but the
      // card-top metric curve below (metricSeries → trendRowFor) still draws
      // the history series, with a gap for the run that lacked a sample. Only
      // when NO run in the chain carries a numeric prompt-size row is the card
      // truly not-run — then the honest placeholder (with the reason) stands in
      // for it instead of the group being skipped.
      //
      // F3: this flag must be part of the empty-guard below. Previously the
      // guard tested only the placeholder string, so a history-only ⑦ (earlier
      // chain point, current run without the doc) skipped the whole card and
      // the accumulated ⑦ trend silently disappeared.
      promptSizeHasHistoryPoint = historyRuns.some((run) => (run.rows || []).some((x) => x.component === "prompt-size" && typeof x.durationMs === "number"));
      const reason = c.reason || (c.judged ? "本次未测到提示词数量（无 chars 数值行）" : "未运行（perf-7-prompt-size-<plat>.json 不存在）");
      if (!promptSizeHasHistoryPoint) {
        promptSizeNotRunHtml = `<div class="not-run-strip">
  <span class="exempt-badge">未测量</span>
  <span class="hint">${esc(reason)} —— 本次运行未产出 ⑦ 提示词数量采样（只有 hyperbot 后端的首对话首轮任务请求会写），无数据点，不画假曲线。之后的 run 采到后此处会出现曲线。</span>
</div>`;
      } else if (body.length === 0) {
        // History-only shape (F3): earlier chain entries carry ⑦ points but
        // this run has none. The card stays (its card-top curve plots the
        // history), and this strip says why the newest tick is a gap instead
        // of letting the reader guess.
        promptSizeGapNoteHtml = `<div class="not-run-strip">
  <span class="exempt-badge">本次未测量</span>
  <span class="hint">${esc(reason)} —— 本次运行未产出 ⑦ 提示词数量采样，曲线只含历史 run 的点，最新一次记为空隙（不是 0，也不是沿用旧值）。</span>
</div>`;
      }
    }
    if (body.length === 0 && !chatExemptHtml && !passFailHtml && !promptSizeNotRunHtml && !promptSizeHasHistoryPoint) continue; // nothing to render at all
    // 大指标曲线: the metric-level series, always visible at the card top —
    // the summary the eye lands on before diving into the component rows.
    // ① = the installer row (the DMG total; the pieces sum double-counts a
    // compressed payload), ② = its single row, ③④⑤ = the ONE span the owner
    // hand-times (③④ wizard-ui-ready / ui-ready, ⑤ first-chat-app). Never a
    // sum of the components below: they overlap, so adding them counts one
    // launch several times. Gap discipline: a run that did not measure that
    // span is a gap, never a zero and never a substitute.
    const metricSeries = (() => {
      if (c.id === "size") return trendRowFor(historyRuns, "installer", "size");
      if (c.id === "install") {
        const r0 = c.rows[0];
        if (r0 === undefined) return null; // a gap, not a zero (the file's own rule)
        return trendRowFor(historyRuns, r0.component, r0.sessionKind ?? "");
      }
      if (c.id === "session-first" || c.id === "session-warm") {
        const kind = c.id === "session-first" ? "first" : "warm";
        return historyRuns.map((run) => {
          const rows = run.rows.filter((x) => (x.sessionKind ?? "") === kind && !CHAT_ONLY_COMPONENTS.includes(x.component));
          // [SD-PERF-③④] THE CARD'S BIG NUMBER IS THE SPAN THE OWNER TIMES.
          //
          // It used to be the SUM of that launch's measured components, which
          // is not a span at all: agent-ready already contains shell-boot and
          // ui-ready, so adding the column counts one launch several times over.
          // Measured on the 12-15 run this replaced: ③ printed 99.2s and ④
          // printed 40.5s while the same log's own user-perceived rows read
          // 18.3s and 11.2s — the two numbers the owner hand-timed (18s / 12s).
          // The glossary's own trap warned that the sum is not what a user waits
          // for, one fold above the number — and then the card printed the sum
          // as the number. (Wording is not quoted here: the drift test greps
          // this file for it.)
          //
          // ③ = wizard-ui-ready  「正在准备工作环境」→「选择一个模型提供方」（无用户数据冷启动，B 口径 2026-12-16）
          // ④ = ui-ready         「正在准备工作环境」→ 对话界面（热启动）
          //
          // These are the owner's own two definitions, verbatim. Nothing else
          // is eligible: a launch that did not reach the screen a row measures
          // reports that row `skipped`, and a skipped row is an exemption, not
          // a measurement — so ③ on a run whose cold start never walked the
          // wizard draws NO POINT rather than borrowing ④'s row or a sum.
          const target = kind === "first" ? "wizard-ui-ready" : "ui-ready";
          const hit = rows.find((x) => x.component === target && typeof x.durationMs === "number");
          if (!hit) return null;
          return { component: target, sessionKind: kind, durationMs: hit.durationMs, budget: hit.budget, verdict: hit.verdict };
        });
      }
      if (c.id === "first-chat") {
        return historyRuns.map((run) => {
          const apiRows = run.rows.filter((x) => CHAT_ONLY_COMPONENTS.includes(x.component));
          // [SD-PERF-⑤] Q1 (2026-12-16): the metric-level series for ⑤ is the
          // WHOLE WINDOW (first-chat-e2e, run-enqueue-enter →
          // first-chat-run-end-mark) — the user's own timing definition. Never
          // a sum of the segments: they nest (agent-build wraps the skills
          // segments, first-byte contains model-dispatch), so adding them
          // double-counts the very window being plotted. first-chat-app (the
          // model-removed small metric) stays in the rows below, listed apart;
          // this curve never falls back to it — a run that did not measure the
          // window is a gap, never a different quantity on this axis.
          const e2eRow = mergeApiRow(apiRows.filter((x) => x.component === "first-chat-e2e"));
          if (e2eRow && typeof e2eRow.durationMs === "number") {
            return { component: "首对话整窗", durationMs: e2eRow.durationMs, budget: e2eRow.budget, verdict: e2eRow.verdict };
          }
          return null;
        });
      }
      if (c.id === "later-chat") {
        // [SD-PERF-⑤b] Q2 (2026-12-16): ⑤b's metric-level series is the WHOLE
        // WINDOW of the worst later chat (later-chat-e2e), same rule as ⑤:
        // never a sum, never the model-removed app row. A run that sent no
        // 2nd message carries skipped rows → no point (a gap), never a zero.
        return historyRuns.map((run) => {
          const apiRows = run.rows.filter((x) => LATER_CHAT.includes(x.component));
          const e2eRow = mergeApiRow(apiRows.filter((x) => x.component === "later-chat-e2e"));
          if (e2eRow && typeof e2eRow.durationMs === "number") {
            const appRow = apiRows.find((x) => x.component === "later-chat-app");
            return { component: "后续对话整窗", durationMs: e2eRow.durationMs, budget: e2eRow.budget, verdict: e2eRow.verdict, modelNames: appRow?.modelNames };
          }
          return null;
        });
      }
      // [SD-PERF] 7th metric (prompt-size): the big row is its own single
      // point (chars = system + history + tools) — not a sum of the three
      // part rows (they add up to it, but a run with only the big row is still
      // a point). Unit is chars; no budget line (phase 1 observation only).
      if (c.id === "prompt-size") return trendRowFor(historyRuns, "prompt-size", "");
      return null;
    })();
    let metricCurveHtml = "";
    // F65: ① and ② hold exactly one row, so the card-top metric curve and the
    // expandable row detail drew the identical series — measured, the ② card
    // carried 2 bigcharts of one line. The duplicate is removed at the ROW
    // side (see rowChartDuplicatesMetricCurve above), not here: the card-top
    // curve is the one the reader sees without opening a fold, so it stays on
    // every card. ③④⑤ keep both — their card-top curve is the one span the
    // owner times while the rows below are that launch's components, a
    // different view.
    if (metricSeries) {
      const latestM = latestMeasured(metricSeries);
      if (latestM) {
        const isLaunch = c.id.startsWith("session-");
        const isWindow = c.id === "first-chat";
        const isLater = c.id === "later-chat";
        // [SD-PERF-⑤] The curve's label says which model answered, for the same
        // reason the card headline does: a reader who only sees the chart must
        // not take a mock-backed 软件自身耗时 for a real-model one.
        const chatModelKind = (() => {
          if (isLater) {
            const laterNames = latestM.row.modelNames ?? c.rows.find((r) => r.component === "later-chat-app")?.modelNames ?? [];
            return laterNames.length === 0 ? "" : laterNames.every((n) => /mock/i.test(n)) ? " · mock 模型（打桩）" : " · 真实模型";
          }
          const names = c.accounting?.modelNames ?? [];
          if (c.id !== "first-chat" || names.length === 0) return "";
          return names.every((n) => /mock/i.test(n)) ? " · mock 模型（打桩）" : " · 真实模型";
        })();
        const metricLabel = c.id === "size"
          ? "installer（包总大小）"
          : c.id === "install" ? `${c.rows[0]?.component ?? "install"}（总时长）`
            : c.id === "prompt-size" ? "prompt-size（首对话首轮请求发出前字符数 = system + history + tools）"
            : isWindow ? `首对话整窗（含模型往返${chatModelKind}）`
              : isLater ? `后续对话整窗（含模型往返${chatModelKind}）`
                : c.id === "session-first" ? "用户感知耗时（「正在准备工作环境」→「选择一个模型提供方」）"
                  : "用户感知耗时（「正在准备工作环境」→ 对话界面）";
        const semHint = isWindow
          ? "点 = 首对话整窗实测（run-enqueue-enter → first-chat-run-end-mark，含模型往返；非各段求和——各段互相重叠，不可相加）· 点色 = 该轮最差判定 · 虚线 = 窗口预算 · 小指标曲线折叠在下方"
          : c.id === "prompt-size"
            ? "点 = 首对话首轮任务请求发出前提示词字符数（system + history + tools）· 仅 hyperbot 后端 · 一期仅观测、无数值线与基线 · 分项曲线折叠在下方"
            : isLater
            ? "点 = 后续对话整窗实测（run-enqueue-enter → first-chat-run-end-mark，含模型往返；同一会话第 2 条起）· 点色 = 该轮最差判定 · 多条后续对话取最差"
            : isLaunch
              ? "点 = 人工掐秒表量的那一段（单行实测，非各组件求和——组件互相重叠，相加会重复计算）· 点色 = 该行判定 · 虚线 = 该行预算 · 窗口内组件折叠在下方"
              : "点 = 主组件行 · 点色 = 当次判定 · 虚线 = 预算 · 组件明细折叠在下方";
        const metricBig = bigChartSvg(metricSeries, {
          budget: latestM.row.budget,
          noteOffScaleBudget: true,
          unit: c.unit,
          color: c.unit === "MB" ? "#8b5cf6" : "#0ea5e9",
          runLabels: historyRuns.map((h) => h.label),
          runTitles: historyRuns.map((h) => h.title || h.label),
          label: `${c.title} · 指标曲线 ${metricLabel}，${historyRuns.length === 1 ? "本次测量（1 个数据点）" : `跨 ${historyRuns.length} 个 run`}`,
        });
        if (metricBig) {
          metricCurveHtml = `<div class="metric-curve">
  <div class="metric-curve-head"><span class="m-label">指标曲线 · ${esc(metricLabel)}</span><span class="hint">${esc(semHint)}</span></div>
  ${metricBig}
</div>`;
        }
      }
    }
    // 趋势卡形态（三层）：整卡 <details> 可折叠（默认展开——曲线是主诉
    // 求）→ 卡顶常驻「指标曲线」大图 → 「组件明细」嵌套 <details> 默认
    // 折叠，展开后每行 sparkline 可点击放大该组件的大曲线（坐标轴 +
    // 逐点数值 + run 标签）。行级大图默认隐藏，由报告尾部一段内联脚本
    // 做事件委托切换；零依赖，报告仍是单文件离线文档。
    const rowsFoldHtml = body.length > 0
      ? `<details class="trend-rows">
    <summary><span>组件明细（${body.length} 个 · 点行展开大图）</span><span class="chev" aria-hidden="true">▸</span></summary>
    <table class="trend-table">
      <thead><tr><th>组件</th><th>曲线（每点=一次 run · 预算=虚线）</th><th>最新值</th><th>环比</th></tr></thead>
      <tbody>${body.join("")}${detailRows.join("")}</tbody>
    </table>
  </details>`
      : "";
    // A placeholder card carries NO points — saying "本次测量（1 个数据点：当前）"
    // over an absent sample would be the same false claim the placeholder
    // exists to avoid (the reader would look for a point that is not drawn).
    const cardHeaderLabel = promptSizeNotRunHtml && !metricCurveHtml && body.length === 0
      ? `未运行（${historyRuns.length} 个 run 均无 ⑦ 采样）`
      : headerLabel;
    parts.push(`<details class="card trend" open>
  <summary><span class="title">${esc(c.title)} · ${esc(cardHeaderLabel)}</span>${verdictBadge(c.worst)}${cardBackendTag}<span class="chev" aria-hidden="true">▾</span></summary>
  ${chatExemptHtml}
  ${passFailHtml}
  ${promptSizeNotRunHtml}
  ${promptSizeGapNoteHtml}
  ${metricCurveHtml}
  ${rowsFoldHtml}
</details>`);
    seq++;
  }
  if (parts.length === 0 && !chatExemptAnywhere) {
    return `<p class="hint" style="margin:4px 0 12px">历史趋势：找到了 ${historyRuns.length} 个历史 run，但无可曲线化的时长数据。</p>`;
  }
  return `${machineNote}${parts.join("\n")}`;
}

// collapsible evidence logs
const logsHtml = logFiles.length
  ? logFiles.map((l) => `<details class="log"><summary>${esc(l.name)}</summary><pre>${esc(l.text)}</pre></details>`).join("\n")
  : "<p class='hint'>（本次运行未落盘日志文件）</p>";

// smoke paths info line
const smokeInfo = smokePaths && !smokePaths.parseError
  ? `smoke 交接：appCopy=<code>${esc(smokePaths.appCopy || "")}</code> dataDir=<code>${esc(smokePaths.dataDir || "")}</code>`
  : "";

// CI system overview (static text — the design, not this run's data)
const ciOverview = `
<section class="card wide">
  <header><span class="title">CI 体系总览（七指标 × 两层判定 × 两连击）</span></header>
  <table>
    <thead><tr><th>指标</th><th>门禁</th><th>数据源</th><th>hang 线（绝对）</th><th>regression 线（基线×1.4）</th></tr></thead>
    <tbody>
      <tr><td>① 安装包大小</td><td>perf-1-installer-size.mjs</td><td>DMG stat + version.json piecesMB</td><td>830MB（installer）</td><td>776MB</td></tr>
      <tr><td>② 安装时长</td><td>perf-2-install-duration-mac.sh / -win.ps1</td><td>ditto 计时 / 向导计时（默认）</td><td>180s</td><td>60.2s</td></tr>
      <tr><td>③ 首次初始化</td><td>perf-gate.mjs（smoke round 0 向导轮）</td><td>shell.log 时间线（窗口内 5 个组件 + 大数字行 wizard-ui-ready）</td><td>per-component（见明细）</td><td>per-component</td></tr>
      <tr><td>④ 热启动</td><td>perf-gate.mjs（smoke 末轮 warm 会话）</td><td>同一日志的 warm 会话（窗口内 5 个组件 + 大数字行 ui-ready）</td><td>per-component</td><td>per-component</td></tr>
      <tr><td>⑤ 首对话</td><td>perf-gate.mjs（api 域 10 项）</td><td>api.log [api] sd-perf 打点</td><td>per-component</td><td>per-component</td></tr>
      <tr><td>⑥ 卸载残留</td><td>perf-6-uninstall-residue-mac.sh / -win.ps1</td><td>进程/端口/数据足迹三扫描</td><td>存在即 fail</td><td>—</td></tr>
      <tr><td>⑦ 提示词数量</td><td>perf-gate.mjs / perf-api-gate.mjs（追加落盘 perf-7-prompt-size-&lt;plat&gt;.json）</td><td>api.log [api] sd-perf component=prompt-size phase=mark chars=…（仅 hyperbot 后端首轮任务请求）</td><td>—（一期仅观测，无数值线，不影响退出码）</td><td>—（行随 perf-history 链积累趋势历史，但恒为 observed，不触发两连击）</td></tr>
    </tbody>
  </table>
  <p class="hint">两层判定：hang = 绝对线，单次超即红；regression = 基线×1.4，首跑 warn、两连击才 fail（CI 查上一 run 的 perf-metrics artifact 判连击）。判定日志随 run 落盘，perf-history-*.json 链随 artifact 传递。⑦ 提示词数量一期只观测：判定恒为观测中，无 hang 线、无基线、不影响门禁退出码；其行仍进 perf-history 链以积累趋势曲线，但不可能构成 regression，因而不会触发两连击。</p>
</section>`;

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ScienceDiscovery 性能七指标报告</title>
<style>
  :root {
    color-scheme: light;
  }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif;
    margin: 0; padding: 24px;
    background: #f8fafc; color: #0f172a;
    line-height: 1.6;
  }
  .wrap { max-width: 1100px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #64748b; font-size: 13px; margin-bottom: 20px; }
  .overall {
    display: flex; align-items: center; gap: 12px;
    border: 1px solid ${overallColor}55; background: ${overallColor}0d;
    border-radius: 10px; padding: 14px 18px; margin-bottom: 20px;
  }
  .overall .dot { width: 12px; height: 12px; border-radius: 50%; background: ${overallColor}; }
  .overall .label { font-weight: 600; color: ${overallColor}; }
  .overall .meta { margin-left: auto; color: #64748b; font-size: 13px; }
  /* [SD-PERF] G7 backend badge: the header pill says which backend this run
     measured; the .be-tag is its smaller per-card copy. Purple = "new in this
     plan" (Hyperbot-only rows), the same hue as the row dot .newdot. */
  .be-badge { display: inline-block; vertical-align: 3px; margin-left: 8px; padding: 1px 9px;
              border-radius: 999px; font-size: 12px; font-weight: 500; white-space: nowrap;
              color: #5b21b6; background: #f5f3ff; border: 1px solid #c4b5fd; }
  .be-tag { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11px;
            font-weight: 500; white-space: nowrap; color: #5b21b6; background: #f5f3ff;
            border: 1px solid #ddd6fe; }
  .be-tag b { font-weight: 600; }
  .newdot { display: inline-block; width: 6px; height: 6px; border-radius: 50%;
            background: #7c3aed; margin-right: 4px; vertical-align: 1px; }
  .new-tag { color: #7c3aed; font-size: 11px; font-weight: 600; margin-right: 3px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(480px, 1fr)); gap: 16px; }
  @media (max-width: 1000px) { .grid { grid-template-columns: 1fr; } }
  .card {
    background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px;
    padding: 16px 18px; break-inside: avoid;
  }
  .card.wide { grid-column: 1 / -1; }
  .card header { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
  .card .title { font-weight: 600; font-size: 15px; }
  .card .hint { color: #64748b; font-size: 12px; margin: 4px 0 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  /* One-line derivation under a card's title. Prose, not the mono .hint class:
     .hint carries file names and paths, and a sentence set in monospace at
     12px is harder to read than the table it is explaining.
     (No backticks in this comment: the whole stylesheet is one template
     literal, so a backtick here would close it.) */
  .card .derive { color: #0f172a; font-size: 13px; margin: 2px 0 8px; }
  /* ③④'s headline: the ONE span the owner hand-times, stated big. The
     components below are a breakdown the reader opens, not the first thing
     they see — the owner's complaint was that a wall of them sat under a
     headline that was itself the wrong number. (Same backtick rule as above.) */
  .span-headline { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px;
                  margin: 2px 0 10px; }
  .span-headline .span-label { color: #64748b; font-size: 12px; }
  .span-headline .span-value { font-size: 26px; font-weight: 700; color: #0f172a;
                               font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .span-headline .span-what { color: #475569; font-size: 12px; flex-basis: 100%; }
  /* [SD-PERF-⑤] Which model answered ⑤ — mock or real — worn as a tag beside
     the big number so it is read WITH the number, never discovered below it. */
  .model-kind { font-size: 12px; font-weight: 600; padding: 1px 8px; border-radius: 999px; white-space: nowrap; }
  .model-kind.kind-mock { color: #92400e; background: #fef3c7; border: 1px solid #f59e0b; }
  .model-kind.kind-real { color: #166534; background: #dcfce7; border: 1px solid #22c55e; }
  .model-kind.kind-unknown { color: #475569; background: #f1f5f9; border: 1px solid #94a3b8; }
  /* The banner's one-line answer to "which model answered ⑤" — mock and real
     read differently at a glance, so the mock note wears amber. */
  .model-note { margin: -10px 0 20px; font-size: 13px; color: #475569; }
  .model-note b { color: #92400e; }
  details.comp-fold { border: 1px solid #e2e8f0; border-radius: 6px; overflow: hidden; }
  details.comp-fold > summary { list-style: none; cursor: pointer; display: flex; align-items: center;
                                gap: 10px; padding: 8px 12px; user-select: none;
                                color: #475569; font-size: 12px; background: #f8fafc; }
  details.comp-fold > summary::-webkit-details-marker { display: none; }
  details.comp-fold > summary .chev { color: #64748b; font-size: 11px; margin-left: auto;
                                      transition: transform 0.15s ease; }
  details.comp-fold[open] > summary { border-bottom: 1px solid #e2e8f0; }
  details.comp-fold[open] > summary .chev { transform: rotate(90deg); }
  details.comp-fold > table { margin: 0; width: 100%; }
  .gloss-group th { text-align: left; font-weight: 600; font-size: 12px; color: #334155; background: #f1f5f9; padding: 6px 10px; border-top: 2px solid #cbd5e1; }
  /* The top-of-report explainer. It sits OUTSIDE the .grid class on purpose: the
     grid is two columns of equal cards, and a four-column table forced into one
     of them would be unreadable. (Same backtick rule as above.) */
  details.card.glossary { padding: 0; overflow: hidden; margin: 0 0 20px; }
  details.card.glossary > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px;
                                    padding: 14px 18px; user-select: none; }
  details.card.glossary > summary::-webkit-details-marker { display: none; }
  details.card.glossary > summary .chev { color: #64748b; font-size: 12px; margin-left: auto; transition: transform .15s ease; }
  details.card.glossary:not([open]) > summary .chev { transform: rotate(-90deg); }
  .glossary-lead { margin: 0 18px 10px; font-size: 13px; color: #0f172a; }
  .glossary-table { margin: 0 18px 16px; width: auto; }
  .glossary-table th[scope=row] { color: #0f172a; font-weight: 600; font-size: 13px; white-space: nowrap; }
  .glossary-table td { font-size: 13px; max-width: 320px; }
  .glossary-table td.trap { color: #64748b; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
  th { color: #64748b; font-weight: 500; font-size: 12px; }
  td.note { color: #64748b; font-size: 12px; }
  td code, p code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: #f1f5f9; padding: 1px 4px; border-radius: 3px; }
  .badge {
    display: inline-block; padding: 1px 10px; border-radius: 999px;
    font-size: 12px; font-weight: 500; white-space: nowrap;
  }
  .trend-table td svg.spark { display: block; width: 300px; height: 44px; }
  .trend-table td { vertical-align: middle; }
  .trend-table td.num { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; white-space: nowrap; }
  .delta-up { color: #dc2626; font-weight: 500; }
  .delta-down { color: #16a34a; font-weight: 500; }
  /* ⑤ accounting: where the big metric comes from, and why the column is not a sum */
  .acct { margin-top: 14px; padding-top: 12px; border-top: 1px dashed #cbd5e1; }
  .acct h4 { font-size: 13px; font-weight: 600; margin: 12px 0 6px; color: #0f172a; }
  .acct h4:first-child { margin-top: 0; }
  .acct-lead { font-size: 12px; color: #475569; margin: 0 0 8px; line-height: 1.7; }
  .acct-table { margin-bottom: 10px; }
  .acct-table tr.gap-row td { color: #94a3b8; }
  .acct-table tr.gap-row td.num { color: #94a3b8; }
  .acct-table tr.sum-row td { background: #f8fafc; border-top: 2px solid #cbd5e1; }
  .acct-warn {
    font-size: 12px; margin: 8px 0 0; padding: 8px 10px; line-height: 1.7;
    background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; color: #92400e;
  }
  /* the gloss under each component name: what the span is taken between */
  .row-gloss { font-size: 11px; color: #64748b; line-height: 1.5; margin-top: 2px; }
  .row-gloss::before { content: "↳ "; color: #cbd5e1; }
  /* the glossary fold: every component name, with the events its span brackets */
  details.card.gloss { padding: 0; overflow: hidden; }
  details.card.gloss > summary {
    list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px;
    padding: 14px 18px; user-select: none;
  }
  details.card.gloss > summary::-webkit-details-marker { display: none; }
  details.card.gloss > summary .chev { color: #64748b; font-size: 12px; margin-left: auto; transition: transform 0.15s ease; }
  details.card.gloss:not([open]) > summary .chev { transform: rotate(-90deg); }
  details.card.gloss > .hint { margin: 0 18px 8px; }
  details.card.gloss > table { margin: 0 18px 14px; width: auto; }
  /* collapsible trend cards + expandable row detail charts */
  details.card.trend { padding: 0; overflow: hidden; }
  details.card.trend > summary {
    list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px;
    padding: 14px 18px 8px; user-select: none;
  }
  details.card.trend > summary::-webkit-details-marker { display: none; }
  details.card.trend > summary .title { font-weight: 600; font-size: 15px; }
  details.card.trend > summary .chev { color: #64748b; font-size: 12px; margin-left: auto; transition: transform 0.15s ease; }
  details.card.trend:not([open]) > summary .chev { transform: rotate(-90deg); }
  details.card.trend .trend-table { margin: 0 18px 14px; }
  /* the ⑤ no-chat placeholder: honest absence, never a silent vanish */
  .chat-exempt {
    margin: 2px 18px 10px; padding: 10px 12px; display: flex; gap: 10px; align-items: flex-start;
    background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px;
  }
  .chat-exempt .exempt-badge {
    flex: none; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 500;
    background: #fef3c7; color: #92400e; border: 1px solid #fde68a;
  }
  .chat-exempt .hint { margin: 0; }
  /* ⑦ not-run placeholder: same honest-absence treatment as ⑤'s */
  .not-run-strip {
    margin: 2px 18px 10px; padding: 10px 12px; display: flex; gap: 10px; align-items: flex-start;
    background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px;
  }
  .not-run-strip .exempt-badge {
    flex: none; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 500;
    background: #fef3c7; color: #92400e; border: 1px solid #fde68a;
  }
  .not-run-strip .hint { margin: 0; }
  /* ⑤ skipped rows stay visible with their reason; model-call rows tag their cost */
  tr.trend-row.skipped-row td { color: #94a3b8; }
  tr.trend-row.skipped-row .skip-note { font-size: 11px; color: #92400e; background: #fef3c7; border: 1px solid #fde68a; border-radius: 4px; padding: 1px 6px; white-space: nowrap; }
  .model-tag { font-size: 11px; color: #1d4ed8; background: #dbeafe; border: 1px solid #bfdbfe; border-radius: 4px; padding: 1px 6px; margin-left: 6px; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  /* the metric-level curve: always visible at the card top */
  .metric-curve { margin: 2px 18px 10px; padding: 10px 12px 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; }
  .metric-curve-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 6px; flex-wrap: wrap; }
  .metric-curve-head .m-label { font-weight: 600; font-size: 13px; color: #0f172a; }
  .metric-curve-head .hint { font-size: 11px; }
  /* the nested component details: folded by default */
  details.trend-rows { margin: 0 18px 14px; border: 1px solid #e2e8f0; border-radius: 6px; overflow: hidden; }
  details.trend-rows > summary {
    list-style: none; cursor: pointer; display: flex; align-items: center; gap: 8px;
    padding: 9px 12px; background: #f8fafc; font-size: 13px; font-weight: 500; color: #334155; user-select: none;
  }
  details.trend-rows > summary::-webkit-details-marker { display: none; }
  details.trend-rows > summary .chev { color: #64748b; font-size: 11px; margin-left: auto; transition: transform 0.15s ease; }
  details.trend-rows[open] > summary .chev { transform: rotate(90deg); }
  details.trend-rows[open] > summary { border-bottom: 1px solid #e2e8f0; }
  details.trend-rows .trend-table { margin: 0; }
  tr.trend-row[data-t] { cursor: pointer; }
  tr.trend-row[data-t]:hover { background: #f1f5f9; }
  tr.trend-row[data-t] td svg.spark { cursor: pointer; }
  /* F67: the expanded state lives on the button now, so the row tint follows
     the button's aria-expanded instead of the row's own (a <tr> cannot
     express expanded/collapsed). :has is supported by every engine this
     offline report is opened in; the button itself keeps its own state
     visible through the chevron rotation below, so a browser without :has
     loses the tint but not the affordance. */
  tr.trend-row:has(button.row-chev[aria-expanded="true"]) { background: #f1f5f9; }
  /* F67: focus ring belongs to the button — the row is no longer a focus
     stop, so it must not draw a ring it can never receive. The button sits
     inside a cell, so outline-offset is positive to keep the ring off the
     chevron glyph. */
  button.row-chev:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; border-radius: 3px; }
  button.row-chev {
    background: none; border: 0; padding: 0 2px; line-height: 1; cursor: pointer;
    font: inherit; color: #64748b; font-size: 11px; margin-left: 4px;
    display: inline-block; transition: transform 0.15s ease;
  }
  button.row-chev[aria-expanded="true"] { transform: rotate(90deg); }
  .chev.row-chev { color: #64748b; font-size: 11px; margin-left: 4px; display: inline-block; transition: transform 0.15s ease; }
  tr.trend-detail > td { padding: 10px 12px 14px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; }
  svg.bigchart { display: block; width: 100%; max-width: 640px; height: auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px; }
  svg.bigchart text.tick { font-size: 10px; fill: #64748b; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  svg.bigchart text.val { fill: #0f172a; font-weight: 600; }
  details.log {
    background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px;
    margin-top: 8px; padding: 10px 14px;
  }
  details.log summary { cursor: pointer; font-weight: 500; font-size: 13px; color: #334155; }
  details.log pre {
    overflow: auto; max-height: 420px; font-size: 11px; line-height: 1.45;
    background: #f8fafc; border-radius: 6px; padding: 10px; margin: 8px 0 0;
    white-space: pre-wrap; word-break: break-all;
  }
  /* ⑥'s pass/fail strip: no duration exists, so the card shows verdicts */
  .pf-strip { margin: 2px 18px 10px; padding: 10px 12px 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; }
  .pf-strip .m-label { font-weight: 600; font-size: 13px; color: #0f172a; margin-bottom: 6px; }
  .pf-list { list-style: none; display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0; padding: 0; }
  .pf-list li { display: flex; align-items: baseline; gap: 5px; font-size: 12px; }
  .pf-list .tick-lbl { color: #64748b; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .pf-list .pf { font-weight: 600; }
  .section-title { font-size: 15px; font-weight: 600; margin: 28px 0 10px; color: #0f172a; }
  /* [SD-PERF] G7: two-block structure — the numbered title carries the owner's
     wording, the kicker keeps the long-standing section names as anchors. */
  .section-sub { font-weight: 400; font-size: 11.5px; color: #64748b; }
  .section-kicker { font-size: 12px; color: #64748b; margin: -4px 0 10px; }
  /* [SD-PERF] G7: the 起止打点 cell — real event names in monospace; wraps
     rather than forcing the table wider than the card. */
  td.span-cell { font-size: 12px; color: #334155; word-break: break-word; }
  td.span-cell code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; background: #f1f5f9; padding: 1px 4px; border-radius: 3px; }
  .smoke-info { font-size: 12px; color: #64748b; margin: 8px 0 16px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
  footer { margin-top: 28px; color: #94a3b8; font-size: 11px; text-align: center; }
</style>
</head>
<body>
<div class="wrap">
  <h1>ScienceDiscovery 桌面端性能七指标报告 <span class="be-badge">后端 ${esc(backendLabel)}${backendInfo.fixture ? ` · fixture ${esc(backendInfo.fixture)}` : ""}</span></h1>
  <p class="sub">机器 ${esc(machine)} · 生成于 ${esc(generatedAt)} · 报告目录 ${esc(jsonDir)}${backendInfo.backend ? ` · 后端 ${esc(backendLabel)}（${esc(backendSource)}）` : ""}${backendInfo.fixture ? ` · fixture ${esc(backendInfo.fixture)}` : ""}</p>

  <div class="overall">
    <span class="dot"></span>
    <span class="label">${esc(overallLabel)}</span>
    <span class="be-tag" title="本次测量的后端（${esc(backendSource)}）">后端 <b>${esc(backendLabel)}</b>${backendInfo.fixture ? ` · fixture <b>${esc(backendInfo.fixture)}</b>` : ""}</span>
    <span class="meta">${esc(overallMeta)}</span>
  </div>
${firstChatModelNote ? `  <p class="model-note">⑤ 首对话本次使用 <b>${esc(firstChatModelNote)}</b></p>` : ""}

  ${glossaryHtml(esc)}

  <div class="section-title">一、大指标曲线图 <span class="section-sub">（点击卡片展开 / 收起该指标下的小指标曲线）</span></div>
  <div class="section-kicker">大指标曲线 · 历史趋势曲线（每个数据点 = 一次 run；虚线 = 预算 / 基线）</div>
  ${trendSectionHtml()}

  <div class="section-title">二、当前测试表格 <span class="section-sub">（先大指标，再小指标；大指标行在前，小指标缩进跟随；“起止打点”为真实日志事件口径，“备注”说明怎么算出来）</span></div>
  <div class="section-kicker">当前测试 · 七指标卡片</div>
  <div class="grid">
${cardsHtml}
  </div>

  <div class="section-title">指标释义</div>
  <div class="grid">
${componentGlossaryHtml()}
  </div>

  <div class="section-title">CI 体系总览</div>
  <div class="grid">
${ciOverview}
  </div>

  <div class="section-title">判定日志（证据）</div>
  ${smokeInfo ? `<p class="smoke-info">${smokeInfo}</p>` : ""}
  ${logsHtml}

  <footer>perf-report-html.mjs · 单文件离线报告 · 判定颜色语义与项目 CI 一致</footer>
</div>
<script>
(function () {
  "use strict";
  // trend rows: click to toggle the row's big-chart detail row. Event
  // delegation on the container — one listener, no per-row wiring. The
  // detail row's id mirrors the body row's data-t (d-<seq>-<ri>).
  //
  // F67: the expander is a real <button>, so Enter and Space arrive as a
  // click (no keydown handler needed any more) and focus rings are the
  // browser's own. aria-expanded lives on the button, not the row — a row
  // cannot express expanded/collapsed.
  function toggleRow(tr, btn) {
    var id = "d-" + tr.getAttribute("data-t");
    var detail = document.getElementById(id);
    if (!detail) return; // row has no expandable chart
    var open = detail.hasAttribute("hidden");
    if (open) {
      detail.removeAttribute("hidden");
      if (btn) btn.setAttribute("aria-expanded", "true");
    } else {
      detail.setAttribute("hidden", "");
      if (btn) btn.setAttribute("aria-expanded", "false");
    }
  }
  document.addEventListener("click", function (ev) {
    // A click anywhere on the row still toggles (the whole row reads as the
    // affordance); a click on the button is the keyboard- and screen-reader-
    // reachable path and toggles exactly once, since it is the same event.
    var tr = ev.target.closest ? ev.target.closest("tr.trend-row[data-t]") : null;
    if (!tr) return;
    toggleRow(tr, tr.querySelector("button.row-chev"));
  });
})();
</script>
</body>
</html>
`;

// --- write ---------------------------------------------------------------------------
outPath = outPath || join(jsonDir, "win安装包性能报告.html");
try {
  writeFileSync(outPath, html);
} catch (e) {
  console.error(`perf-report-html: write failed: ${e.message}`);
  process.exit(2);
}
console.log(`perf-report-html: ${outPath} (${(Buffer.byteLength(html) / 1024).toFixed(1)}KB, ${cards.length} cards, ${logFiles.length} logs, ${hasRealHistory ? `trend ${historyRuns.length} runs` : "trend none"})`);
