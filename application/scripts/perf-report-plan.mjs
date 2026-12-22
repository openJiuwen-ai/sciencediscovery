#!/usr/bin/env node
// perf-report-plan: the plan-layout performance report (the DEFAULT report of
// the one-click chains). It renders a run dir into the two-block layout the
// owner's plan specifies (materials/hyperbot-perf-guard-plan.html §7):
//   1) big-metric curve cards ①②③④⑤ + ⑤b (click a card to expand its small-metric curves)
//   2) one ledger table split by big metric (big row first, small rows indented below)
// ⑥ 卸载残留 is a pass/fail sweep, not a performance metric (owner decision
// 2026-12-17), so it is deliberately absent from this report.
//
// It reads the SAME gate JSONs as perf-report-html.mjs (the detailed report,
// still produced alongside as *-详细版.html) through the shared
// perf-metrics-files reader, so a run dir from Windows, macOS or Linux all
// load — the platform suffix on the file names is resolved, never assumed.
// Nothing is invented: a value the run did not measure renders as — with its
// real verdict / missing note.
//
// Owner rules this file implements (each one came from a review):
//   · 「报告没有根据样板来」        -> the §7 layout, literally
//   · 「如果是mock需要标注出来 避免误解」 -> ⑤ / ⑤b always state mock / real model
//
// Usage: node scripts/perf-report-plan.mjs <json-dir> [--out <path>]
//
// 2026-12-17 rework (owner: 「报告没有根据样板来」):
//   · cards follow the §7 mockup literally — a multi-sample polyline per big
//     metric, with the budget / regression / hang line drawn when it is in
//     range, instead of the single-dot sketch the first draft used;
//   · the top badge reads 「七指标：X 通过 · Y 观测中 · Z 挂死 · W 回归」;
//   · every row without a measured baseline (the Hyperbot-specific rows and the
//     three UI-window metrics) is 观测中 with 「待定线（hang N s）」, exactly as
//     the mockup shows — a hang-layer-only pass is NOT reported as 通过;
//   · curve samples come from the previous runs (sibling run directories
//     locally, or the CI history chain), so n grows as runs are collected.
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { readMetricDoc, readSessionsView, isChatRow } from "./lib/perf-metrics-files.mjs";
// [SD-PERF-小指标] The small metrics listed under each big one come from the
// SAME table the detailed report reads (owner's rule 2026-12-19: only rows
// whose two events both fall inside the big metric's window). This report
// used to keep its own lists — ten rows for ③④ including warmup-done, whose
// end lies past the window, and eleven for ⑤ including the nested segments
// and the computed app-time row — so the two reports disagreed about what a
// big number was made of.
import { submetricsOf } from "./lib/perf-submetrics.mjs";

const argv = process.argv.slice(2);
const positional = [];
let outPath = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--out") { outPath = resolve(argv[++i]); }
  else positional.push(argv[i]);
}
const dir = resolve(positional[0] || ".");
if (!existsSync(dir)) {
  console.error(`perf-report-plan: dir not found: ${dir}`);
  process.exit(2);
}

// Platform-neutral read: readMetricDoc resolves <id> to whichever of
// perf-<id>-{win,mac,linux}.json (or the legacy name) the dir actually holds.
// A corrupt file yields a doc with `parseError`; it is kept (not null) so the
// report can say the gate output was unreadable instead of silently "未运行".
const docOf = (id) => readMetricDoc(dir, id)?.doc ?? null;
const size = docOf("1-installer-size");
const inst = docOf("2-install-duration");
const smoke = docOf("6-residue-scan-targets");
// [SD-PERF] 7th metric (prompt-size): observation-only character count,
// hyperbot backend only. No legacy name; may legitimately be absent (a
// jiuwenswarm run or an older package writes no file) → card reads 未采到.
const promptSize = docOf("7-prompt-size");

// ③④⑤ come through the ONE normaliser the other renderers use. The raw docs
// have three shapes — desktop gates write flat `rows`, Linux's api-only gate
// writes the D3 `sessions[]` array, and an older run left one legacy
// `sessions.json` holding all three metrics — and reading only `doc.rows`
// rendered the second and third as empty cards: a Linux run with nine judged
// rows read as 未运行. `readSessionsView` already folds all three into the
// session-array view, so the cards below select from that instead.
const view = readSessionsView(dir);
const viewDoc = view.doc;
// `cold` / `warm` keep their names because later code reads the document-level
// fields (`budgetSource`, `machine`, …) off the same object. Each is the session
// of its kind from the normalised view, with the view's document fields on it.
const sessionOf = (kind) => (viewDoc?.sessions ?? []).find((s) => s?.kind === kind) ?? null;
const withDocFields = (session) => (session ? { ...viewDoc, ...session } : null);
const cold = withDocFields(sessionOf("first"));
const warm = withDocFields(sessionOf("warm"));
const viewParseError = view.parseError ?? viewDoc?.parseError ?? null;

// ⑤'s rows sit in the SAME `first` session as ③'s (the view files them by
// session kind, and the chat gate stamps its rows `first`), so the kind alone
// cannot tell a chat row from a cold-start one. They are told apart by the
// document they came from: the rows are read straight from ⑤'s own file, in
// either shape it is written — flat `rows` (desktop gates) or the D3
// `sessions[]` array (Linux's api-only gate). This is the same fallback
// readSessionsView applies to that file; done here so the chat rows stay
// attributable to their metric.
const chatDoc = docOf("5-first-chat");
// A D3 session's ordinal, for launch selection: the sessions of a D3 doc are
// separate chat windows (perf-api-gate.mjs slices one per run-enqueue-enter)
// and more than one can carry the `first` kind, so the kind alone cannot tell
// them apart once flattened. Each row keeps its session's position in
// `sessionIndex` unless the row already has one, which makes the windows
// distinguishable to selectChatRows exactly as a desktop doc's launches are.
const chatRowsOfDoc = (doc) => {
  if (!doc) return [];
  if (Array.isArray(doc.rows)) return doc.rows;
  return (Array.isArray(doc.sessions) ? doc.sessions : [])
    .flatMap((s, i) => (s?.rows ?? []).map((r) => ({ sessionKind: r.sessionKind ?? s?.kind, ...(r.sessionIndex === undefined ? { sessionIndex: i } : {}), ...r })));
};
// The ledger (firstChat) sits on the doc for a desktop gate and on EACH
// session for the D3 `sessions[]` shape (perf-api-gate.mjs writes one per chat
// window). Reading only the top-level field lost it on Linux: no partition
// note, a null residual, and — worst — no model names, so a mock-backed chat
// lost its mock label.
//
// WHICH session's ledger: the ANSWERED one. `complete` only says the window's
// partition closed (its marks are all present); it says nothing about whether
// the run produced an answer — `answered` does, and a cancelled run can close
// its partition with `complete: true, answered: false` and no model calls. A
// doc can hold such a window before the one that answered, and picking the
// first complete ledger took the cancelled window's: its residual, and no
// model names, so the mock label vanished. Order of preference: complete and
// answered, then answered, then complete, then the first present.
const chatLedgerOf = (doc) => {
  if (!doc) return null;
  if (doc.firstChat && typeof doc.firstChat === "object") return doc.firstChat;
  const ledgers = (Array.isArray(doc.sessions) ? doc.sessions : [])
    .map((s) => s?.firstChat).filter((l) => l && typeof l === "object");
  return ledgers.find((l) => l.complete === true && l.answered === true)
    ?? ledgers.find((l) => l.answered === true)
    ?? ledgers.find((l) => l.complete === true)
    ?? ledgers[0] ?? null;
};
const chat = chatDoc
  ? { ...chatDoc, rows: chatRowsOfDoc(chatDoc), ...(chatDoc.firstChat ? {} : { firstChat: chatLedgerOf(chatDoc) }) }
  : null;

// ②'s document is not part of the session view (the view reassembles ③④⑤
// only), but it has the same two shapes: a flat `rows` list from the desktop
// install gates, or a `sessions[]` array. Take the rows wherever they are.
const instRowsOf = (doc) => {
  if (!doc) return [];
  if (Array.isArray(doc.rows)) return doc.rows;
  return (Array.isArray(doc.sessions) ? doc.sessions : []).flatMap((s) => s?.rows ?? []);
};

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function fmtMs(ms) {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round((ms / 1000) * 100) / 100;
  return `${Number.isInteger(s) ? s : s.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")} s`;
}
const fmtMB = (mb) => (mb === null || mb === undefined ? "—" : `${Math.round(mb * 10) / 10} MB`);
// [SD-PERF] 7th metric: prompt characters, same unit spelling as the detailed
// report's fmtChars ("N chars") so the two reports print one format.
const fmtChars = (n) => (n === null || n === undefined ? "—" : `${Math.round(n)} chars`);
const fmtVal = (row) => (row.value === null || row.value === undefined ? "—" : row.unit === "MB" ? fmtMB(row.value) : row.unit === "chars" ? fmtChars(row.value) : fmtMs(row.value));
// Budget column, in the §7 mockup's own two spellings and no others:
//   a row with a measured baseline → 「≤ N（基线 × 1.4）」
//   a row with no baseline yet    → 「待定线（hang N s）」
//   a size row                    → 「≤ N MB」
// The gate's `budget` field holds the regression line only for a `regression`
// row and the hang line for every other row, so the regression line of a
// PASSED row with a baseline is re-derived in mkRow (`regressionLine`) from
// the budget file the gate used. A null budget or a no-baseline line means
// the row is hang-layer-only.
function fmtBudget(row) {
  if (row.budgetText !== undefined) return row.budgetText;
  const b = row.budget;
  if (b === null || b === undefined) return "—";
  if (row.unit === "MB") return `≤ ${Math.round(b)} MB`;
  if (disp(row).cls === "obs") return `待定线（hang ${Math.round(b / 1000)} s）`;
  // A skipped row was not measured: no value, so no line applies to it.
  if (row.verdict === "skipped" || row.verdict === "not-captured") return "—";
  if (row.verdict === "regression") {
    return typeof row.judgedLine === "number" ? `≤ ${fmtMs(row.judgedLine)}（回归线）` : `≤ ${fmtMs(b)}（回归线）`;
  }
  if (typeof row.judgedLine === "number" && row.judgedLine > 0) {
    return `≤ ${fmtMs(row.judgedLine)}（基线 ${fmtMs(row.baseline)} × ${BUDGET_TOL}）`;
  }
  if (typeof row.baseline === "number" && row.baseline > 0) return `≤ ${fmtMs(b)}（基线 ${fmtMs(row.baseline)} × 1.4）`;
  return `≤ ${fmtMs(b)}（回归线）`;
}

// --- verdict presentation (colour semantics fixed project-wide) --------------
const COLORS = {
  ok: "#15803d", warn: "#b45309", bad: "#dc2626", skip: "#64748b", obs: "#075985",
};
function disp(row) {
  if (row.force) return row.force;
  if (row.verdict === "observed") return { cls: "obs", label: "观测中" };
  // A row judged only against its hang line has no regression line yet — the
  // §7 mockup calls that state 观测中, never 通过. `hasBaseline` is resolved
  // once in mkRow (a measured baselineMs / baselineMB on the gate row, or an
  // explicit "no baseline" note) so every caller agrees.
  if (row.verdict === "ok" && row.hasBaseline === false) {
    return { cls: "obs", label: "观测中" };
  }
  switch (row.verdict) {
    case "ok": return { cls: "ok", label: "通过" };
    case "regression": return { cls: "warn", label: "回归预警" };
    case "hang": return { cls: "bad", label: "超时/超标" };
    case "blocked": return { cls: "warn", label: "被上游阻塞" };
    case "skipped": return { cls: "skip", label: "跳过（合理）" };
    case "misordered": return { cls: "bad", label: "口径错误" };
    case "not-captured": return { cls: "skip", label: "未采集" };
    default: return { cls: "skip", label: row.verdict || "—" };
  }
}
function verdictHtml(row) {
  const d = disp(row);
  return `<span style="color:${COLORS[d.cls]};font-weight:${d.cls === "bad" ? 700 : 400}">${esc(d.label)}</span>`;
}

// --- 起止打点 / 备注（计算方式） --------------------------------------------
const SPAN = {
  installer: "perf-1: statSync(installerPath).size → MB（非时间量，无打点）",
  backend: "version.json piecesMB.backend → MB（非时间量）",
  "envs-template": "version.json piecesMB[\"envs-template\"] → MB（非时间量）",
  python: "version.json piecesMB.python → MB（非时间量）",
  micromamba: "version.json piecesMB.micromamba → MB（非时间量）",
  hyperbot: "version.json piecesMB.hyperbot → MB（非时间量）",
  "install-wizard": "perf-2: 目录页点「下一步」(sd-install-wizard-tick) → 完成页出现 (SdFinishPageShown)",
  "install-nsis": "perf-2: 安装器进程启动 → 进程退出（/S 静默安装的脚本墙钟，无日志打点）",
  "install-dit": "perf-2: ditto 开始 → ditto 退出（把 .app 拷入目标目录的脚本墙钟，无日志打点）",
  "install-extract": "perf-linux: `ScienceDiscovery extract --to <dir>` 启动 → 退出（脚本墙钟，无日志打点）",
  "installer-bytes": "perf-1: installer.mb（安装包文件字节，非时间量）",
  "shell-boot": "[perf] module-load → [perf] stack-spawned",
  "runner-ready": "[SD-PERF] stack runner-spawn → [SD-PERF] stack runner-healthy",
  "memory-graph-ready": "[SD-PERF] stack memory-graph-spawn → [SD-PERF] stack memory-graph-healthy",
  "evolve-ready": "[SD-PERF] stack evolve-spawn → [SD-PERF] stack evolve-healthy",
  "api-ready": "[SD-PERF] stack api-spawn → [perf] HEALTH-200",
  "jw-ready": "[SD-PERF] jw spawn-jw-app → [SD-PERF] jw IS-UP",
  "agent-ready": "[perf] module-load → [perf] AGENT-READY",
  "ui-ready": "[perf] startupFlow-enter → [perf] UI-PAINTED screen=ready（无 startupFlow-enter 时退回 module-load）",
  "wizard-ui-ready": "[perf] startupFlow-enter → [perf] UI-PAINTED screen=setup",
  "shell-ui": "[perf] AGENT-READY → [perf] loadUi-loadURL",
  "warmup-done": "[perf] AGENT-READY → [warmup] first-chat /api/mcp/sources/reload -> 200",
  "hyperbot-ready": "[SD-PERF] stack hyperbot-start → [SD-PERF] stack hyperbot-ready",
  "run-enqueue": "[api] component=run-enqueue phase=enter → phase=done",
  "run-schedule": "[api] component=run-schedule phase=enter → phase=done",
  "agent-build": "[api] component=agent-build phase=enter → phase=done",
  "skills-list": "[api] component=skills-list phase=enter → phase=done",
  "skills-import": "[api] component=skills-import phase=enter → phase=done",
  "model-dispatch": "[api] component=model-dispatch phase=enter → phase=done",
  "first-byte": "[api] component=first-byte phase=enter → phase=done",
  "recording-done": "[api] component=recording-done phase=enter → phase=done",
  "first-chat-e2e": "[api] component=run-enqueue phase=enter → [api] component=first-chat-run-end phase=mark",
  "hyperbot-submit": "[api] component=hyperbot-submit phase=enter → phase=done",
  "hyperbot-dispatch": "[api] component=hyperbot-submit phase=done → [api] component=model-dispatch phase=enter",
  "first-chat-app": "整窗 first-chat-e2e − [model-sse-summary] 模型段（同一窗口内相减）",
  "later-chat-e2e": "第 2 条消息 [api] component=run-enqueue phase=enter → [api] component=first-chat-run-end phase=mark",
  "later-chat-app": "第 2 条消息整窗 later-chat-e2e − [model-sse-summary] 模型段",
  processes: "perf-6: Get-CimInstance Win32_Process → $procHits（命中数）",
  ports: "perf-6: netstat -ano -p tcp → $portHits（命中数）",
  "data-footprint": "perf-6: Get-ChildItem -Recurse -Force → $footprintResidue（条目数）",
  "hyperbot-node": "方案新增：perf-6 进程扫描显式匹配 hyperbot\\bin\\node.exe 与 Worker（阶段 2 落地）",
  // [SD-PERF] 7th metric: one point-in-time marker (not a two-event pair).
  "prompt-size": "[api] component=prompt-size phase=mark chars=…（单点打点，非两事件对；首对话首轮任务请求发出前）",
  "prompt-size-system": "[api] component=prompt-size phase=mark systemChars=…（单点打点）",
  "prompt-size-history": "[api] component=prompt-size phase=mark historyChars=…（单点打点）",
  "prompt-size-tools": "[api] component=prompt-size phase=mark toolsChars=…（单点打点）",
};
const HOW = {
  installer: "大指标 = setup.exe 文件字节直接读取，不是小指标相加；小指标是 version.json 体积分项（压缩后 vs 解压后口径不同），用于定位体积来源。",
  backend: "分项直接读 version.json piecesMB，不相加。",
  "envs-template": "分项直接读 version.json piecesMB，不相加。",
  python: "分项直接读 version.json piecesMB，不相加。",
  micromamba: "分项直接读 version.json piecesMB，不相加。",
  hyperbot: "Hyperbot 内嵌 runtime 分项（已含在 backend 内），直接读；基线待阶段 2 校准。",
  "install-wizard": "大指标 = 向导分支：安装器自己写下的 wizard duration（点「下一步」→ 完成页出现），不是小指标相加。",
  "install-nsis": "大指标 = 静默分支：/S 安装从启动到退出的墙钟。与向导计时是不同的量，不可画在同一条回归线上。",
  "install-dit": "大指标 = macOS：ditto 把 .app 拷入目标目录的墙钟，不是小指标相加。",
  "install-extract": "大指标 = Linux：`ScienceDiscovery extract` 解包的墙钟，不是小指标相加。",
  "installer-bytes": "安装包文件字节数，直接读；仅作体量参照，不参与计时判定。",
  "shell-boot": "两个 shell 打点的墙钟差。",
  "runner-ready": "两个 stack 打点的墙钟差。",
  "memory-graph-ready": "两个 stack 打点墙钟差；关闭时记 skipped。",
  "evolve-ready": "两个 stack 打点墙钟差；关闭时记 skipped。",
  "api-ready": "跨域按墙钟差 atMs 计算；Hyperbot ready 阻塞 api-spawn，故在其后。",
  "jw-ready": "Hyperbot 不启 JiuwenSwarm：stack 发 jw-skipped，判定为合理豁免，不是漏测。",
  "agent-ready": "壳从加载模块到 AGENT-READY（集群可达）。",
  "ui-ready": "大指标 = 热启动 UI 就绪（ui-ready），不是小指标相加；起点 startupFlow-enter，终点 UI-PAINTED 的 screen=ready。",
  "wizard-ui-ready": "大指标 = 无数据冷启动 UI 就绪（setup-ui-ready），不是小指标相加；起点「正在准备工作环境」加载页出现（startupFlow-enter），终点「选择一个模型提供方」配置页画出（UI-PAINTED screen=setup）。2026-12-16 用户确认 B 口径。下方小指标仅作定位，与 ③ 不同口径不相加。",
  "shell-ui": "同域墙钟差 AGENT-READY → loadUi-loadURL。",
  "warmup-done": "跨域按 ISO 时间戳墙钟差，且只认 -> 200。",
  "hyperbot-ready": "新增：两打点墙钟差（start-stack hyperbot-start → hyperbot-ready）；可拆嵌套明细 hyperbot-start → hyperbot-spawn 与 hyperbot-spawn → hyperbot-ready，不相加。无基线，仅 hang 层判定。",
  "run-enqueue": "分区项，enter/done 墙钟差。",
  "run-schedule": "分区项，enter/done 墙钟差。",
  "agent-build": "分区项，enter/done 墙钟差；done 在提交 host execution 前关闭，包裹内部步骤但不重复相加。",
  "skills-list": "JiuwenSwarm 专属段；Hyperbot 不发该段，由 jw-skipped 豁免。",
  "skills-import": "JiuwenSwarm 专属段；Hyperbot 不发该段，由 jw-skipped 豁免。",
  "model-dispatch": "嵌套在 first-byte 内（同刻 enter，不参与分区求和）。",
  "first-byte": "分区项，enter 在网关请求打开、done 在 SSE 首字节写出。",
  "recording-done": "嵌套在 tail 内（不参与分区求和），只包 completion 记录阶段。",
  "first-chat-e2e": "大指标 = 首对话整窗（run-enqueue-enter → first-chat-run-end-mark）。不是各段直接相加；下列小指标互相重叠，不可相加（整窗与互不重叠的分区之和一致，该核对由门禁执行）。",
  "hyperbot-submit": "新增：enter 紧邻 agent-build-done，done 在 submitHostExecution 返回 accepted 后，墙钟差。",
  "hyperbot-dispatch": "新增：两事件墙钟差；覆盖事件流连接、host 调度、Worker 启动到首个模型请求到达网关。",
  "first-chat-app": "软件自身耗时 = 整窗 first-chat-e2e − 落在窗内的模型段（[model-sse-summary]）的差值。",
  "later-chat-e2e": "整窗 = 第 2 条消息 run-enqueue-enter → first-chat-run-end-mark（含模型往返）。",
  "later-chat-app": "软件自身耗时 = 整窗 later-chat-e2e − 模型段（[model-sse-summary]）的差值。",
  processes: "独立判定：命中任一残留进程即 hang。",
  ports: "独立判定：按 owner PID 归属（含 Hyperbot 监听端口），非盲扫端口号。",
  "data-footprint": "独立判定：安装目录仍有条目，或真实 userData 的 wizard-state.json 仍指向冒烟 throwaway dataDir，则 hang。",
  "hyperbot-node": "新增：独立判定，显式覆盖内嵌 runtime 的 node 与 Worker 子进程（阶段 2 落地；本版采集脚本未单列该行）。",
  // [SD-PERF] 7th metric: characters, not a duration; observation only.
  "prompt-size": "大指标 = 合计字符数 chars = systemChars + historyChars + toolsChars（最终请求的实际内容长度，非估算、非 token）。仅 hyperbot 后端、仅首对话首轮任务请求；一期仅观测，无数值线与基线，不影响退出码。",
  "prompt-size-system": "分项直接取 systemChars（最终 systemPrompt.length），不相加。",
  "prompt-size-history": "分项直接取 historyChars（消息列表 JSON.stringify().length），不相加。",
  "prompt-size-tools": "分项直接取 toolsChars（工具定义 JSON.stringify().length），不相加。",
};
const NEW_SET = new Set(["hyperbot", "hyperbot-ready", "hyperbot-submit", "hyperbot-dispatch", "hyperbot-node"]);

// --- budget file (the one the gate actually used) ----------------------------
// The gate row does NOT say whether a component has a baseline: an `ok` row
// carries the hang line in `budget` whether or not a baseline exists, and only
// a `regression` row carries the regression line (perf-verdict.mjs
// judgeComponent). So the ONLY reliable source is the budget file itself, read
// from the path the gate recorded in `budgetSource` — the same file the
// verdicts were judged against, never a hard-coded one. A row's baseline is
// looked up by its own sessionKind (first / warm / real), so the warm table's
// lines apply to warm rows and the first table's to first rows.
// Unreadable or missing budget file → no baseline resolved (rows stay 观测中,
// the honest state), never a crash: the report must still render.
const budgetDoc = (() => {
  // ②'s own doc is a source too: a dir holding only the install gate (or a
  // ② baseline the other metrics do not carry) must still resolve its lines.
  const p = inst?.budgetSource || chat?.budgetSource || cold?.budgetSource || warm?.budgetSource;
  if (!p) return null;
  try {
    const d = JSON.parse(readFileSync(p, "utf8"));
    return d && typeof d === "object" ? d : null;
  } catch { return null; }
})();
const BUDGET_TOL = typeof budgetDoc?.toleranceRatio === "number" && budgetDoc.toleranceRatio > 0
  ? budgetDoc.toleranceRatio : 1.4;
const hasBaselineNote = (note) => /no baseline/i.test(note || "");
// budget line of one gate row, by the row's own session kind
function budgetLineOf(r) {
  if (!budgetDoc || !r || !r.sessionKind) return null;
  const line = budgetDoc.sessions?.[r.sessionKind]?.[r.component];
  return line && typeof line === "object" ? line : null;
}
const baselineOf = (r) => {
  const ms = budgetLineOf(r)?.baselineMs;
  return typeof ms === "number" && ms > 0 ? ms : null;
};

function mkRow(r, unit, extra = {}) {
  const note = r.note || r.missing || (r.blockedBy ? `blocked by ${r.blockedBy}` : "");
  // Baseline resolution. The gate stores the regression line in `budget` only
  // for a `regression` row; every other row carries the hang line, so the
  // budget field cannot tell a measured baseline from a hang-only line. A real
  // baseline is therefore resolved from the file the gate used, by the row's
  // own session kind (sessions.<kind>.<component>.baselineMs), falling back to
  // a baselineMs / baselineMB the row may carry itself; size rows always carry
  // a regressionMB and no "no baseline" note.
  const budgetLine = budgetLineOf(r);
  const baseline = baselineOf(r)
    ?? (typeof r.baselineMs === "number" && r.baselineMs > 0 ? r.baselineMs
      : typeof r.baselineMB === "number" ? r.baselineMB : null);
  const hasBaseline = baseline !== null
    || (unit === "MB" && r.verdict === "ok" && !hasBaselineNote(note));
  // The regression line the gate judged this row against: its baseline times
  // the file's tolerance ratio. Only a row with a baseline has one. A
  // `regression` row's own `budget` IS that line; if a (hand-edited or older)
  // doc carries the hang line there instead, the derived line is what the
  // gate's rule gives, so it wins for every row that has a baseline.
  const regressionLine = baseline !== null && unit !== "MB"
    ? Math.round(baseline * BUDGET_TOL) : null;
  const judgedLine = regressionLine ?? (r.verdict === "regression" && typeof r.budget === "number" ? r.budget : null);
  return {
    comp: r.component, name: extra.name || r.component, unit,
    value: r.durationMs, verdict: r.verdict, budget: r.budget, baseline, hasBaseline,
    regressionLine, judgedLine, budgetLine,
    note, span: SPAN[r.component] ?? "—", how: HOW[r.component] ?? "",
    isNew: NEW_SET.has(r.component), srcSess: r.sessionIndex, ...extra,
  };
}

// --- data assembly -----------------------------------------------------------
const rowsOf = (doc, pick) => (doc?.rows || []).filter(pick);
// WHICH launch's chat rows ⑤ reads. A desktop ⑤ doc stacks the rows of every
// launch in the log, and on Windows the first of them is round 0 — a launch
// with no user data, in which no chat happens and every ⑤ row is `skipped`.
// `rows.find` stops at the first match, so taking all the rows made the big
// row a null `skipped` one (the card said 未采到 for a chat that was
// measured) and left no small rows at all. Reading `sessionIndex === 1` fixed
// Windows and broke mac (two launches: the chat is in round 0) and Linux
// (no launch index at all).
//
// Sessions are chosen by WHAT HAPPENED IN THEM, never by position: the launch
// whose first-chat-e2e row was actually judged (not `skipped`) is the one that
// carries the first chat, and its rows are ⑤'s. A capture in which no chat was
// answered (every launch `skipped`) still has to render that fact with its
// reason, so the LAST launch's rows are kept then — never an empty card that
// reads as "the gate never ran".
//
// The same selection is applied to every HISTORY run's ⑤ rows (runRowsOf),
// or an earlier run's chat would likewise be represented by its round 0.
// Launches are told apart by sessionIndex where the rows carry one (desktop
// gates), else by sessionKind (the D3 `sessions[]` shape); a doc with neither
// is a single launch and comes back unchanged.
// ⑤b's later-chat rows live in a DIFFERENT chat window from ⑤ on Linux's D3
// `sessions[]` shape: perf-api-gate.mjs judges the whole-log later-chat pair
// once, on the last chat window, while the first window carries ⑤. Selecting
// only the first answered launch therefore threw the later-chat rows away and
// left ⑤b reading 未采到 even though later-chat-e2e was measured. They are
// collected from EVERY chat window instead, one row per component: a judged
// verdict always outranks a skipped/notApplicable twin (Windows stacks round
// 0/2 exemptions around round 1's measurement), even when a failure row has
// `durationMs: null`, and measured rows still win same-verdict ties.
const LATER_CHAT_COMPS = new Set(["later-chat-e2e", "later-chat-app"]);
const isMeasuredChatRow = (r) => Boolean(r) && typeof r.durationMs === "number" && r.verdict !== "skipped" && !r.notApplicable;
const CHAT_ROW_RANK = { hang: 5, misordered: 5, regression: 4, blocked: 3, ok: 2, observed: 1, "not-judged": 1, skipped: 0 };
function pickLaterChatRows(all) {
  const picked = new Map();
  for (const r of all) {
    if (!r || !LATER_CHAT_COMPS.has(r.component)) continue;
    const prev = picked.get(r.component);
    if (!prev) { picked.set(r.component, r); continue; }
    // Verdict severity decides first, independent of numeric duration: a
    // hang/misordered/blocked row emitted with durationMs:null is still a
    // judged failure and must never lose to a skipped/notApplicable twin.
    // Within one verdict, a measured row beats a null-duration row, and a
    // notApplicable exemption beats a plain skipped row; equal scores prefer
    // the later window.
    const score = (row) => (CHAT_ROW_RANK[row.verdict] ?? 0) * 100
      + (isMeasuredChatRow(row) ? 10 : 0)
      + (row.notApplicable ? 1 : 0);
    if (score(r) >= score(prev)) picked.set(r.component, r);
  }
  return [...picked.values()];
}
function chatLaunchRows(all) {
  if (!all.length) return all;
  const launchOf = (r) => r.sessionIndex ?? r.sessionKind ?? null;
  const launches = [...new Set(all.map(launchOf))];
  const groups = launches.map((k) => all.filter((r) => launchOf(r) === k));
  const isAnswered = (rows) => rows.some((r) => r.component === "first-chat-e2e" && r.verdict !== "skipped" && typeof r.durationMs === "number");
  return groups.find(isAnswered) ?? groups[groups.length - 1];
}
function chatRowsAnswered(doc) {
  const all = rowsOf(doc, () => true);
  const firstRows = chatLaunchRows(all.filter((r) => !LATER_CHAT_COMPS.has(r.component)));
  return [...firstRows, ...pickLaterChatRows(all)];
}
// Sessions are chosen by KIND, never by position in the log. The earlier form
// filtered on `sessionIndex === 0 / 2 / 1`, which assumed the log holds exactly
// three launches in the order ③, ⑤, ④; a macOS log holds two (round 0 and the
// warm launch), so its ④ matched nothing and the card rendered empty.
//
// ③ keeps one positional rule on purpose: a log can hold TWO `first` launches
// (the smoke's round 0, which has no user data and is the one the owner
// hand-times, and round 1, which seeds wizard-state.json), and ③ is round 0.
// A row with no sessionIndex is from a single-launch doc and is kept.
const coldRows = rowsOf(cold, (r) => r.sessionIndex === 0 || r.sessionIndex === undefined);
const warmRows = rowsOf(warm, () => true);
const chatRows = chatRowsAnswered(chat);
const sizeRows = size?.rows || [];
const instRows = instRowsOf(inst);
const acct = chat?.firstChat || null;

const pick = (rows, comp) => rows.find((r) => r.component === comp);
const sizeRow = (comp) => pick(sizeRows, comp);
const mkSize = (comp, extra = {}) => (sizeRow(comp) ? mkRow(sizeRow(comp), "MB", extra) : null);

// ① 安装包大小
const g1Big = mkSize("installer");
const g1Small = ["backend", "envs-template", "python", "micromamba"].map((c) => mkSize(c)).filter(Boolean);
if (!sizeRow("hyperbot")) {
  g1Small.push({
    comp: "hyperbot", name: "hyperbot runtime", unit: "MB", value: null, verdict: "not-captured", budget: null,
    budgetText: "待定线", note: "旧测试包 version.json 无 piecesMB.hyperbot（PR #2603 引入），本次未采到",
    span: SPAN.hyperbot, how: HOW.hyperbot, isNew: true,
    force: { cls: "skip", label: "未采集" },
  });
  } else {
    g1Small.push(mkSize("hyperbot", { name: "hyperbot runtime", budgetText: "待定线" }));
  }

// ② 安装时长
// The install gate stamps ② under four names, one per platform and branch:
// `install-wizard` (Windows, installer-timed), `install-nsis` (Windows, /S
// stopwatch), `install-dit` (macOS, ditto copy) and `install-extract` (Linux,
// `ScienceDiscovery extract`). They are DIFFERENT quantities — a wizard span
// and a silent stopwatch on one axis is a change of question, not a trend — so
// the row keeps the component the gate wrote and is labelled as what it
// measured. The earlier form renamed every install row to 向导计时 /
// `install-wizard`, which mislabelled a mac or silent install.
const INSTALL_COMPONENTS = ["install-wizard", "install-nsis", "install-dit", "install-extract"];
const INSTALL_NAME = {
  "install-wizard": "安装时长（向导计时）",
  "install-nsis": "安装时长（静默 /S 计时）",
  "install-dit": "安装时长（macOS ditto 拷入）",
  "install-extract": "安装时长（Linux 解包）",
};
// the short branch name used in the ② card summary and legend
const INSTALL_LABEL = {
  "install-wizard": "向导计时",
  "install-nsis": "静默 /S 计时",
  "install-dit": "macOS ditto 拷入",
  "install-extract": "Linux 解包",
};
const instRow = instRows.find((r) => INSTALL_COMPONENTS.includes(r?.component)) ?? instRows[0];
const instComp = instRow && INSTALL_COMPONENTS.includes(instRow.component) ? instRow.component : "install-wizard";
const g2Big = instRow
  ? mkRow(instRow, "ms", { name: INSTALL_NAME[instComp] ?? "安装时长", comp: instComp })
  : null;
if (g2Big) {
  // ② does not go through the event-pair parser (it reads the installer's own
  // `wizard duration:` line), so its hang carries no `missing` field. A null
  // duration here means that line was absent from install-diagnostics.log —
  // which happens when the package predates the tick (P-002). Mark it with the
  // same `not in log` wording the other metrics use so the badge can tell an
  // unmeasured metric from a real hang.
  if (g2Big.value === null || g2Big.value === undefined) {
    g2Big.note = "wizard duration line not in log（旧包 install-diagnostics.log 无两跳打点；另有 payload 指纹重装误判，见 P-002）";
  }
}
const g2Small = [];
  if (size?.installer?.mb !== undefined) {
    g2Small.push({
      comp: "installer-bytes", name: "installer 字节数", unit: "MB", value: size.installer.mb,
      verdict: "ok", budget: null, budgetText: "—", note: "", hasBaseline: true,
      span: SPAN["installer-bytes"], how: HOW["installer-bytes"], isNew: false,
      force: { cls: "ok", label: "参照" },
    });
  }

// ③ 首次初始化（冷启动）：大指标 wizard-ui-ready，小指标只列起点、终点都在这一段里的行
const g3BigRaw = pick(coldRows, "wizard-ui-ready");
const g3Big = g3BigRaw ? mkRow(g3BigRaw, "ms", { name: "首次初始化（无数据冷启动）" }) : null;
if (g3Big) g3Big.how = HOW["wizard-ui-ready"];
const G3_SMALL = submetricsOf("session-first");
const g3Small = G3_SMALL.map((c) => (pick(coldRows, c) ? mkRow(pick(coldRows, c), "ms", { srcDoc: cold }) : null)).filter(Boolean);

// ④ 热启动：大指标 ui-ready，小指标同 ③（同一张表）
const g4BigRaw = pick(warmRows, "ui-ready");
const g4Big = g4BigRaw ? mkRow(g4BigRaw, "ms", { name: "热启动" }) : null;
if (g4Big) g4Big.how = HOW["ui-ready"];
const g4Small = submetricsOf("session-warm").map((c) => (pick(warmRows, c) ? mkRow(pick(warmRows, c), "ms", { srcDoc: warm }) : null)).filter(Boolean);

// ⑤ 首对话：大指标 first-chat-e2e，小指标只列窗口内最外层的分段
const g5BigRaw = pick(chatRows, "first-chat-e2e");
const g5Big = g5BigRaw ? mkRow(g5BigRaw, "ms", { name: "首对话（整窗 · 含模型往返）" }) : null;
if (g5Big) g5Big.how = HOW["first-chat-e2e"];
const G5_SMALL = submetricsOf("first-chat");
// ⑤b (later-chat-*) is its own sub-metric per the owner's 口径表 — it is NOT
// one of ⑤'s small metrics and must not be folded under ⑤'s card.
// [SD-PERF-小指标] It lists no small row: later-chat-app (window − model) is a
// computed value, not a span between two stamped events, and with a mock model
// it restates the window under another name (owner, 2026-12-19: 「你的模型是
// mock的，软件自身耗时不保留」). The whole-window number IS the big row.
const g5bSmall = [];
const g5Small = G5_SMALL.map((c) => (pick(chatRows, c) ? mkRow(pick(chatRows, c), "ms", { srcDoc: chat }) : null)).filter(Boolean);

// ⑤b 后续对话：大指标 later-chat-e2e（整窗），无小指标行
const g5bBigRaw = pick(chatRows, "later-chat-e2e");
const g5bBig = g5bBigRaw ? mkRow(g5bBigRaw, "ms", { name: "后续对话（整窗 · 第 2 条起）" }) : null;
if (g5bBig) g5bBig.how = HOW["later-chat-e2e"];

// ⑦ 提示词数量 (SD-PERF 7th metric): chars = system + history + tools,
// observation only (no line, never affects an exit code). The big row is the
// `prompt-size` row itself; the three part rows are its composition — each a
// length, not a duration or a time-window sub-metric, so they come from the
// same doc's rows rather than from historyValues (unit is chars).
const promptSizeRows = (promptSize?.rows || []).filter((r) => r && r.component);
const g7BigRaw = pick(promptSizeRows, "prompt-size");
const g7Big = g7BigRaw ? mkRow(g7BigRaw, "chars", { name: "提示词数量（首对话首轮请求发出前）" }) : null;
if (g7Big) g7Big.how = HOW["prompt-size"];
const g7Small = submetricsOf("prompt-size")
  .map((c) => (pick(promptSizeRows, c) ? mkRow(pick(promptSizeRows, c), "chars", { srcDoc: promptSize }) : null))
  .filter(Boolean);

const valText = (row) => row.valueText !== undefined ? row.valueText : fmtVal(row);
const budText = (row) => (row.budgetText !== undefined ? row.budgetText : fmtBudget(row));

// --- §7 aggregation -----------------------------------------------------------
const RANK = { bad: 4, warn: 3, obs: 2, skip: 1, ok: 0 };
function cardVerdict(rows) {
  // ok beats obs/skip (a real measurement keeps the card green), bad/warn win
  let best = "ok";
  let hasMeasuredOk = false;
  for (const r of rows) {
    const d = disp(r);
    if (d.cls === "ok") hasMeasuredOk = true;
    if (RANK[d.cls] > RANK[best]) best = d.cls;
  }
  if (hasMeasuredOk && (best === "obs" || best === "skip")) return "ok";
  return best;
}

// [SD-PERF-小指标] (PR #2603 review, F16) `small` is what the card SHOWS — the
// listed small metrics. The gate judges rows the table does not list (nested
// segments, the computed app-time rows), and the exit code follows those
// rows, so the counters and the ledger must be computed over everything each
// group READ, not over what it displays. `judged` is that full set: the big
// row, the listed rows and every other judged row of the same document that
// belongs to this metric. Before this, a hanging `model-dispatch` (nested
// inside first-byte, so unlisted) rendered as 「hang 失败项 0」.
const notListed = (shown, all) => all.filter((r) => r && !shown.includes(r));
// (PR #2603 review F21) Each row is read with ITS group's unit. ① is measured
// in MB: `mkRow` only treats a healthy size row as having a baseline when the
// unit is "MB", so reading every group as "ms" turned a healthy size doc whose
// rows carry no `baselineMB` into 观测中 — and computed its regression line in
// milliseconds.
const mkRowAll = (rows, unit, srcDoc) => rows.map((r) => mkRow(r, unit, { srcDoc })).filter(Boolean);
const groups = [
  { no: "①", title: "① 安装包大小", unit: "MB", big: g1Big, small: g1Small, kind: "size" },
  { no: "②", title: "② 安装时长", unit: "ms", big: g2Big, small: g2Small, kind: "install" },
  { no: "③", title: "③ 首次初始化（冷启动）", unit: "ms", big: g3Big, small: g3Small, kind: "launch" },
  { no: "④", title: "④ 热启动", unit: "ms", big: g4Big, small: g4Small, kind: "launch" },
  { no: "⑤", title: "⑤ 首对话", unit: "ms", big: g5Big, small: g5Small, kind: "chat" },
  { no: "⑤b", title: "⑤b 后续对话", unit: "ms", big: g5bBig, small: g5bSmall, kind: "chat", sub: true },
  // [SD-PERF] 7th metric: prompt characters (observation only — phase 1 has
  // no numeric line, so the card is always 观测中 when measured).
  { no: "⑦", title: "⑦ 提示词数量", unit: "chars", big: g7Big, small: g7Small, kind: "prompt-size" },
  // ⑥ 卸载残留 is NOT a performance metric (owner, 2026-12-17: 「第6段不是性能，忽略它就行」) —
  // it is a pass/fail sweep with no duration, so it is left out of this report.
];
// The rows each group read in full. A doc whose gate JSON failed to parse is
// `null` and contributes nothing (same as its card).
//
// (PR #2603 review F22) ③/④ read the LAUNCH rows only. `readSessionsView`
// files the ⑤ chat rows into the `first` / `warm` session by sessionKind, so
// the merged session carries both; pooling it whole put every chat row into
// the launch groups as well, and one hanging `model-dispatch` was counted
// twice (once in ③, once in ⑤) and named on the ③ card as a cold-start
// failure. `isChatRow` is the same classification the writers use to file the
// rows, so the split has one source. A chat row is counted in ⑤/⑤b only.
const launchRowsOnly = (rows) => rows.filter((r) => !isChatRow(r.component));
for (const g of groups) {
  const pool = g.no === "③" ? launchRowsOnly(coldRows)
    : g.no === "④" ? launchRowsOnly(warmRows)
      : g.no === "⑤" ? chatRows.filter((r) => !LATER_CHAT_COMPS.has(r.component))
        : g.no === "⑤b" ? chatRows.filter((r) => LATER_CHAT_COMPS.has(r.component))
          : g.no === "①" ? (size?.rows ?? [])
            : g.no === "②" ? (inst?.rows ?? [])
              : g.no === "⑦" ? promptSizeRows
                : [];
  g.judged = mkRowAll(pool, g.unit, g.no === "③" ? cold : g.no === "④" ? warm : g.no === "⑤" || g.no === "⑤b" ? chat : g.no === "⑦" ? promptSize : undefined);
  // Rows the gate judged but the card does not list (and does not print as the
  // big row). A FAILING one is named on the card — never promoted into the
  // small-metric list, which exists to explain the big number, not to list
  // every verdict.
  const shownComps = new Set([g.big?.comp, ...g.small.map((r) => r.comp)]);
  g.unlisted = g.judged.filter((r) => !shownComps.has(r.comp));
  g.unlistedFailures = g.unlisted.filter((r) => r.verdict === "hang" || r.verdict === "regression" || r.verdict === "misordered");
}
// A metric is 未采到 (NOT 挂死) when its BIG row is a hang whose own note names
// a never-logged event: a test package built before that event existed cannot
// produce it, so the hang is an artifact of the package, not a measurement.
// Small-row hangs do not make a metric 未采到 — they stay red on their own row
// and are counted on the badge's hang line.
const isUnmeasuredBig = (g) => g.big?.verdict === "hang" && typeof g.big.note === "string" && /not in log/i.test(g.big.note);
for (const g of groups) {
  // [SD-PERF-小指标] (F16) count over every row the group read, listed or not.
  const all = (g.judged?.length ? g.judged : [g.big, ...g.small]).filter(Boolean);
  // A card's verdict follows its BIG metric — that is the number the owner
  // reads. A small row that hangs (an event the test package never logged)
  // must not turn a measured big metric red; it is shown red on its own row
  // and counted in the badge's hang line.
  g.card = !g.big ? "skip" : isUnmeasuredBig(g) ? "miss" : disp(g.big).cls;
  g.hang = all.filter((r) => r.verdict === "hang").length;
  g.reg = all.filter((r) => r.verdict === "regression").length;
  g.obs = all.filter((r) => disp(r).cls === "obs").length;
}

const countCard = (cls) => groups.filter((g) => !g.sub && g.card === cls).length;
const nPass = countCard("ok");
const nMiss = countCard("miss");
const nHang = countCard("bad");
const nReg = countCard("warn");
const nObs6 = countCard("obs");
// row-level counters (honest detail behind the six-metric badge). Over every
// row each group READ (F16): a hidden failing row is still a failing row.
const allRows = groups.flatMap((g) => g.judged?.length ? g.judged : [g.big, ...g.small]).filter(Boolean);
const hangRows = allRows.filter((r) => r.verdict === "hang").length;
const regRows = allRows.filter((r) => r.verdict === "regression").length;
const obsRows = allRows.filter((r) => disp(r).cls === "obs").length;

const machine = size?.machine || inst?.machine || cold?.machine || "unknown";
const genAt = size?.generatedAt || inst?.generatedAt || cold?.generatedAt || "";
// Which backend this artifact measured. The size doc and the smoke hand-off
// carry it on a desktop run; on Linux only the api gate stamps it (it reads
// /health's agentExecutor), on the ⑤ doc — the same field readSessionsView
// exposes as viewDoc.agentBackend. Without that source a Linux report said 未知.
const backend = size?.agentBackend || smoke?.agentBackend || chat?.agentBackend || viewDoc?.agentBackend || "未知";
const fixture = smoke?.fixture || "—";
const residual = acct && typeof acct.residualMs === "number" ? acct.residualMs : null;

// --- model kind (真实模型 / mock) -------------------------------------------
// The owner's rule: 「如果是mock需要标注出来 避免误解」. A mock-backed ⑤ must
// never be read as a real-model one, so the kind is decided from the model
// names the gate recorded (never hard-coded) and shown wherever a chat number
// appears: the ribbon, both chat cards, the chat ledger rows, the partition
// note. "mock" is recognised by name. THREE states, not two — a run that
// mixed a mock with a real provider must say so as well, or a reader would
// take every number in it for a real-model one.
const modelNames = (acct && Array.isArray(acct.modelNames)) ? acct.modelNames : [];
const hasChatWindow = Boolean(acct && typeof acct.windowMs === "number");
const mockNames = modelNames.filter((n) => /mock/i.test(n));
const realNames = modelNames.filter((n) => !/mock/i.test(n));
const isMock = hasChatWindow && modelNames.length > 0 && realNames.length === 0;   // every call hit a mock
const isMixed = hasChatWindow && mockNames.length > 0 && realNames.length > 0;      // some mock, some real
const isReal = hasChatWindow && modelNames.length > 0 && mockNames.length === 0;    // no mock at all
const isMockBacked = isMock || isMixed;                                             // any mock in the window
const uniq = (a) => [...new Set(a)];
const modelKind = isMock ? "mock 模型（打桩，非真实模型）"
  : isMixed ? `mock 与真实模型混用（mock：${uniq(mockNames).join("、")}；真实：${uniq(realNames).join("、")}）`
    : isReal ? "真实模型" : "";
const modelKindShort = isMock ? "mock 模型" : isMixed ? "mock + 真实模型混用" : isReal ? "真实模型" : "";
// What a mock-backed number does and does not mean, in one sentence.
const MOCK_NOTE = isMock
  ? "mock 几乎不花时间，这个数反映的是软件自身开销，不能和真实模型的手测整段直接比"
  : "本次对话有一部分打到了 mock，对应的耗时不代表真实模型的表现，整窗数不能直接当作真实模型数据";
const CHAT_GROUPS = new Set(["⑤", "⑤b"]);

// perf-budget.json version is read from the file the gate actually used
// (each gate JSON records its path in budgetSource), never hard-coded.
const budgetVersion = (() => {
  try {
    const p = chat?.budgetSource || cold?.budgetSource;
    if (p) return `v${JSON.parse(readFileSync(p, "utf8")).version}`;
  } catch { /* fall through */ }
  return "版本未知";
})();

// --- SVG helpers --------------------------------------------------------------
// Curve samples for the §7 polyline: THIS machine's earlier runs first
// (oldest first), this run's value last. The history chain is the same one the
// detailed report draws, read through the shared module so a dir downloaded
// from any platform resolves:
//   1. a chain file inside the dir (perf-history-<plat>.json / legacy
//      trend.json — the CI two-strike hand-off, newest last);
//   2. otherwise the sibling run directories next to this one (the local
//      one-click layout release/perf-local/<stamp>/);
//   3. otherwise this run alone.
// A run from ANOTHER machine is not a point on this machine's curve (durations
// across hardware are not deltas); such runs are dropped and COUNTED so the
// report can say so. A malformed source is skipped, never fatal — the
// deliverable is the current run; history is context.
const RUN_METRIC = { 1: "1-installer-size", 2: "2-install-duration", 3: "3-cold-start", 4: "4-warm-start", 5: "5-first-chat", "5b": "5-first-chat", 7: "7-prompt-size" };
// ② follows the component THIS run measured (instComp: wizard, /S, ditto or
// extract) — a history drawn from a different one would plot a change of
// question as a trend. ③④⑤ are matched by session KIND, not by position:
// see RUN_SESSION_KIND.
const RUN_COMP = { 1: "installer", 2: instComp, 3: "wizard-ui-ready", 4: "ui-ready", 5: "first-chat-e2e", "5b": "later-chat-e2e", 7: "prompt-size" };
// Which launch a history point must come from, by kind: ③ is the no-user-data
// `first` launch, ④ the `warm` one, ⑤ the `first` launch that carried the chat.
// The old form pinned sessionIndex 0/2/1, i.e. a three-launch log; a macOS log
// has two, so ④ never matched and its curve was empty.
const RUN_SESSION_KIND = { 1: undefined, 2: undefined, 3: "firstCold", 4: "warm", 5: "firstChat", "5b": "firstChat", 7: undefined };
const STAMP_DIR_RE = /^\d{8}-\d{6}$/;
const RUN_METRIC_IDS = ["1-installer-size", "2-install-duration", "3-cold-start", "4-warm-start", "5-first-chat", "7-prompt-size"];
// one run dir -> its flat gate rows (any subset of the five docs, each row
// keeping its own sessionIndex) + the run's machine tag, or null when the
// dir holds no readable row at all.
// History rows are read in BOTH shapes a gate doc is written in — flat `rows`
// and the D3 `sessions[]` array — and each row keeps its session kind, so a
// Linux run's history is found as well as a desktop one's.
function docRowsWithKind(doc) {
  if (Array.isArray(doc.rows)) return doc.rows.filter((r) => r && r.component);
  return (Array.isArray(doc.sessions) ? doc.sessions : [])
    .flatMap((s) => (s?.rows ?? []).map((r) => (r && r.component ? { sessionKind: r.sessionKind ?? s?.kind, ...r } : [])));
}
function runRowsOf(runDir) {
  const rows = [];
  let machineTag = null;
  for (const id of RUN_METRIC_IDS) {
    const hit = readMetricDoc(runDir, id);
    const doc = hit && hit.doc;
    if (!doc || doc.parseError) continue;
    if (!machineTag && typeof doc.machine === "string" && doc.machine) machineTag = doc.machine;
    // ⑤'s rows get the same answered-launch selection as the chain's
    // (selectChatRows): every launch of the doc stacked together made
    // `historyValues`'s find stop at round 0's `skipped` rows, so no earlier
    // chat ever had a second point on its curve. Only ⑤'s own components are
    // narrowed — a row of another metric that shares the file (a legacy
    // sessions.json, say) is kept as it is.
    const docRows = docRowsWithKind(doc);
    rows.push(...(id === "5-first-chat" ? selectChatRows(docRows) : docRows));
  }
  return rows.length ? { rows, machine: machineTag } : null;
}
// The chain file writes ③④⑤'s rows together under ONE gate entry named
// `sessions` (perf-two-strike.mjs SESSIONS_GATE), so the gate name alone
// cannot single out ⑤'s rows. They are told from ③'s by their components —
// the two sets do not overlap — and only ⑤'s part gets the launch selection.
const CHAT_COMPONENTS = new Set([
  ...G5_SMALL, "first-chat-e2e", "later-chat-e2e", "later-chat-app",
]);
// ⑤'s rows out of a mixed row list, narrowed to the launch that answered.
// Used for a run directory (runRowsOf) AND for a chain entry, so both history
// sources select the same rows for the same run — that equality is what lets
// the "this run is already in the chain" check below hold.
// Rows that carry a launch index (a chain entry written since
// perf-two-strike started keeping it, or a directory's own doc) go through the
// same selection as this run's (chatLaunchRows). An OLDER chain entry kept
// only sessionKind, which round 0 and the answered launch share, so no
// grouping can split them; there the measured row of a component wins over its
// skipped null twin — a null says nothing about which run it came from, the
// measured one does.
function selectChatRows(all) {
  const isChat = (r) => CHAT_COMPONENTS.has(r.component);
  const chatRows = all.filter(isChat);
  const other = all.filter((r) => !isChat(r));
  if (!chatRows.length) return all;
  // ⑤ picks the answered first-chat launch; ⑤b picks its measured later-chat
  // rows from EVERY chat window (the D3 Linux gate files them on the last
  // window), so a skipped round can never bury a measured one.
  const nonLater = chatRows.filter((r) => !LATER_CHAT_COMPS.has(r.component));
  let firstSelected;
  if (nonLater.some((r) => r.sessionIndex !== undefined)) {
    firstSelected = chatLaunchRows(nonLater);
  } else {
    firstSelected = [];
    for (const comp of new Set(nonLater.map((r) => r.component))) {
      const same = nonLater.filter((r) => r.component === comp);
      const measured = same.find(isMeasuredChatRow);
      firstSelected.push(measured ?? same[same.length - 1]);
    }
  }
  return [...other, ...firstSelected, ...pickLaterChatRows(chatRows)];
}
const history = (() => {
  let runs = []; // { label, rows, machine } — oldest first
  let source = "none"; // "chain" (chain file) | "siblings" | "none"
  const chainDoc = readMetricDoc(dir, "history")?.doc;
  if (chainDoc && !chainDoc.parseError && Array.isArray(chainDoc.history)) {
    // CI hand-off: every entry's rows (each gate's rows flattened), newest last.
    for (const e of chainDoc.history) {
      if (!e || typeof e !== "object") continue;
      const rows = [];
      for (const g of Array.isArray(e.gates) ? e.gates : []) {
        const gateRows = (Array.isArray(g && g.rows) ? g.rows : []).filter((r) => r && r.component);
        // ⑤'s rows get the same answered-launch selection as a sibling
        // directory's (runRowsOf) and as this run's (chatRowsAnswered). The
        // chain is the CI hand-off, so leaving it out dropped every earlier
        // chat point from a CI-built report. An entry written before
        // perf-two-strike kept `sessionIndex` has none; such rows are grouped
        // by sessionKind, which cannot split round 0 from the answered launch,
        // so the measured row is preferred over a skipped one instead.
        rows.push(...(g?.gate === "sessions" ? selectChatRows(gateRows) : gateRows));
      }
      if (rows.length) runs.push({ label: e.generatedAt || "无时间戳", rows, machine: e.machine ?? null });
    }
    if (runs.length) source = "chain";
  }
  if (!runs.length) {
    // local layout: sibling stamp dirs (this dir excluded; appended below)
    const me = dir.split(/[\\/]/).pop();
    let stamps = [];
    try { stamps = readdirSync(resolve(dir, "..")).filter((n) => STAMP_DIR_RE.test(n) && n !== me).sort(); } catch { /* no parent */ }
    for (const s of stamps) {
      const g = runRowsOf(join(resolve(dir, ".."), s));
      if (g) runs.push({ label: s, rows: g.rows, machine: g.machine });
    }
    if (runs.length) source = "siblings";
  }
  // this run is always the last point — unless the chain's last entry already
  // IS this run (the two-strike script appends it before upload): relabel it
  // instead of drawing it twice. "The same run" is decided by this run's own
  // measured rows — every one of them found in the entry with the same
  // component, session kind and duration. It is a containment test, not an
  // equality of whole sets: the two sides are read from different scopes (a
  // chain entry may hold ③④⑤ where the directory holds ⑤ alone, or the
  // reverse), and comparing complete sets made them never match.
  const current = runRowsOf(dir);
  if (current) {
    const last = runs.length ? runs[runs.length - 1] : null;
    const key = (r) => `${r.component}|${r.sessionKind ?? ""}|${r.durationMs}`;
    // [SD-PERF] 7th metric (prompt-size) and the CLI compat window: a chain
    // entry written before perf-two-strike collected ⑦ carries none of its
    // rows, so this containment test failed on the four ⑦ rows alone and the
    // current run was appended a second time — every curve drew it twice and
    // the note read 此前 1 次采集 over a single run. Drop ⑦ rows from the
    // test so "the last entry IS this run" still holds; the ⑦ rows are then
    // grafted onto the relabelled entry below so the ⑦ curve keeps its point.
    const isPromptSizeRow = (r) => typeof r?.component === "string" && r.component.startsWith("prompt-size");
    const measuredKeys = new Set((last?.rows ?? []).filter((r) => typeof r.durationMs === "number" && !isPromptSizeRow(r)).map(key));
    const mine = current.rows.filter((r) => typeof r.durationMs === "number" && !isPromptSizeRow(r));
    const sameRun = mine.length > 0 && mine.every((r) => measuredKeys.has(key(r)));
    if (last && sameRun) {
      last.label = "本次";
      last.machine = last.machine || current.machine;
      const psRows = current.rows.filter(isPromptSizeRow);
      if (psRows.length > 0) last.rows = [...last.rows.filter((r) => !isPromptSizeRow(r)), ...psRows];
    } else {
      runs.push({ label: "本次", rows: current.rows, machine: current.machine });
    }
  }
  // machine split: keep this machine's runs (and machine-less legacy runs);
  // count what was dropped so the report says it, never silently.
  const currentMachine = current?.machine || null;
  const otherMachine = [];
  if (currentMachine) {
    const kept = [];
    for (const r of runs) {
      if (r.machine && r.machine !== currentMachine) otherMachine.push(r);
      else kept.push(r);
    }
    runs = kept;
  }
  return { runs, otherMachine, source };
})();
function historyValues(metricId, comp, kind) {
  // the same component+session in every run of the chain; measured values
  // only (a hang or a skipped round is a gap, not a reading).
  const out = [];
  // Rows stamped with a session kind are matched by it. A row from an older
  // doc carries only its position in the log, so it falls back to the
  // three-launch indexes the kind used to be read from (③ 0, ⑤ 1, ④ 2). ③ and
  // ⑤ share the `first` kind, so the caller says which of the two it wants.
  const legacyIndex = { firstCold: 0, firstChat: 1, warm: 2 }[kind];
  for (const run of history.runs) {
    if (run.label === "本次") continue;
    const r = run.rows.find((x) => x.component === comp && (
      kind === undefined
      || x.sessionKind === (kind === "firstCold" || kind === "firstChat" ? "first" : kind)
      || (x.sessionKind === undefined && x.sessionIndex === legacyIndex)
    ));
    if (r && typeof r.durationMs === "number" && r.verdict !== "hang") out.push(r.durationMs);
  }
  return out;
}
function curveValues(g) {
  const key = g.no === "①" ? 1 : g.no === "②" ? 2 : g.no === "③" ? 3 : g.no === "④" ? 4 : g.no === "⑤" ? 5 : g.no === "⑦" ? 7 : "5b";
  const out = historyValues(RUN_METRIC[key], RUN_COMP[key], RUN_SESSION_KIND[key]);
  if (g.big && typeof g.big.value === "number") out.push(g.big.value);
  return out;
}
// how many collected runs a curve is drawn over (this run included) — the
// hint under each card says it, so "n≥5" is a count the reader can verify.
const historyCount = (metricId, comp, sess) => historyValues(metricId, comp, sess).length + 1;
const historyNote = history.otherMachine.length
  ? `历史曲线取自本机（${machine}）的 ${history.runs.filter((r) => r.label !== "本次").length} 次采集，已排除 ${history.otherMachine.length} 次其他机器的采集（跨机器数值不可比）`
  : history.runs.length > 1
    ? `历史曲线取自本机（${machine}）此前 ${history.runs.length - 1} 次采集`
    : "";

// Regression / budget line, drawn only when it sits inside the plotted range
// (the mockup never squeezes a 160 s hang line into a 13 s chart).
function refLine(y, budget, label) {
  return `<line x1="6" y1="${y(budget)}" x2="294" y2="${y(budget)}" stroke="#d97706" stroke-dasharray="4 3"/>
  <text x="292" y="${(Number(y(budget)) - 4).toFixed(1)}" text-anchor="end" font-size="8" fill="#b45309">${esc(label)}</text>`;
}
function polylineOf(values, y, color) {
  const n = values.length;
  const xs = n === 1 ? [150] : values.map((_, i) => 24 + (262 * i) / (n - 1));
  const pts = values.map((v, i) => `${xs[i].toFixed(1)},${y(v)}`).join(" ");
  const dots = values.map((v, i) => `<circle cx="${xs[i].toFixed(1)}" cy="${y(v)}" r="3.2" fill="${color}"/>`).join("");
  return `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.2"/>${dots}`;
}
function bigSvg(g) {
  const W = 300, H = 86, baseY = 72, top = 14;
  const b = g.big;
  if (!b || b.value === null || b.value === undefined) {
    return `<svg viewBox="0 0 ${W} ${H}" width="300" height="86" role="img" aria-label="${esc(g.title)}曲线">
  <line x1="6" y1="${baseY}" x2="294" y2="${baseY}" stroke="#cbd5e1"/>
  <text x="150" y="48" text-anchor="middle" font-size="10" fill="#b91c1c">未采到（见下方说明）</text>
</svg>`;
  }
  const values = curveValues(g);
  const obs = disp(b).cls === "obs";
  // Reference line: the regression line when the row has a baseline (the
  // gate's `budget` is the hang line for a passed row), else the hang line.
  const budget = !obs && typeof b.judgedLine === "number" ? b.judgedLine
    : typeof b.budget === "number" && !obs ? b.budget : null;
  const maxV = Math.max(...values, budget ?? 0) * 1.08 || 1;
  const y = (v) => (baseY - (v / maxV) * (baseY - top)).toFixed(1);
  const line = budget !== null && budget <= Math.max(...values, 1) * 2.2
    ? refLine(y, budget, b.unit === "MB" ? `预算 ${Math.round(budget)}` : b.unit === "chars" ? `预算 ${fmtChars(budget)}` : `回归线 ${fmtMs(budget)}`)
    : "";
  const col = disp(b).cls === "bad" ? "#dc2626" : disp(b).cls === "warn" ? "#d97706" : "#1d4ed8";
  return `<svg viewBox="0 0 ${W} ${H}" width="300" height="86" role="img" aria-label="${esc(g.title)}曲线">
  <line x1="6" y1="${baseY}" x2="294" y2="${baseY}" stroke="#cbd5e1"/>
  ${line}
  ${polylineOf(values, y, col)}
  <text x="${values.length === 1 ? 150 : 286}" y="${(Number(y(values[values.length - 1])) - 9).toFixed(1)}" text-anchor="${values.length === 1 ? "middle" : "end"}" font-size="9" font-weight="700" fill="#0f172a">${esc(b.unit === "MB" ? fmtMB(b.value) : b.unit === "chars" ? fmtChars(b.value) : fmtMs(b.value))}</text>
</svg>`;
}

// Small-metric curve: the same polyline treatment over the same history
// chain as the big cards. `doc` is the gate JSON the row came from, which
// tells BOTH which metric file to look in and the session KIND the row was
// read under (③ -> firstCold, ④ -> warm, ⑤ -> firstChat). historyValues
// matches a history row by that kind. The earlier form passed the row's
// numeric launch index (`srcSess`) in its place, which matched no stamped
// row at all and drew every small curve as a single point.
function smallValues(row, doc) {
  // [SD-PERF] 7th metric: char rows come from the prompt-size doc — no session
  // kind, same metric id as the big row; history values are matched by
  // component alone (RUN_SESSION_KIND[7] is undefined).
  if (doc === promptSize) {
    const out = typeof row.value === "number" ? historyValues("7-prompt-size", row.comp, undefined) : [];
    if (typeof row.value === "number") out.push(row.value);
    return out;
  }
  const kind = doc === cold ? "firstCold" : doc === warm ? "warm" : doc === chat ? "firstChat" : null;
  const metricId = kind === "firstCold" ? "3-cold-start" : kind === "warm" ? "4-warm-start" : kind === "firstChat" ? "5-first-chat" : null;
  if (!metricId || typeof row.value !== "number") return typeof row.value === "number" ? [row.value] : [];
  const out = historyValues(metricId, row.comp, kind);
  out.push(row.value);
  return out;
}
function smallSvg(row, values) {
  const W = 300, H = 34, baseY = 28, top = 5;
  if (!values || !values.length) {
    return `<svg viewBox="0 0 ${W} ${H}" width="300" height="34" role="img" aria-label="${esc(row.name)} 无测量点"><line x1="6" y1="${baseY}" x2="294" y2="${baseY}" stroke="#cbd5e1"/><text x="150" y="20" text-anchor="middle" font-size="9" fill="#94a3b8">无测量点</text></svg>`;
  }
  const d = disp(row);
  // Same reference-line rule as bigSvg: regression line when a baseline exists.
  const budget = d.cls !== "obs" && typeof row.judgedLine === "number" ? row.judgedLine
    : typeof row.budget === "number" && d.cls !== "obs" ? row.budget : null;
  const maxV = Math.max(...values, budget !== null && budget <= Math.max(...values, 1) * 2.2 ? budget : 0) * 1.1 || 1;
  const y = (v) => (baseY - (v / maxV) * (baseY - top)).toFixed(1);
  const line = budget !== null && budget <= Math.max(...values, 1) * 2.2
    ? `<line x1="6" y1="${y(budget)}" x2="294" y2="${y(budget)}" stroke="#d97706" stroke-dasharray="4 3" opacity="0.7"/>`
    : "";
  const col = d.cls === "bad" ? "#dc2626" : d.cls === "warn" ? "#d97706" : row.isNew ? "#7c3aed" : "#0ea5e9";
  return `<svg viewBox="0 0 ${W} ${H}" width="300" height="34" role="img" aria-label="${esc(row.name)} 曲线">
  <line x1="6" y1="${baseY}" x2="294" y2="${baseY}" stroke="#cbd5e1"/>
  ${line}
  ${polylineOf(values, y, col)}
</svg>`;
}

function badge(cls) {
  const m = { ok: ["ok", "通过"], warn: ["warn", "回归预警"], bad: ["bad", "超时/超标"], skip: ["skip", "跳过"], obs: ["obs", "观测中"], miss: ["skip", "未采到"] };
  const [c, t] = m[cls] || ["skip", cls];
  return `<span class="r-badge ${c}">${esc(t)}</span>`;
}

// --- card rendering -----------------------------------------------------------
function hintOf(g) {
  const b = g.big;
  // A group whose big row is absent (an empty dir, a -SkipSmoke layout with
  // no install step, a gate JSON that failed to parse) has no big value and
  // no budget: say 未采到 instead of dereferencing null.
  if (!b || b.value === null || b.value === undefined) {
    return `大指标 · 未采到（本次无该指标的数据）· 点击展开 ${g.small.length} 条小指标曲线`;
  }
  const v = fmtVal(b);
  // The line to quote after the value: the regression line when the row has a
  // baseline (the gate's `budget` is the hang line for a passed row), else
  // the hang line.
  const line = typeof b.judgedLine === "number" ? b.judgedLine : b.budget;
  const lineTxt = typeof line === "number" ? `${Math.round(line / 1000)} s` : "—";
  switch (g.no) {
    case "①": return `大指标 · installer ${v} / ${typeof b.budget === "number" ? Math.round(b.budget) : "—"} · 点击展开 ${g.small.length} 条小指标曲线`;
    // ②'s "超时上限" is the hang line and nothing else. `line` above prefers
    // the regression line whenever a baseline exists, and quoting it as the
    // timeout limit mis-stated the gate: a 300 s budget with a 170 s baseline
    // rendered 238 s as the limit. The regression line is a separate fact and
    // is labelled as one.
    case "②": {
      // ②'s "超时上限" is the hang line, read from the row's own `budget`.
      // Unlike ③④⑤, ② never goes through judgeComponent (perf-verdict.mjs),
      // which is the only writer that puts the regression line into `budget`
      // for a `regression` row. Every install gate writes `budget = hangMs`
      // for ALL verdicts — perf-2-install-duration-win.ps1 (`budget = $hangMs`,
      // regression branch included), perf-2-install-duration-mac.sh
      // (`"budget":${HANG_MS}`) and perf-linux-binary-metrics.mjs
      // (`budget: hangMs` on its regression row) — and keep the baseline in a
      // separate `baselineMs`. So `b.budget` IS the hang line even for a
      // regressed row, and reading it here cannot quote the regression line
      // as the timeout limit. perf-one-click-reports.test.mjs pins this with a
      // `regression` ② row. (perf-budget.json has no `sessions.install` table,
      // so there is no budgetLine.hangMs to prefer.)
      const hangTxt = typeof b.budget === "number" ? `${Math.round(b.budget / 1000)} s` : "—";
      const regressionTxt = typeof b.regressionLine === "number"
        ? ` · 回归线（基线 × 容差）${Math.round(b.regressionLine / 1000)} s` : "";
      return `大指标 · ${esc(INSTALL_LABEL[instComp] ?? "安装时长")} ${v} / ${hangTxt}（超时上限）${regressionTxt} · 点击展开 ${g.small.length} 条小指标曲线`;
    }
    case "③": return `大指标 · 无数据冷启动 setup-ui-ready ${v} · startupFlow-enter → UI-PAINTED screen=setup · 展开 ${g.small.length} 条小指标曲线`;
    case "④": return `大指标 · 热启动 ui-ready ${v} · startupFlow-enter → UI-PAINTED screen=ready · 展开 ${g.small.length} 条小指标曲线`;
    case "⑤": return `大指标 · first-chat-e2e ${v} / ${lineTxt} · residual ${residual ?? "—"} ms · ${modelKindShort || "模型未知"} · 展开 ${g.small.length} 条小指标曲线`;
    case "⑤b": return `大指标 · later-chat-e2e ${v}（第 2 条消息整窗）· ${modelKindShort || "模型未知"} · 展开 ${g.small.length} 条小指标曲线`;
    // [SD-PERF] 7th metric: characters, observation only — no line to quote.
    case "⑦": return `大指标 · 首轮请求提示词 ${v}（system + history + tools）· 仅 hyperbot 后端 · 仅观测无数值线 · 展开 ${g.small.length} 条分项曲线`;
  }
}
function legendOf(g) {
  const name = {
    "①": "installer 总大小", "②": `安装耗时（${INSTALL_LABEL[instComp] ?? "安装时长"}）`,
    "③": "setup-ui-ready（startupFlow-enter → UI-PAINTED screen=setup）",
    "④": "ui-ready（warm · startupFlow-enter → UI-PAINTED screen=ready）",
    "⑤": "first-chat-e2e（run-enqueue-enter → first-chat-run-end）",
    "⑤b": "later-chat-e2e（第 2 条消息 run-enqueue-enter → first-chat-run-end）",
    "⑦": "prompt-size（首对话首轮请求发出前字符数）",
  }[g.no];
  const budgetCol = "#d97706";
  const kind = CHAT_GROUPS.has(g.no) && modelKindShort
    ? `<span class="r-model-kind${isMockBacked ? " is-mock" : ""}">${esc(modelKindShort)}</span>`
    : "";
  // [SD-PERF] 7th metric: observation only — there is NO line to draw, so the
  // legend must not claim a 上限线（hang） that does not exist.
  const lineLegend = g.no === "⑦"
    ? `<span><i style="background:#cbd5e1"></i>无数值线（仅观测）</span>`
    : `<span><i style="background:${budgetCol}"></i>${g.no === "①" ? "预算线" : g.big && typeof g.big.regressionLine === "number" ? "回归线（基线 × 容差）" : g.big && g.big.verdict === "regression" ? "回归线" : "上限线（hang）"}</span>`;
  return `${kind}<span><i style="background:#1d4ed8"></i>${esc(name)}</span>${lineLegend}`;
}

// [SD-PERF-小指标] (PR #2603 review, F16) The one line a card prints for a row
// it does not list but whose failure it still counts. The small-metric list
// exists to explain the big number; it is not the gate's verdict list. A
// hidden row that hangs therefore turns the row-level counters red without a
// word on the card — this line is that word.
function unlistedFailureLine(g) {
  const failing = g.unlistedFailures ?? [];
  if (failing.length === 0) return "";
  const names = failing.map((r) => `${r.comp} ${valText(r)}`).join("、");
  return `            <div class="r-card-hint" style="color:#b91c1c">另有 ${failing.length} 项不计入小指标表（嵌在已列分段内，或由整窗算出）：${esc(names)}。它们不是这个数的组成部分，但判定仍计入总结果。</div>`;
}

const cardsHtml = groups.map((g) => {
  const b = g.big;
  const rowsHtml = g.small.map((r) => {
    const unitTxt = r.unit === "MB" ? "MB" : r.unit === "count" ? "项" : r.unit === "chars" ? "字符" : "ms";
    const dot = r.isNew ? `<span class="newdot"></span>` : "";
    const extra = r.isNew ? " · 新增" : "";
    const vals = r.unit === "MB" ? (typeof r.value === "number" ? [r.value] : []) : smallValues(r, r.srcDoc);
    return `              <div class="r-subhead">${dot}${esc(r.name)}（${unitTxt}${extra}） <span class="r-val">${esc(valText(r))}</span></div>
              ${smallSvg(r, vals)}`;
  }).join("\n");
  return `          <div class="r-card">
            <div class="r-card-head"><span class="r-card-title">${esc(g.title)}</span>${badge(g.card)}</div>
            <div class="r-card-hint">${esc(hintOf(g))}</div>
${unlistedFailureLine(g)}
            ${bigSvg(g)}
            <div class="r-legend" style="font-size:10.5px">${legendOf(g)}</div>
            <details style="margin-top:8px">
              <summary style="cursor:pointer;font-size:11.5px;color:#1d4ed8;font-weight:600">小指标曲线（${g.small.length}）</summary>
${rowsHtml}
            </details>
          </div>`;
}).join("\n");

// --- ledger table -------------------------------------------------------------
function tableRow(r, isBig) {
  const dot = r.isNew ? `<span class="newdot"></span>` : "";
  const name = isBig ? `<b>${esc(r.name)}（总）</b>` : `├ ${dot}${esc(r.name)}`;
  const style = isBig ? "" : ' style="padding-left:20px"';
  // 备注 = how the number is computed. The gate's "no baseline … add a
  // measured baselineMs" line is tooling advice, not a calculation note — it
  // is replaced by the mockup's own wording (基线待校准). Real run notes
  // (blocked-by, missing-event) are still shown because they explain the row.
  const toolingNote = /no baseline for this component/i;
  const runNote = r.note && !toolingNote.test(r.note) ? ` ｜本次：${r.note}` : "";
  const tail = disp(r).cls === "obs" ? " ｜观测中：已有打点与判定，基线待真机样本校准后定线。" : "";
  // Every row of the chat groups states which kind of model produced it.
  const modelTag = CHAT_GROUPS.has(groupNoOf(r)) && modelKind
    ? `<span class="model-tag${isMockBacked ? " is-mock" : ""}">${esc(modelKind)}</span>${isMockBacked ? `：${MOCK_NOTE}。` : "。"}`
    : "";
  const how = `${modelTag}${esc(r.how + runNote + tail)}`;
  return `                <tr><td${style}>${name}</td><td class="num">${verdictHtml(r)}</td><td class="num">${esc(valText(r))}</td><td class="num">${esc(budText(r))}</td><td><span class="mono">${esc(r.span)}</span></td><td>${how}</td></tr>`;
}
// Which big metric a ledger row belongs to (①…⑤b); "" for a row outside every group.
function groupNoOf(row) {
  const g = groups.find((x) => x.judged?.includes(row) || [x.big, ...x.small].includes(row));
  return g ? g.no : "";
}
const ledgerHtml = groups.map((g) => {
  const head = `                <tr style="background:#eff6ff"><td colspan="6"><b>${esc(g.title)}</b> <span style="font-size:11px;color:#64748b">· 大指标</span></td></tr>`;
  const big = g.big ? tableRow(g.big, true) : "";
  const small = g.small.map((r) => tableRow(r, false)).join("\n");
  // [SD-PERF-小指标] (F16) A failing row the small-metric list does not carry
  // is still a row the gate judged, so it stays in the ledger — marked as not
  // being a part of the big number — rather than vanishing with the list.
  const hidden = (g.unlistedFailures ?? []).map((r) => {
    const tr = tableRow(r, false).replace("├ ", "├ 【不计入小指标表】");
    return tr;
  }).join("\n");
  return [head, big, small, hidden].filter(Boolean).join("\n");
}).join("\n");

// [SD-PERF-小指标] (2026-12-19, the owner's rule) The ledger note used to
// print the whole reconciliation — every partition part, every nested
// segment with its parent, and the model-removed app time. The owner's rules
// for the detail report apply here too, because the two reports must agree:
// a nested segment is not listed anywhere (「小指标只选在大指标范围内的」),
// and the model-removed app time is not shown (「软件自身耗时不保留」 — and
// with a mock model it is the whole window minus nothing). What stays is the
// one fact the note exists for: the window reconciled, or did not.
const noteHtml = (() => {
  if (!acct || !acct.complete) {
    return `分区对账：本次无完整分区明细。<br>表格中“观测中”= 已有打点与判定占位、基线待真机样本校准；skipped 为豁免证据匹配，不是漏测。`;
  }
  const modelText = `${esc(modelNames.join("、"))}${modelKind ? ` — ${esc(modelKind)}${isMockBacked ? `；${MOCK_NOTE}` : ""}` : ""}`;
  return `分区对账：首对话整窗 ${fmtMs(acct.windowMs)} 与互不重叠的分区之和一致（residual ${acct.residualMs} ms，由门禁核对，非 0 即判失败）；嵌套在分段内的段不列出、不参与求和。模型 ${modelText}。表格中“观测中”= 已有打点与判定占位、基线待阶段 2 真机样本校准；skipped 为豁免证据匹配，不是漏测。`;
})();

// --- overall badge ------------------------------------------------------------
const overallCls = nHang > 0 ? "bad" : nReg > 0 ? "warn" : nMiss > 0 ? "obs" : "ok";
const overallText = `七指标：${nPass} 通过 · ${nObs6} 观测中 · ${nHang} 挂死 · ${nReg} 回归${nMiss ? ` · ${nMiss} 未采到` : ""}`;
const ribbon = `数据：本机 perf-local 实测 ${esc(dir.split(/[\\/]/).pop())}（${esc(machine)}，${esc(genAt.replace(/\.\d+Z$/, "Z"))}）· 测试包 ${esc((size?.installer?.path || "").split(/[\\/]/).pop())} · 起止打点按 materials/用户口径-六指标起止打点.md：② ${esc(INSTALL_LABEL[instComp] ?? "安装时长")}（${esc((SPAN[instComp] ?? "").replace(/^[^:]*: /, ""))}）；③ startupFlow-enter → UI-PAINTED screen=setup；④ startupFlow-enter → UI-PAINTED screen=ready；⑤ / ⑤b run-enqueue-enter → first-chat-run-end。曲线每个点 = 一次本机采集，n 随采集次数增长。`;

// --- html ---------------------------------------------------------------------
const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Windows 安装包性能报告</title>
<style>
  :root { color-scheme: light; --line: #e2e8f0; --muted: #64748b; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #eef2f7; color: #0f172a;
         font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif; line-height: 1.6; }
  .wrap { max-width: 1180px; margin: 0 auto; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid var(--line); padding: 7px 9px; text-align: left; vertical-align: top; }
  td.num { font-family: ui-monospace, Menlo, Consolas, monospace; white-space: nowrap; }
  .scroll-x { overflow-x: auto; }
  .note { font-size: 12px; color: var(--muted); margin-top: 8px; }
  .newdot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: #7c3aed; margin-right: 4px; vertical-align: 1px; }
  .report-frame { border: 1px solid #cbd5e1; border-radius: 14px; overflow: hidden; background: #fff; box-shadow: 0 12px 28px rgba(15,23,42,.10); }
  .report-topbar { background: #0f172a; color: #e2e8f0; padding: 8px 16px; font-size: 12px; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
  .report-topbar .dots { display: inline-flex; gap: 5px; margin-right: 8px; }
  .report-topbar .dots i { width: 9px; height: 9px; border-radius: 50%; background: #475569; display: inline-block; }
  .report-body { padding: 20px 22px 26px; background: #f8fafc; }
  .report-body h4 { margin: 0 0 4px; font-size: 18px; }
  .report-sub { font-size: 12px; color: #64748b; margin-bottom: 14px; font-family: ui-monospace, Menlo, monospace; }
  .mock-ribbon { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; border-radius: 8px; padding: 6px 12px; font-size: 12px; margin-bottom: 14px; }
  .overall-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; margin-bottom: 16px; }
  .overall-badge { font-weight: 700; border-radius: 8px; padding: 5px 12px; font-size: 13px; }
  .overall-badge.ok { color: #166534; background: #dcfce7; }
  .overall-badge.warn { color: #92400e; background: #fef3c7; }
  .overall-badge.bad { color: #991b1b; background: #fee2e2; }
  .overall-badge.obs { color: #075985; background: #e0f2fe; }
  .overall-stat { font-size: 12px; color: #475569; }
  .overall-stat b { font-family: ui-monospace, Menlo, monospace; }
  /* model-kind markers — mock is deliberately loud so it cannot be skimmed past */
  .model-banner { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline; background: #fff7ed; border: 1px solid #fdba74; border-left: 4px solid #ea580c; border-radius: 8px; padding: 8px 12px; font-size: 12px; color: #7c2d12; margin-bottom: 14px; }
  .model-banner b { color: #9a3412; }
  .model-banner code { font-family: ui-monospace, Menlo, monospace; background: #ffedd5; padding: 0 4px; border-radius: 3px; }
  .model-kind-text { color: #ea580c; }
  .r-model-kind { font-size: 10.5px; font-weight: 700; padding: 1px 7px; border-radius: 999px; margin-right: 8px; background: #dcfce7; color: #166534; }
  .r-model-kind.is-mock { background: #ffedd5; color: #9a3412; border: 1px solid #fdba74; }
  .model-tag { display: inline-block; font-size: 10.5px; font-weight: 700; padding: 0 6px; border-radius: 4px; margin-right: 4px; background: #dcfce7; color: #166534; }
  .model-tag.is-mock { background: #ffedd5; color: #9a3412; border: 1px solid #fdba74; }
  .r-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
  @media (max-width: 980px) { .r-grid { grid-template-columns: 1fr 1fr; } }
  @media (max-width: 640px) { .r-grid { grid-template-columns: 1fr; } }
  .r-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 13px; }
  .r-card-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 6px; }
  .r-card-title { font-weight: 700; font-size: 13px; }
  .r-card-hint { font-size: 11px; color: #64748b; font-family: ui-monospace, Menlo, monospace; margin-bottom: 7px; word-break: break-all; }
  .r-badge { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; font-weight: 700; white-space: nowrap; }
  .r-badge.ok { background: #dcfce7; color: #166534; }
  .r-badge.skip { background: #e2e8f0; color: #475569; }
  .r-badge.warn { background: #fef3c7; color: #92400e; }
  .r-badge.bad { background: #fee2e2; color: #991b1b; }
  .r-badge.new { background: #ede9fe; color: #5b21b6; }
  .r-badge.obs { background: #e0f2fe; color: #075985; }
  .r-subhead { font-size: 11px; color: #64748b; margin: 6px 0 2px; font-weight: 600; display: flex; justify-content: space-between; gap: 8px; }
  .r-subhead .r-val { font-family: ui-monospace, Menlo, monospace; color: #0f172a; font-weight: 600; white-space: nowrap; }
  .r-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 11px; color: #64748b; margin-top: 4px; }
  .r-legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
  .ledger { margin-top: 12px; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; }
  .ledger-title { font-size: 12px; font-weight: 600; margin-bottom: 6px; }
  .ledger table { font-size: 11.5px; }
  .ledger th, .ledger td { padding: 4px 7px; }
  .ledger .mono { display: inline-block; font-size: 10.5px; line-height: 1.55; color: #0f172a; word-break: break-word; overflow-wrap: anywhere; }
  .ok-text { color: #15803d; font-weight: 600; }
  .new-text { color: #6d28d9; font-weight: 600; }
  footer { margin-top: 28px; color: #94a3b8; font-size: 11px; text-align: center; }
</style>
</head>
<body>
<div class="wrap">
  <div class="report-frame">
    <div class="report-topbar">
      <span><span class="dots"><i></i><i></i><i></i></span>win安装包性能报告.html</span>
      <span>${esc(machine)} · Hyperbot · ${esc(genAt.replace(/\.\d+Z$/, "Z"))}</span>
    </div>
    <div class="report-body">
      <h4>Windows 安装包性能报告</h4>
      <div class="report-sub">machine ${esc(machine)} · backend ${esc(backend)} (version.json agentBackend) · fixture ${esc(fixture)} · perf-budget.json ${esc(budgetVersion)}</div>
      <div class="mock-ribbon">${ribbon}</div>
${isMockBacked ? `      <div class="model-banner">
        <b>⚠ ⑤ 首对话 / ⑤b 后续对话：${esc(modelKind)}</b>
        <span>${isMock
          ? `本次模型为 <code>${esc(uniq(mockNames).join("、"))}</code>（采集脚本在本机起的打桩服务，模型段 ${fmtMs(acct.modelMs)} 即返回）。${MOCK_NOTE}。`
          : `本次 ${acct.modelCalls} 次模型调用中，<code>${esc(uniq(mockNames).join("、"))}</code> 为采集脚本在本机起的打桩服务，<code>${esc(uniq(realNames).join("、"))}</code> 为真实模型。${MOCK_NOTE}。`}</span>
        <span>Hyperbot 运行时为安装包内嵌的真实版本（fixture ${esc(fixture)}）；安装、启动、卸载均为真实流程，${isMock ? "仅模型为打桩" : "仅模型中的一部分为打桩"}。</span>
      </div>` : ""}

      <div class="overall-bar">
        <span class="overall-badge ${overallCls}">${esc(overallText)}</span>
        <span class="overall-stat">后端 <b>${esc(backend)}</b></span>
        <span class="overall-stat">分区对账 residual <b>${residual ?? "—"} ms</b></span>
        <span class="overall-stat">hang 失败项 <b>${hangRows}</b></span>
        <span class="overall-stat">观测中（基线待校准）<b>${obsRows}</b></span>
        <span class="overall-stat">regression 行 <b>${regRows}</b></span>
        ${modelKind ? `<span class="overall-stat">对话模型 <b class="${isMockBacked ? "model-kind-text" : ""}">${esc(modelKind)}</b></span>` : ""}
      </div>

      <!-- ===== BLOCK 1: big metric curves ===== -->
      <div class="section-title" style="font-size:15px;font-weight:700;margin:18px 0 8px;color:#0f172a">一、大指标曲线图 <span style="font-weight:400;font-size:11.5px;color:#64748b">（点击卡片展开 / 收起该指标下的小指标曲线）</span></div>
      ${historyNote ? `<p class="hint" style="margin:0 0 8px">${esc(historyNote)}；本次值始终为最右侧一点。</p>` : ""}

      <div class="r-grid">
${cardsHtml}
      </div>

      <!-- ===== BLOCK 2: current test table ===== -->
      <div class="section-title" style="font-size:15px;font-weight:700;margin:22px 0 8px;color:#0f172a">二、当前测试表格 <span style="font-weight:400;font-size:11.5px;color:#64748b">（先大指标，再小指标；大指标行在前，小指标缩进跟随；“起止打点”为真实日志事件/取值口径，“备注”说明怎么算出来）</span></div>

      <div class="ledger" style="margin-top:0">
        <div class="scroll-x">
          <table>
            <thead><tr><th style="width:15%">指标</th><th style="width:6%">判定</th><th style="width:9%">本次值</th><th style="width:11%">预算 / 基线</th><th style="width:26%">起止打点</th><th>备注（计算方式）</th></tr></thead>
            <tbody>
${ledgerHtml}
            </tbody>
          </table>
        </div>
        <div class="note">${noteHtml}</div>
      </div>
    </div>
  </div>
  <footer>perf-report-plan.mjs · 单文件离线报告 · 数据目录 ${esc(dir)}</footer>
</div>
</body>
</html>
`;

outPath = outPath || join(dir, "win安装包性能报告.html");
writeFileSync(outPath, html);
console.log(`perf-report-plan: ${outPath} (${(Buffer.byteLength(html) / 1024).toFixed(1)}KB) · ${overallText} · hang rows ${hangRows} · obs rows ${obsRows} · reg rows ${regRows}`);
