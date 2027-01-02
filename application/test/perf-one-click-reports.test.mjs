// --- the one-click chain writes the plan report FIRST ---------------------------------
//
// The owner reads ONE file after a one-click run: the six-metric report
// (perf-report-plan.mjs — big-metric cards, then the ledger with each
// metric's start/end marks, and the mock/real-model label on every chat
// number). The detailed renderer (perf-report-html.mjs) is kept for its log
// evidence panels, but it is no longer what the default file name opens onto.
//
// Both renderers read the same JSONs; what matters is which one owns the
// default name and that BOTH are produced, on BOTH platforms. A revert that
// drops the plan renderer leaves the owner opening the detailed report and
// reading verdicts off a layout that is not the one they signed off on. The
// .ps1 cannot execute on every host that runs the suite, so these pin
// STRUCTURE — the invariants are textual (which renderer, which --out, which
// order), and a later edit that changes any of them is a change someone has
// to look at.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const chainPs1 = readFileSync(join(here, "scripts", "perf-local-metrics-win.ps1"), "utf8");
const chainSh = readFileSync(join(here, "scripts", "perf-local-metrics.sh"), "utf8");
const plan = readFileSync(join(here, "scripts", "perf-report-plan.mjs"), "utf8");
const budgetFile = JSON.parse(readFileSync(join(here, "scripts", "perf-budget.json"), "utf8"));
const PLAN = join(here, "scripts", "perf-report-plan.mjs");

// Run the plan renderer on a real directory (a temp dir holding the gate JSONs
// the test writes) and return its HTML, so behaviour — not just source text —
// can be asserted. The renderer must never be exercised on the owner's real
// run dir from a test.
function render(dirOfRun) {
  const out = join(dirOfRun, "..", "plan-out.html");
  const r = spawnSync(process.execPath, [PLAN, dirOfRun, "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, `perf-report-plan.mjs must exit 0 (stderr: ${r.stderr})`);
  return readFileSync(out, "utf8");
}
// One synthetic warm-start gate doc with the shape the real gate writes:
// a budgetSource pointing at the repo's perf-budget.json, so the renderer
// resolves baselines from the same file the gate would have used.
function warmDoc(rows) {
  return {
    machine: "test-machine", generatedAt: "2026-12-17T00:00:00.000Z", kind: "warm-start",
    toleranceRatio: budgetFile.toleranceRatio, budgetSource: join(here, "scripts", "perf-budget.json"),
    mode: "full", rows, exitCode: 0,
  };
}
// Written exactly as judgeComponent writes a row: a `regression` row carries
// the regression line (baseline × tolerance) in `budget`, every other row the
// hang line.
const row = (component, sessionIndex, verdict, durationMs, sessionKind = "warm") => {
  const line = budgetFile.sessions[sessionKind][component];
  const budget = verdict === "regression" ? Math.round(line.baselineMs * budgetFile.toleranceRatio) : line.hangMs;
  return { component, sessionIndex, verdict, durationMs, budget, sessionKind };
};

const DEFAULT_NAME = "win安装包性能报告.html";
const DETAIL_NAME = "win安装包性能报告-详细版.html";

test("one-click: the plan renderer owns the default report name, on both platforms", () => {
  // Windows: the plan renderer is invoked with no --out, so it writes its own
  // default (the Chinese-named report); the detailed renderer is given the
  // "-详细版" name explicitly and so can never overwrite the plan report.
  assert.match(chainPs1, /perf-report-plan\.mjs"\) \$out \}/,
    "the win chain must run perf-report-plan.mjs on the output dir with no --out (it owns the default name)");
  assert.match(chainPs1, /perf-report-html\.mjs"\) \$out --out \$detailPath/,
    "the win chain must send the detailed renderer to its own --out path");
  assert.ok(chainPs1.indexOf("perf-report-plan.mjs") < chainPs1.indexOf("perf-report-html.mjs"),
    "the plan report must be built first: if the detailed renderer ever fails, the one file the owner opens is already on disk");

  // The "-详细版" suffix must be spelled as code points (ps1-static-guard
  // forbids non-ASCII in a .ps1), and must decode to the intended suffix.
  const nums = /0x2D,0x8BE6,0x7EC6,0x7248/.exec(chainPs1);
  assert.ok(nums, "the detailed suffix must be spelled as code points, not as a literal");
  const decoded = String.fromCodePoint(...nums[0].split(",").map((h) => parseInt(h, 16)));
  assert.equal(decoded, "-详细版", "the code points must decode to the intended suffix");
  assert.match(chainPs1, /\$script:ReportFileName = \$script:ReportBaseName \+ "\.html"/,
    "the printed default name must be the base name + .html, built from the same code points");

  // macOS: same two renderers, same two names, plan first.
  assert.match(chainSh, /perf-report-plan\.mjs" "\$OUT"/,
    "the mac chain must run perf-report-plan.mjs on the output dir");
  assert.ok(chainSh.includes(`--out "$OUT/${DETAIL_NAME}"`),
    "the mac chain must send the detailed renderer to the -详细版 name");
  assert.ok(chainSh.indexOf("perf-report-plan.mjs") < chainSh.indexOf("perf-report-html.mjs"),
    "the plan report must be built first on macOS too");
});

test("one-click: the plan renderer writes the same default name the chains print", () => {
  // The chains print the path they promise at the "done" step; the renderer
  // must actually write that name, or the printed path is a file that is
  // not there.
  const m = /outPath = outPath \|\| join\(dir, "([^"]+)"\);/.exec(plan);
  assert.ok(m, "perf-report-plan.mjs must keep a default output name");
  assert.equal(m[1], DEFAULT_NAME,
    "the plan renderer's default name must be the one both one-click chains print at their done step");
  assert.ok(chainSh.includes(`report: $OUT/${DEFAULT_NAME}`),
    "the mac chain's done step must print the plan report's name");
  assert.ok(chainPs1.includes("done - report: $(Join-Path $out $script:ReportFileName)"),
    "the win chain's done step must print the plan report's name");
});

test("one-click: the detailed renderer is told its name explicitly and never writes the default", () => {
  // If someone removes the --out from the detailed invocation, BOTH
  // renderers write the same file and whichever ran last wins — the detailed
  // report would silently replace the one the owner reads.
  const detailInvocationsPs1 = chainPs1.match(/perf-report-html\.mjs"\) \$out[^}\n]*/g) || [];
  assert.equal(detailInvocationsPs1.length, 1, "exactly one detailed invocation in the win chain");
  assert.match(detailInvocationsPs1[0], /--out \$detailPath/,
    "the win detailed invocation must pass --out");
  const detailInvocationsSh = chainSh.match(/perf-report-html\.mjs" "\$OUT"[^|]*/g) || [];
  assert.equal(detailInvocationsSh.length, 1, "exactly one detailed invocation in the mac chain");
  assert.ok(detailInvocationsSh[0].includes(`--out "$OUT/${DETAIL_NAME}"`),
    "the mac detailed invocation must pass --out with the -详细版 name");
});

test("plan renderer: history curves read through the shared module, never a hard-coded -win file", () => {
  // The curve samples used to be read by a literal `perf-3-cold-start-win.json`
  // path, so a directory produced on macOS (whose files carry `-mac`) drew
  // the current run alone and silently lost every earlier point. Reading
  // through readMetricDoc resolves any platform's naming.
  assert.match(plan, /import \{[^}]*\breadMetricDoc\b[^}]*\} from "\.\/lib\/perf-metrics-files\.mjs";/,
    "the plan renderer must read metric docs through the shared module");
  assert.ok(!/perf-\d-[a-z-]+-win\.json/.test(plan),
    "no metric file name may be hard-coded with a -win suffix in the plan renderer");
  assert.match(plan, /readMetricDoc\(dir, "history"\)/,
    "the history chain must be read through the shared module too (perf-history-<plat>.json or legacy trend.json)");
});

test("plan renderer: a run from another machine is dropped from the curve and counted", () => {
  // Durations across hardware are not deltas. The machine split must keep
  // this machine's runs, drop the others, and COUNT them so the report can
  // say how many it dropped — never silently.
  assert.match(plan, /r\.machine && r\.machine !== currentMachine/,
    "the machine split must drop runs whose machine tag differs from the current run's");
  assert.match(plan, /已排除 \$\{history\.otherMachine\.length\} 次其他机器的采集/,
    "the history note must state how many other-machine runs were excluded");
});

test("plan renderer: every chat number carries the mock / real-model label", () => {
  // 「如果是mock需要标注出来 避免误解」 — the label is decided from the
  // model names the gate recorded, never hard-coded, and it is THREE states:
  // a run that mixed a mock with a real provider must say so as well.
  for (const flag of ["isMock", "isMixed", "isReal", "isMockBacked"]) {
    assert.ok(plan.includes(`const ${flag} =`),
      `the model-kind decision must define ${flag}`);
  }
  assert.match(plan, /\/mock\/i\.test\(n\)/,
    "mock must be recognised by name from the recorded modelNames");
  assert.match(plan, /model-tag/,
    "the ledger rows for chat metrics must carry the model tag");
  assert.match(plan, /model-banner/,
    "a mock-backed run must show the banner at the top of the report");
  assert.match(plan, /isMockBacked \? "model-kind-text" : ""/,
    "the summary cell's model kind must be highlighted only when a mock was involved");
});

// --- F17: the direct run must not leave its own log in the install tree ---------------
//
// The CI smoke launches the INSTALLED exe (direct run, no copy), so the
// packaged shell writes its log into <install>\logs\shell.log. The uninstaller
// then removes what it installed and leaves that log behind, and D7's residue
// check reads it as "the uninstall left data behind" — Package run 50040858093
// failed exactly there ("install dir still holds 2 entries (1 files, 61
// bytes)"). The residue is the smoke's, not the uninstaller's, so the smoke
// removes the log it wrote and nothing else; the residue checker's rule (any
// entry is residue) stays as strict as it was.
const smoke = readFileSync(join(here, "scripts", "perf-smoke-win.ps1"), "utf8");

test("F17: the direct run removes the log it wrote into the install tree", () => {
  assert.match(smoke, /if \(\$directRun -and \$Keep -ne "1"\) \{/,
    "the removal must be scoped to the direct run and skipped under KEEP=1");
  assert.match(smoke, /Join-Path \(Join-Path \$installRoot "logs"\) \$logName/,
    "the removal must target <install>\\logs, which is where a packaged shell keeps shell.log");
  const names = /@\(("shell\.log"(?:, "shell\.log\.1")?)\)/.exec(smoke);
  assert.ok(names, "the removal must name the shell log files explicitly");
  assert.equal(names[1], '"shell.log", "shell.log.1"',
    "only the shell log and its rotation backup may be removed from the install tree — never a wildcard, never the logs dir itself");
});

test("F17: the install tree is still never swept as a whole", () => {
  // The fix must not have turned into "delete the install tree's logs folder"
  // or "recurse under the install root": the uninstaller owns that tree, and
  // a recursive delete here would hide a real residue the check exists to see.
  // Cut the block at its real end: the KEEP branch that follows it. (Cutting
  // at the first "\n  }\n" ran past the block into Cleanup's throwaway wipe,
  // which legitimately recurses — into $SmokeDir, never the install tree.)
  const block = smoke.slice(smoke.indexOf("if ($directRun -and $Keep -ne \"1\") {"));
  const body = block.slice(0, block.indexOf("  if ($Keep -eq \"1\") {"));
  assert.ok(!/-Recurse/.test(body), "the removal must not recurse under the install tree");
  assert.ok(!/Remove-Item[^\n]*-Path\s+"?\$installRoot"?\s/.test(body), "the install root itself must never be removed by the smoke");
  assert.match(body, /Remove-Item -LiteralPath \$smokeLog -Force/,
    "the removal must address the one log file by its literal path");
});

// --- review 2 / review 3: the plan renderer on a real directory -------------------------
//
// Both were reported on PR #2603 by reading the source: (2) hintOf read
// g.big.budget for groups ① and ⑤ without a null check, so a run dir without
// those gate JSONs crashed the whole report; (3) mkRow only honoured a
// baselineMs carried ON the gate row, but the gate never writes one — an `ok`
// row carries the hang line whether or not a baseline exists — so every row
// with a real baseline rendered as 观测中 / 待定线. These tests run the
// renderer on a synthetic dir instead of reading its source.

test("plan renderer: an empty run dir renders every group as 未采到 instead of crashing", () => {
  const tmp = mkdtempSync(join(tmpdir(), "perf-plan-empty-"));
  try {
    const html = render(tmp);
    assert.match(html, /<title>Windows 安装包性能报告<\/title>/, "the report skeleton must still be written");
    const unmeasured = html.match(/大指标 · 未采到（本次无该指标的数据）/g) || [];
    assert.equal(unmeasured.length, 7, "all seven groups (①②③④⑤⑤b⑦) must say 未采到 — one per card");
    assert.doesNotMatch(html, /TypeError|Cannot read properties/, "no exception text may leak into the report");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer: a -SkipSmoke layout (no install / chat step) renders without ① or ⑤", () => {
  // -SkipSmoke produces a dir with only the launch gates: no installer-size
  // doc, no chat doc. Group ① used to dereference a null big row here.
  const tmp = mkdtempSync(join(tmpdir(), "perf-plan-skip-"));
  try {
    writeFileSync(join(tmp, "perf-4-warm-start-win.json"), JSON.stringify(warmDoc([
      row("ui-ready", 2, "ok", 13841),
      row("runner-ready", 2, "ok", 268),
    ])));
    const html = render(tmp);
    assert.match(html, /大指标 · 热启动 ui-ready 13\.84 s/, "group ④ must render its measured value");
    assert.match(html, /大指标 · 未采到（本次无该指标的数据）/, "the groups with no gate JSON must say 未采到");
    assert.doesNotMatch(html, /installer NaN|NaN \/ NaN/, "no NaN may be printed for a missing big row");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer: a row with a baseline in the budget file is 通过 with its regression line, not 观测中", () => {
  // runner-ready in the WARM table has baselineMs 320 → regression line
  // 320 × 1.4 = 448. The gate row carries only the hang line (30000) for an
  // `ok` verdict, exactly as judgeComponent writes it.
  const tmp = mkdtempSync(join(tmpdir(), "perf-plan-baseline-"));
  try {
    const baseline = budgetFile.sessions.warm["runner-ready"].baselineMs;
    const line = Math.round(baseline * budgetFile.toleranceRatio);
    writeFileSync(join(tmp, "perf-4-warm-start-win.json"), JSON.stringify(warmDoc([
      row("ui-ready", 2, "ok", 13841),            // no baseline in the budget file
      row("runner-ready", 2, "ok", 268),          // baseline 320
      row("memory-graph-ready", 2, "regression", 1701), // baseline 647 → regression row
    ])));
    const html = render(tmp);
    // the row with a baseline: 通过, and the budget column names the baseline.
    // Grab the runner-ready ledger row (from its name to the next </tr>) so
    // the three cells are asserted on the SAME row, not anywhere in the page.
    const runnerRow = /<tr><td[^>]*>├ runner-ready<\/td>.*?<\/tr>/.exec(html);
    assert.ok(runnerRow, "the runner-ready ledger row must be present");
    assert.match(runnerRow[0], /<span[^>]*>通过<\/span>/, "runner-ready must read 通过 (it has a baseline)");
    assert.match(runnerRow[0], /<td class="num">268 ms<\/td>/, "the measured value must be shown unchanged");
    assert.ok(runnerRow[0].includes(`≤ ${line} ms（基线 ${baseline} ms × 1.4）`),
      "the regression line must be baseline × toleranceRatio from the budget file");
    // the row with NO baseline stays 观测中 / 待定线
    const uiRow = /<tr><td><b>热启动（总）<\/b><\/td>.*?<\/tr>/.exec(html);
    assert.ok(uiRow, "the ④ big row must be present");
    assert.match(uiRow[0], /<span[^>]*>观测中<\/span>/, "ui-ready has no baseline in the budget file and must stay 观测中");
    assert.match(uiRow[0], /待定线（hang 180 s）/, "a no-baseline row quotes its hang line");
    // the regression row still shows the regression line the gate computed
    assert.match(html, /≤ 906 ms（回归线）/, "a regression row keeps the gate's own regression line");
    // the small-metric chart must be scaled by the regression line, not the
    // 30 s hang line: with max ≈ 448 ms the 268 ms point sits mid-chart
    // (cy well above the 28px baseline). Scaled by the hang line it would be
    // crushed onto the baseline (cy ≈ 27.8) — the "looks measured, means
    // nothing" shape.
    const chart = /aria-label="runner-ready 曲线">([\s\S]*?)<\/svg>/.exec(html);
    assert.ok(chart, "the runner-ready small-metric chart must be present");
    assert.match(chart[1], /stroke="#d97706" stroke-dasharray="4 3"/, "a reference line must be drawn for a row with a baseline");
    const cy = Number(/<circle cx="150\.0" cy="([\d.]+)"/.exec(chart[1])?.[1]);
    assert.ok(Number.isFinite(cy) && cy < 22,
      `the data point must be plotted against the regression line (cy ${cy} should sit mid-chart, not on the baseline)`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// --- PR #2603 review, item 2: the plan renderer on non-Windows input shapes -------------
//
// Reported by reading the source: the renderer assumed a Windows input shape.
// It read only top-level `rows`, picked sessions by hard-coded indexes 0/2/1,
// and renamed every ② row to 向导计时 / `install-wizard`. Each test below
// runs the REAL renderer on a directory written in one of the shapes the
// chains actually produce, and asserts the measured value AND the correct
// label — not an empty card and not Windows-specific text.
const budgetPath = join(here, "scripts", "perf-budget.json");
const docBase = { machine: "test-machine", generatedAt: "2026-12-18T00:00:00.000Z", toleranceRatio: budgetFile.toleranceRatio, budgetSource: budgetPath, mode: "full", exitCode: 0 };
// a ③ (first) row exactly as the desktop gate writes it: sessionKind first,
// sessionIndex = the launch's position in the log
const firstRow = (component, sessionIndex, durationMs) => ({ component, sessionIndex, verdict: "ok", durationMs, budget: 30000, sessionKind: "first" });
const warmRow = (component, durationMs) => ({ component, verdict: "ok", durationMs, budget: 30000, sessionKind: "warm" });
const tmpDir = (tag) => mkdtempSync(join(tmpdir(), `perf-plan-${tag}-`));
const write = (dir, name, doc) => writeFileSync(join(dir, name), JSON.stringify(doc));
// the one ledger row (from its name to the end of the row) for a component
const ledgerRow = (html, label) => {
  const m = new RegExp(`<tr><td[^>]*>${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}<\\/td>.*?<\\/tr>`).exec(html);
  assert.ok(m, `the ledger row "${label}" must be present`);
  return m[0];
};

test("plan renderer (a): a Linux doc whose rows live under sessions[] renders its measured values", () => {
  // Linux's api-only gate writes the D3 `sessions` array, not `rows`.
  const tmp = tmpDir("linux-sessions");
  try {
    write(tmp, "perf-3-cold-start-linux.json", { ...docBase, sessions: [{ kind: "first", rows: [firstRow("wizard-ui-ready", 0, 40648), firstRow("agent-ready", 0, 3300)] }] });
    write(tmp, "perf-4-warm-start-linux.json", { ...docBase, sessions: [{ kind: "warm", rows: [warmRow("ui-ready", 13841), warmRow("runner-ready", 268)] }] });
    write(tmp, "perf-5-first-chat-linux.json", { ...docBase, sessions: [{ kind: "first", rows: [{ component: "first-chat-e2e", verdict: "ok", durationMs: 3272, budget: 180000, sessionKind: "first" }] }] });
    const html = render(tmp);
    assert.match(html, /大指标 · 无数据冷启动 setup-ui-ready 40\.65 s/, "③ must render its measured value from sessions[]");
    assert.match(html, /大指标 · 热启动 ui-ready 13\.84 s/, "④ must render its measured value from sessions[]");
    assert.match(html, /大指标 · first-chat-e2e 3\.27 s/, "⑤ must render its measured value from sessions[]");
    // ①②⑤b⑦ have no doc in this dir and legitimately read 未采到; the three
    // that DO have sessions[] data must not.
    const unmeasured = html.match(/大指标 · 未采到（本次无该指标的数据）/g) || [];
    assert.equal(unmeasured.length, 4,
      "exactly ①②⑤b⑦ may be 未采到 — the sessions[] docs for ③④⑤ must not read as 未运行");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (b): a legacy sessions.json holding all three metrics still renders", () => {
  // Before the split, all three metrics read ONE `sessions.json`.
  const tmp = tmpDir("legacy-sessions");
  try {
    write(tmp, "sessions.json", {
      ...docBase,
      sessions: [
        { kind: "first", rows: [firstRow("wizard-ui-ready", 0, 6167)] },
        { kind: "first", rows: [{ component: "first-chat-e2e", verdict: "ok", durationMs: 2500, budget: 180000, sessionKind: "first", sessionIndex: 1 }] },
        { kind: "warm", rows: [{ ...warmRow("ui-ready", 1577), sessionIndex: 2 }] },
      ],
    });
    const html = render(tmp);
    assert.match(html, /大指标 · 无数据冷启动 setup-ui-ready 6\.17 s/, "③ must come from the legacy doc");
    assert.match(html, /大指标 · 热启动 ui-ready 1\.58 s/, "④ must come from the legacy doc");
    assert.match(html, /大指标 · first-chat-e2e 2\.5 s/, "⑤ must come from the legacy doc");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (c): the macOS two-session layout renders ④ instead of an empty card", () => {
  // A macOS log holds two launches — round 0 and the warm one — so there is no
  // launch at index 2. Selecting ④ by sessionIndex === 2 matched nothing.
  const tmp = tmpDir("mac-two-session");
  try {
    write(tmp, "perf-3-cold-start-mac.json", { ...docBase, rows: [firstRow("wizard-ui-ready", 0, 11270), firstRow("agent-ready", 0, 2100)] });
    write(tmp, "perf-4-warm-start-mac.json", { ...docBase, rows: [{ ...warmRow("ui-ready", 2900), sessionIndex: 1 }, { ...warmRow("runner-ready", 300), sessionIndex: 1 }] });
    write(tmp, "perf-5-first-chat-mac.json", { ...docBase, rows: [{ component: "first-chat-e2e", verdict: "ok", durationMs: 4100, budget: 180000, sessionKind: "first", sessionIndex: 0 }] });
    const html = render(tmp);
    assert.match(html, /大指标 · 热启动 ui-ready 2\.9 s/, "④ must be selected by its warm kind, whatever index the launch has");
    assert.match(html, /大指标 · 无数据冷启动 setup-ui-ready 11\.27 s/, "③ stays the no-user-data launch");
    assert.match(html, /大指标 · first-chat-e2e 4\.1 s/, "⑤ is read from its own doc even though it shares the first kind with ③");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (d): a macOS install-dit row is labelled as the ditto copy, not as wizard time", () => {
  const tmp = tmpDir("mac-install-dit");
  try {
    write(tmp, "perf-2-install-duration-mac.json", { ...docBase, kind: "install", installer: "ScienceDiscovery.dmg", rows: [{ component: "install-dit", durationMs: 28000, verdict: "ok", budget: 300000, sessionKind: "install" }] });
    const html = render(tmp);
    assert.match(html, /大指标 · macOS ditto 拷入 28 s/, "② must name the branch it measured");
    const row = ledgerRow(html, "<b>安装时长（macOS ditto 拷入）（总）</b>");
    assert.match(row, /<td class="num">28 s<\/td>/, "the measured ditto duration must be shown");
    assert.match(row, /ditto 开始 → ditto 退出/, "the span must be the ditto one");
    assert.match(row, /ditto 把 \.app 拷入目标目录的墙钟/, "the how must describe the ditto copy");
    // The banner states each metric's marks; ②'s must be the ditto ones, not
    // the Windows wizard's. The only permitted mention of the wizard is the
    // silent branch's own note that it is a different quantity.
    assert.doesNotMatch(html, /② 向导计时|安装时长（向导计时）|sd-install-wizard-tick/,
      "a mac install must not be labelled or described as the Windows wizard");
    assert.match(html, /② macOS ditto 拷入（ditto 开始 → ditto 退出/, "the banner's ② marks must follow the measured branch");
    assert.match(html, /安装耗时（macOS ditto 拷入）/, "the legend must follow the measured branch");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer: ② quotes the hang line as its timeout limit and labels the regression line separately", () => {
  // PR #2603 review, item 3. The ② summary quoted `judgedLine` as 超时上限,
  // and for a row WITH a baseline that is the regression line (baseline ×
  // tolerance), not the hang line: a 300 s budget with a 170 s baseline
  // rendered 238 s as the timeout limit. The budget file ships no ② baseline
  // yet, so the test supplies its own to exercise the branch.
  const tmp = tmpDir("install-baseline");
  try {
    const budget = {
      toleranceRatio: 1.4,
      sessions: { install: { "install-wizard": { hangMs: 300000, baselineMs: 170000 } } },
    };
    const budgetFile = join(tmp, "perf-budget.json");
    writeFileSync(budgetFile, JSON.stringify(budget));
    write(tmp, "perf-2-install-duration-win.json", {
      ...docBase, budgetSource: budgetFile,
      // as judgeComponent writes an `ok` row: the hang line in `budget`
      rows: [{ component: "install-wizard", durationMs: 150000, verdict: "ok", budget: 300000, sessionKind: "install" }],
    });
    const html = render(tmp);
    assert.match(html, /大指标 · 向导计时 150 s \/ 300 s（超时上限）/,
      "the timeout limit must be the hang line, never the regression line");
    assert.doesNotMatch(html, /238 s（超时上限）/,
      "the regression line (170 s × 1.4) must not be presented as the timeout limit");
    assert.match(html, /回归线（基线 × 容差）238 s/, "the regression line is stated as its own labelled fact");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer: the other install branches keep their own labels too", () => {
  // The same rule for the remaining two names the gates write.
  const nsis = tmpDir("install-nsis");
  try {
    write(nsis, "perf-2-install-duration-win.json", { ...docBase, rows: [{ component: "install-nsis", durationMs: 76000, verdict: "ok", budget: 300000, sessionKind: "install" }] });
    const html = render(nsis);
    assert.match(html, /大指标 · 静默 \/S 计时 76 s/, "the silent branch is named as the silent branch");
    assert.doesNotMatch(html, /② 向导计时|安装时长（向导计时）|sd-install-wizard-tick/,
      "a silent install must not be labelled or described as the Windows wizard");
    assert.match(html, /安装耗时（静默 \/S 计时）/, "the legend must follow the measured branch");
  } finally {
    rmSync(nsis, { recursive: true, force: true });
  }
  const linux = tmpDir("install-extract");
  try {
    write(linux, "perf-2-install-duration-linux.json", { ...docBase, rows: [{ component: "install-extract", durationMs: 9500, verdict: "ok", budget: 300000, sessionKind: "install" }] });
    const html = render(linux);
    assert.match(html, /大指标 · Linux 解包 9\.5 s/, "the Linux branch is named as the extract");
    assert.match(ledgerRow(html, "<b>安装时长（Linux 解包）（总）</b>"), /ScienceDiscovery extract --to &lt;dir&gt;/,
      "the Linux span names the real command");
  } finally {
    rmSync(linux, { recursive: true, force: true });
  }
});

// --- Windows three-launch layout: ⑤ must read the launch that carried the chat ---
// A desktop ⑤ doc stacks every launch's rows. On Windows the first launch in
// the log is round 0 — no user data, no chat, every ⑤ row `skipped` with a
// null duration — and the first chat happens in the launch after it. A row
// lookup that stops at the first match reads round 0.
const chatRow = (component, sessionIndex, sessionKind, durationMs, verdict = "ok") => ({
  component, sessionIndex, sessionKind, verdict, durationMs, budget: 180000,
  ...(verdict === "skipped" ? { note: "the run ended without an answer" } : {}),
});
// the ⑤ rows of one launch, in the shape perf-api-gate.mjs writes them.
// [SD-PERF-小指标] Only the window's outermost segments are LISTED as small
// metrics (lib/perf-submetrics.mjs), so the fixture carries those: run-enqueue,
// run-schedule, agent-build, hyperbot-dispatch and first-byte. model-dispatch
// (nested inside first-byte) and first-chat-app (a computed value) stay in the
// fixture as rows the gate emits, to prove the report does not list them.
const chatLaunch = (sessionIndex, sessionKind, answered) => [
  chatRow("run-enqueue", sessionIndex, sessionKind, answered ? 18 : null, answered ? "ok" : "skipped"),
  chatRow("run-schedule", sessionIndex, sessionKind, answered ? 12 : null, answered ? "ok" : "skipped"),
  chatRow("agent-build", sessionIndex, sessionKind, answered ? 190 : null, answered ? "ok" : "skipped"),
  chatRow("model-dispatch", sessionIndex, sessionKind, answered ? 63 : null, answered ? "ok" : "skipped"),
  chatRow("first-byte", sessionIndex, sessionKind, answered ? 84 : null, answered ? "ok" : "skipped"),
  chatRow("first-chat-e2e", sessionIndex, sessionKind, answered ? 3272 : null, answered ? "ok" : "skipped"),
  chatRow("first-chat-app", sessionIndex, sessionKind, answered ? 3257 : null, answered ? "ok" : "skipped"),
  chatRow("later-chat-e2e", sessionIndex, sessionKind, answered ? 577 : null, answered ? "ok" : "skipped"),
];
const winChatDoc = (answeredMs) => ({
  ...docBase,
  firstChat: { windowMs: answeredMs, complete: true, missing: [], modelCalls: 1, modelNames: ["mock"] },
  rows: [
    ...chatLaunch(0, "first", false), // round 0: no user data, no chat
    ...chatLaunch(1, "first", true).map((r) => ({ ...r, durationMs: r.component === "first-chat-e2e" ? answeredMs : r.durationMs })),
    ...chatLaunch(2, "warm", false), // the warm launch has no chat either
  ],
});

test("plan renderer (e): a Windows ⑤ doc stacked over three launches reads the launch that answered", () => {
  const tmp = tmpDir("win-stacked-chat");
  try {
    write(tmp, "perf-5-first-chat-win.json", winChatDoc(3272));
    const html = render(tmp);
    assert.match(html, /大指标 · first-chat-e2e 3\.27 s/, "⑤ must be the answered launch's value, not round 0's null");
    const chatCard = html.slice(html.indexOf('<span class="r-card-title">⑤ 首对话'), html.indexOf('<span class="r-card-title">⑤b'));
    // The listed small rows must come from the ANSWERED launch: round 0 carries
    // the same components as `skipped`/null, so a lookup that stops at the first
    // match renders nothing. [SD-PERF-小指标] the evidence is a segment that is
    // listed under the new rule (the computed first-chat-app row is not).
    assert.match(chatCard, /<div class="r-subhead">run-schedule[^<]*/g, "⑤'s small rows must come from the same launch");
    // the fixture's answered launch holds four LISTED ⑤ small segments besides
    // the big row (first-chat-e2e); model-dispatch (nested) and first-chat-app
    // (computed) are rows the gate emits but the report must not list.
    assert.equal((chatCard.match(/<div class="r-subhead">/g) || []).length, 4,
      "the answered launch's four listed small rows must all be rendered");
    assert.match(chatCard, /展开 4 条小指标曲线/, "the hint counts the same four");
    assert.doesNotMatch(chatCard, /<div class="r-subhead">(model-dispatch|first-chat-app)/,
      "a nested segment and the computed app-time row are not small metrics");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (f): an earlier run's ⑤ history point comes from its answered launch too", () => {
  // Two sibling runs on this machine. The earlier one's ⑤ doc is stacked the
  // same way; if its history rows keep round 0, historyValues finds a null
  // `skipped` first-chat-e2e and the curve loses the earlier point.
  const parent = tmpDir("win-stacked-history");
  const cur = join(parent, "20261218-100000");
  const prev = join(parent, "20261217-100000");
  try {
    mkdirSync(prev, { recursive: true });
    mkdirSync(cur, { recursive: true });
    write(prev, "perf-5-first-chat-win.json", winChatDoc(4100));
    write(cur, "perf-5-first-chat-win.json", winChatDoc(3272));
    const html = render(cur);
    const chatCard = html.slice(html.indexOf('<span class="r-card-title">⑤ 首对话'), html.indexOf('<span class="r-card-title">⑤b'));
    const points = (chatCard.match(/<polyline[^>]*points="([^"]*)"/g) || [])
      .map((p) => /points="([^"]*)"/.exec(p)[1].trim().split(/\s+/).length);
    assert.ok(points.length >= 3, "⑤'s small curves must be drawn");
    assert.ok(points.every((n) => n === 2),
      `every ⑤ small curve must hold both runs' points, got ${JSON.stringify(points)}`);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("plan renderer (g): a capture in which no launch answered still renders its skipped rows", () => {
  const tmp = tmpDir("win-stacked-unanswered");
  try {
    write(tmp, "perf-5-first-chat-win.json", {
      ...docBase,
      firstChat: { windowMs: null, complete: false, missing: ["first-chat-run-end-mark not in log"], modelCalls: 0, modelNames: [] },
      rows: [...chatLaunch(0, "first", false), ...chatLaunch(1, "first", false), ...chatLaunch(2, "warm", false)],
    });
    const html = render(tmp);
    // Nothing was measured, and the report must say so rather than pretend the gate never ran.
    assert.match(html, /<span class="r-card-title">⑤ 首对话<\/span>/, "the ⑤ card must render");
    assert.doesNotMatch(html, /Cannot read properties/, "no crash on an all-skipped doc");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (h): a regressed ② still quotes the hang line as its timeout limit", () => {
  // PR #2603 review (second round), item 2. Every install gate writes
  // `budget = hangMs` for ALL verdicts and keeps the baseline apart in
  // `baselineMs`; ② never goes through judgeComponent, the only writer that
  // puts the regression line into `budget`. So a `regression` ② row must show
  // the hang line as 超时上限 and the regression line as its own labelled fact.
  const tmp = tmpDir("install-regression");
  try {
    const budget = { toleranceRatio: 1.4, install: { baselineMs: 170000, toleranceRatio: 1.4 } };
    const budgetFile = join(tmp, "perf-budget.json");
    writeFileSync(budgetFile, JSON.stringify(budget));
    write(tmp, "perf-2-install-duration-win.json", {
      ...docBase, budgetSource: budgetFile,
      // as perf-2-install-duration-win.ps1 writes a regression row
      rows: [{ component: "install-wizard", durationMs: 250000, verdict: "regression", budget: 300000, baselineMs: 170000, sessionKind: "install" }],
    });
    const html = render(tmp);
    assert.match(html, /大指标 · 向导计时 250 s \/ 300 s（超时上限） · 回归线（基线 × 容差）238 s/,
      "the timeout limit is the hang line; the regression line is a separate labelled fact");
    assert.doesNotMatch(html, /238 s（超时上限）/, "the regression line must never be the timeout limit");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
// --- small-metric curves keep their earlier points (③④, the review's own example) ---
// historyValues matches a history row by session KIND ("firstCold" / "warm" /
// "firstChat"). smallValues used to hand it the row's numeric launch index
// instead, which matched no stamped history row: with two same-machine runs
// every ③④ small curve — shell-boot included — collapsed to one point. The
// test counts the points the renderer actually draws, not the source text.
test("plan renderer (i): with two same-machine runs every ③④ small curve holds both points", () => {
  const parent = tmpDir("small-curve-history");
  const cur = join(parent, "20261218-100000");
  const prev = join(parent, "20261217-100000");
  // [SD-PERF-小指标] rows the ③④ cards LIST under the owner's rule (both events
  // inside the launch window). shell-boot is not one of them any more — its
  // origin (module-load) precedes the window's (startupFlow-enter) — so the
  // evidence is a listed row instead; the behaviour under test is unchanged.
  const SMALL = ["runner-ready", "api-ready", "shell-ui"];
  const launchRows = (base) => [
    firstRow("wizard-ui-ready", 0, base + 40000),
    ...SMALL.map((c, i) => firstRow(c, 0, base + 100 * (i + 1))),
  ];
  const warmRows = (base) => [
    { ...warmRow("ui-ready", base + 13000), sessionIndex: 2 },
    ...SMALL.map((c, i) => ({ ...warmRow(c, base + 50 * (i + 1)), sessionIndex: 2 })),
  ];
  try {
    mkdirSync(prev, { recursive: true });
    mkdirSync(cur, { recursive: true });
    for (const [d, base] of [[prev, 100], [cur, 200]]) {
      write(d, "perf-3-cold-start-win.json", { ...docBase, rows: launchRows(base) });
      write(d, "perf-4-warm-start-win.json", { ...docBase, rows: warmRows(base) });
    }
    const html = render(cur);
    const card = (title) => html.slice(html.indexOf(`<span class="r-card-title">${title}`), html.indexOf('<span class="r-card-title">', html.indexOf(`<span class="r-card-title">${title}`) + 10));
    // each small row is a subhead followed by its own svg polyline
    const pointsByRow = (c) => [...c.matchAll(/<div class="r-subhead">([^<]*)[\s\S]*?<polyline[^>]*points="([^"]*)"/g)]
      .map((m) => [m[1].replace(/（.*$/, ""), m[2].trim().split(/\s+/).length]);
    for (const title of ["③ 首次初始化（冷启动）", "④ 热启动"]) {
      const pts = pointsByRow(card(title));
      assert.equal(pts.length, SMALL.length, `${title}: each small row must be drawn`);
      for (const [name, n] of pts) {
        assert.equal(n, 2, `${title}: ${name} must hold the earlier run's point and this run's`);
      }
    }
    assert.match(pointsByRow(card("③ 首次初始化（冷启动）")).map((p) => p.join("=")).join(","), /shell-ui=2/,
      "the review's own example — a small curve keeping its earlier point — holds for a listed row (shell-ui)");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
// --- the CI chain file (perf-history-<plat>.json) ---
// perf-two-strike.mjs writes ③④⑤'s rows under ONE gate entry named
// `sessions`. A desktop ⑤ doc stacks every launch, and round 0 (no chat, all
// `skipped`) shares the `first` kind with the launch that answered, so a
// chain entry could not tell them apart: ⑤ and ⑤b lost every earlier chain
// point, and the current run — filtered on the directory side but not on the
// chain side — was never recognised as already in the chain and drew twice.
const chainRowNew = (r) => ({ component: r.component, sessionKind: r.sessionKind, sessionIndex: r.sessionIndex, durationMs: r.durationMs ?? null, verdict: r.verdict });
// entries written before perf-two-strike kept the launch index
const chainRowOld = (r) => ({ component: r.component, sessionKind: r.sessionKind, durationMs: r.durationMs ?? null, verdict: r.verdict });
const stackedChatAndCold = (answeredMs) => [
  firstRow("wizard-ui-ready", 0, 40000), // a ③ row rides in the same `sessions` gate
  ...chatLaunch(0, "first", false),
  ...chatLaunch(1, "first", true).map((r) => ({ ...r, durationMs: r.component === "first-chat-e2e" ? answeredMs : r.durationMs })),
  ...chatLaunch(2, "warm", false),
];
const chainEntry = (at, answeredMs, shape) => ({
  generatedAt: at,
  gates: [{ gate: "sessions", machine: "test-machine", rows: stackedChatAndCold(answeredMs).map(shape === "new" ? chainRowNew : chainRowOld) }],
});
const polylinesOf = (html, title) => {
  const a = html.indexOf(`<span class="r-card-title">${title}`);
  const rest = html.slice(a + 10);
  const b = rest.indexOf('<span class="r-card-title">');
  return [...html.slice(a, b < 0 ? undefined : a + 10 + b).matchAll(/<polyline[^>]*points="([^"]*)"/g)]
    .map((m) => m[1].trim().split(/\s+/).length);
};

for (const shape of ["new", "old"]) {
  test(`plan renderer (j-${shape}): a chain entry keeps the earlier chat point (${shape} row shape)`, () => {
    const tmp = tmpDir(`chain-${shape}`);
    try {
      write(tmp, "perf-history-win.json", { history: [chainEntry("2026-12-17T10:00:00.000Z", 4100, shape)] });
      write(tmp, "perf-5-first-chat-win.json", winChatDoc(3272));
      const html = render(tmp);
      const p5 = polylinesOf(html, "⑤ 首对话");
      const p5b = polylinesOf(html, "⑤b 后续对话");
      assert.ok(p5.length >= 3, "⑤'s curves must be drawn");
      assert.ok(p5.every((n) => n === 2), `every ⑤ curve must hold the chain's point and this run's, got ${JSON.stringify(p5)}`);
      assert.ok(p5b.every((n) => n === 2), `every ⑤b curve must hold both points, got ${JSON.stringify(p5b)}`);
      assert.match(html, /此前 1 次采集/, "the chain's earlier entry is one earlier run");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test(`plan renderer (k-${shape}): the current run already in the chain is drawn once, not twice (${shape} row shape)`, () => {
    // two-strike appends this run to the chain before upload, so the last entry IS this run
    const tmp = tmpDir(`chain-current-${shape}`);
    try {
      write(tmp, "perf-history-win.json", { history: [chainEntry("2026-12-17T10:00:00.000Z", 4100, shape), chainEntry("2026-12-18T10:00:00.000Z", 3272, shape)] });
      write(tmp, "perf-5-first-chat-win.json", winChatDoc(3272));
      const html = render(tmp);
      assert.match(html, /此前 1 次采集/, "only the genuinely earlier run counts as history");
      assert.doesNotMatch(html, /此前 2 次采集/, "the current run must not be counted a second time");
      const p5 = polylinesOf(html, "⑤ 首对话");
      assert.ok(p5.length >= 3 && p5.every((n) => n === 2), `⑤'s curves hold exactly two points, got ${JSON.stringify(p5)}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("plan renderer: perf-two-strike keeps the launch index in the rows it appends to the chain", () => {
  // the writer half of the fix: without sessionIndex a chain entry can never split round 0 from the answered launch
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "perf-two-strike.mjs"), "utf8");
  assert.match(src, /\.\.\.\(r\.sessionIndex === undefined \? \{\} : \{ sessionIndex: r\.sessionIndex \}\),/,
    "perf-two-strike must carry sessionIndex on the chain rows it writes");
});

// --- F1 (bot review): the ⑦ rows in the chain + the plan renderer's dedup -----
// A CI artifact dir carries the chain whose last entry IS the current run plus
// the current perf-7-prompt-size-*.json. Before perf-two-strike collected ⑦
// the containment test failed on the four ⑦ rows alone, the current run was
// appended again and every curve drew it twice (F1). These pin the fixed
// writer's chain (⑦ rows present) and the compat window (a pre-⑦ entry).
const PS_ROWS = [
  { component: "prompt-size", durationMs: 12345, verdict: "observed", budget: null },
  { component: "prompt-size-system", durationMs: 2345, verdict: "observed", budget: null },
  { component: "prompt-size-history", durationMs: 5000, verdict: "observed", budget: null },
  { component: "prompt-size-tools", durationMs: 5000, verdict: "observed", budget: null },
];
const writePlanPromptSize = (dir) => write(dir, "perf-7-prompt-size-win.json", {
  machine: "test-machine", generatedAt: "2026-12-18T00:00:00.000Z", kind: "prompt-size", exitCode: 0,
  rows: PS_ROWS.map((r) => ({ ...r, chars: r.durationMs, systemChars: 2345, historyChars: 5000, toolsChars: 5000, messages: 2, note: "fixture" })),
});
const installDoc = (ms) => ({
  ...docBase, kind: "install", installer: "x.exe",
  rows: [{ component: "install-wizard", durationMs: ms, verdict: "ok", budget: 300000, sessionKind: "install" }],
});
const psCirclesOf = (html) => {
  const a = html.indexOf("<span class=\"r-card-title\">⑦ 提示词数量");
  const rest = html.slice(a + 10);
  const b = rest.indexOf("<span class=\"r-card-title\">");
  return [...html.slice(a, b < 0 ? undefined : a + 10 + b).matchAll(/<svg[^>]*aria-label="⑦[^"]*"[^>]*>[\s\S]*?<\/svg>/g)]
    .map((m) => (m[0].match(/<circle /g) || []).length);
};

for (const withSeven of [true, false]) {
  test(`plan renderer (n-${withSeven ? "new" : "compat"}): the current run already in the chain is drawn once (⑦ ${withSeven ? "rows present" : "absent = compat window"})`, () => {
    // The chain entry for the current run as the fixed writer produces it
    // (⑦ gate rows included) or, for the compat case, as an older writer left it.
    const tmp = tmpDir(`chain-7-${withSeven}`);
    try {
      const prevEntry = {
        generatedAt: "2026-12-17T10:00:00.000Z",
        gates: [
          { gate: "2-install-duration", machine: "test-machine", rows: [{ component: "install-wizard", sessionKind: "install", durationMs: 40000, verdict: "ok" }] },
          ...(withSeven ? [{ gate: "7-prompt-size", machine: "test-machine", rows: PS_ROWS.map((r) => ({ ...r, durationMs: 10000 })) }] : []),
        ],
      };
      const curEntry = {
        generatedAt: "2026-12-18T10:00:00.000Z",
        gates: [
          { gate: "2-install-duration", machine: "test-machine", rows: [{ component: "install-wizard", sessionKind: "install", durationMs: 52000, verdict: "ok" }] },
          ...(withSeven ? [{ gate: "7-prompt-size", machine: "test-machine", rows: PS_ROWS }] : []),
        ],
      };
      write(tmp, "perf-history-win.json", { history: [prevEntry, curEntry] });
      write(tmp, "perf-2-install-duration-win.json", installDoc(52000));
      writePlanPromptSize(tmp);
      const html = render(tmp);
      if (withSeven) {
        assert.match(html, /此前 1 次采集/, "only the genuinely earlier run counts as history");
        assert.doesNotMatch(html, /此前 2 次采集/, "F1: the current run must not be counted a second time");
        const p2 = polylinesOf(html, "② 安装时长");
        assert.ok(p2.length >= 1 && p2.every((n) => n === 2), `② curves hold exactly two points, got ${JSON.stringify(p2)}`);
        const p7 = psCirclesOf(html);
        assert.ok(p7.length >= 1 && p7.every((n) => n === 2), `F1: ⑦ curve holds the two distinct runs (10000, 12345), got ${JSON.stringify(p7)}`);
      } else {
        // Compat: the pre-⑦ chain entry still matches, and the current ⑦ rows
        // are grafted on so the ⑦ curve keeps its point instead of being lost.
        assert.match(html, /此前 1 次采集/, "compat: the pre-⑦ entry IS the current run");
        assert.doesNotMatch(html, /此前 2 次采集/, "F1 compat: the current run must not be counted a second time");
        const p2 = polylinesOf(html, "② 安装时长");
        assert.ok(p2.length >= 1 && p2.every((n) => n === 2), `② curves hold exactly two points, got ${JSON.stringify(p2)}`);
        assert.match(html, /12345 chars/, "F1 compat: the current ⑦ point is grafted onto the deduped entry");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

// --- Linux D3 ⑤ doc: the ledger rides on each session, and only the ⑤ doc knows the backend ---
test("plan renderer (l): a Linux D3 ⑤ doc renders its ledger, its mock label and its backend", () => {
  // perf-api-gate.mjs writes one `firstChat` per chat window and `agentBackend`
  // on the doc. Reading only a top-level firstChat dropped all of it: no
  // residual, no model names — so a mock-backed chat lost its mock label —
  // and the backend read 未知.
  const tmp = tmpDir("d3-ledger");
  const ledger = (complete, names) => ({
    windowMs: 3272, parts: [{ key: "run-enqueue", ms: 18 }], nested: [], sumMs: complete ? 3272 : null,
    residualMs: complete ? 0 : null, complete, missing: complete ? [] : ["run-enqueue-enter not in log"],
    modelMs: 2700, appMs: 572, modelCalls: complete ? 1 : 0, modelNames: names, answered: complete,
  });
  try {
    write(tmp, "perf-5-first-chat-linux.json", {
      ...docBase, agentBackend: "hyperbot",
      sessions: [
        { kind: "first", rows: [{ component: "first-chat-e2e", verdict: "skipped", durationMs: null, budget: 180000, sessionKind: "first" }], firstChat: ledger(false, []) },
        { kind: "first", rows: [{ component: "first-chat-e2e", verdict: "ok", durationMs: 3272, budget: 180000, sessionKind: "first" }], firstChat: ledger(true, ["mock-model"]) },
      ],
    });
    const html = render(tmp);
    assert.match(html, /大指标 · first-chat-e2e 3\.27 s/, "⑤ is the measured window's value, not the closed-without-answer one");
    assert.match(html, /residual 0 ms/, "the residual comes from the per-session ledger");
    assert.match(html, /mock 模型/, "the model-kind label is decided from the per-session ledger's model names");
    assert.match(html, /mock 几乎不花时间|不能和真实模型的手测整段直接比/, "a mock-backed chat keeps its warning");
    assert.match(html, /后端 <b>hyperbot<\/b>/, "the backend is read from the ⑤ doc");
    assert.match(html, /backend hyperbot \(version\.json agentBackend\)/, "the report sub-line names the same backend");
    assert.doesNotMatch(html, /本次无完整分区明细/, "a doc with a complete ledger does not fall back to the no-detail note");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
test("plan renderer (m): a completed but unanswered window before the answered one does not supply the ledger", () => {
  // Review round 4. `complete` only says a window's partition closed; a
  // cancelled run closes it too (complete: true, answered: false, no model
  // calls). Selecting the first COMPLETE per-session ledger took that
  // window's: its residual, and no model names — the mock label vanished.
  const tmp = tmpDir("d3-cancelled-first");
  const cancelled = {
    windowMs: 9000, parts: [{ key: "run-enqueue", ms: 20 }], nested: [], sumMs: 9000, residualMs: 4000,
    complete: true, missing: [], modelMs: null, appMs: null, modelCalls: 0, modelNames: [], answered: false,
  };
  const answered = {
    windowMs: 3272, parts: [{ key: "run-enqueue", ms: 18 }], nested: [], sumMs: 3272, residualMs: 0,
    complete: true, missing: [], modelMs: 2700, appMs: 572, modelCalls: 1, modelNames: ["mock-model"], answered: true,
  };
  try {
    write(tmp, "perf-5-first-chat-linux.json", {
      ...docBase, agentBackend: "hyperbot",
      sessions: [
        { kind: "first", outcome: "ended-without-answer", rows: [{ component: "first-chat-e2e", verdict: "skipped", durationMs: null, budget: 180000, sessionKind: "first" }], firstChat: cancelled },
        { kind: "first", rows: [{ component: "first-chat-e2e", verdict: "ok", durationMs: 3272, budget: 180000, sessionKind: "first" }], firstChat: answered },
      ],
    });
    const html = render(tmp);
    assert.match(html, /大指标 · first-chat-e2e 3\.27 s/, "⑤ is the answered window's value");
    assert.match(html, /residual 0 ms/, "the residual comes from the answered window's ledger");
    assert.doesNotMatch(html, /residual 4,?000 ms/, "the cancelled window's residual must not be shown");
    assert.match(html, /mock 模型/, "the mock label comes from the answered window's model names");
    assert.match(html, /mock 几乎不花时间|不能和真实模型的手测整段直接比/, "the mock warning is kept");
    assert.doesNotMatch(html, /模型未知/, "a mock-backed answered window is never reported as an unknown model");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// --- Linux D3 `sessions[]` multi-window ⑤b (later-chat) ---------------------------
// perf-api-gate.mjs writes one session per chat window: the first answered
// window carries ⑤ (first-chat-*), and the whole-log later-chat pair is judged
// once on the last window. Selecting only the answered first-chat launch threw
// ⑤b away, so the plan report read 未采到 while later-chat-e2e was measured.
const d3Ledger = (windowMs, modelMs, appMs, ordinal, modelNames = ["sd-mock"]) => ({
  windowMs, sumMs: windowMs, residualMs: 0, complete: true, missing: [],
  modelMs, appMs, modelCalls: 1, modelNames, chatOrdinal: ordinal, dataDirCold: true, answered: true,
  parts: [{ key: "run-enqueue", ms: 18 }], nested: [],
});
const d3ChatRow = (component, verdict, durationMs, extra = {}) => ({
  component, verdict, durationMs, budget: 180000, sessionKind: "first", ...extra,
});
const linuxD3ChatDoc = ({ firstE2e = 1418, laterE2e = 418, laterApp = 412 } = {}) => ({
  ...docBase, kind: "first-chat", agentBackend: "jiuwenswarm", machine: "linux-x64",
  sessions: [
    {
      kind: "first", outcome: "answered",
      rows: [d3ChatRow("first-chat-e2e", "ok", firstE2e)],
      summary: { hang: 0, regression: 0, ok: 1, blocked: 0, skipped: 0 },
      firstChat: d3Ledger(firstE2e, 756, firstE2e - 756, 1),
    },
    {
      kind: "first", outcome: "answered",
      rows: [
        d3ChatRow("later-chat-e2e", "ok", laterE2e),
        d3ChatRow("later-chat-app", "ok", laterApp, {
          windowMs: laterE2e, modelMs: laterE2e - laterApp, modelCalls: 1,
          modelRemoved: true, modelNames: ["sd-mock"],
          chats: [{ windowMs: laterE2e, modelMs: laterE2e - laterApp, appMs: laterApp, modelCalls: 1 }],
        }),
      ],
      summary: { hang: 0, regression: 0, ok: 2, blocked: 0, skipped: 0 },
      firstChat: d3Ledger(laterE2e, laterE2e - laterApp, laterApp, 2),
    },
  ],
  accounting: { failed: [] },
});
const planCardOf = (html, title) => {
  const from = html.indexOf(`<span class="r-card-title">${title}`);
  assert.ok(from >= 0, `the ${title} card must render`);
  const nextCard = html.indexOf('<span class="r-card-title">', from + 10);
  const ledger = html.indexOf("<!-- ===== BLOCK 2", from + 10);
  const cut = [nextCard, ledger].filter((n) => n > from).sort((a, b) => a - b)[0];
  return html.slice(from, cut === undefined ? undefined : cut);
};

for (const [label, firstE2e, laterE2e, laterApp] of [["x64", 1418, 418, 412], ["arm64", 662, 188, 184]]) {
  test(`plan renderer (n-${label}): Linux D3 sessions[] multi-window ⑤b shows the measured later-chat window`, () => {
    const tmp = tmpDir(`linux-d3-5b-${label}`);
    try {
      write(tmp, "perf-5-first-chat-linux.json", linuxD3ChatDoc({ firstE2e, laterE2e, laterApp }));
      const html = render(tmp);
      const first = planCardOf(html, "⑤ 首对话");
      const firstTxt = firstE2e >= 1000 ? `${(firstE2e / 1000).toFixed(2)} s` : `${firstE2e} ms`;
      assert.match(first, new RegExp(`大指标 · first-chat-e2e ${firstTxt.replace(".", "\\.")}`),
        "⑤ still reads the first answered window, not the later one");
      const later = planCardOf(html, "⑤b 后续对话");
      assert.match(later, new RegExp(`大指标 · later-chat-e2e ${laterE2e} ms（第 2 条消息整窗）`),
        "⑤b's big number is the measured later-chat-e2e from the later session window");
      assert.match(later, /mock 模型/, "⑤b still carries the mock-model annotation");
      assert.ok(!/未采到|跳过（合理）/.test(later), "a measured later chat is never rendered as 未采到/跳过");
      const row = ledgerRow(html, "<b>后续对话（整窗 · 第 2 条起）（总）</b>");
      assert.match(row, new RegExp(`<td class="num">${laterE2e} ms</td>`),
        "the ⑤b ledger row carries the measured value");
      assert.match(row, /第 2 条消息 \[api\] component=run-enqueue phase=enter/,
        "the ⑤b row keeps its later-chat source span");
      assert.match(row, /model-tag is-mock/,
        "the ⑤b ledger row keeps the mock model annotation");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("plan renderer (o): Windows 3-launch and macOS 2-launch ⑤b keep the measured later-chat row over skipped/notApplicable twins", () => {
  const notApplicableLater = (r) => LATER_CHAT_ROW(r) ? { ...r, verdict: "skipped", durationMs: null, notApplicable: true, note: "no later chat was answered" } : r;
  function LATER_CHAT_ROW(r) { return r.component === "later-chat-e2e" || r.component === "later-chat-app"; }
  // Windows: round 1 answered and measured later-chat-e2e; rounds 0 and 2 are
  // skipped/notApplicable exemptions for the same component.
  const win = tmpDir("win-3launch-5b");
  try {
    write(win, "perf-5-first-chat-win.json", {
      ...docBase,
      firstChat: { windowMs: 3272, complete: true, missing: [], modelCalls: 1, modelNames: ["sd-mock"] },
      rows: [
        ...chatLaunch(0, "first", false).map(notApplicableLater),
        ...chatLaunch(1, "first", true).map((r) =>
          r.component === "first-chat-e2e" ? { ...r, durationMs: 3272 }
            : r.component === "later-chat-e2e" ? { ...r, durationMs: 612 } : r),
        ...chatLaunch(2, "warm", false).map(notApplicableLater),
      ],
    });
    const html = render(win);
    const later = planCardOf(html, "⑤b 后续对话");
    assert.match(later, /大指标 · later-chat-e2e 612 ms（第 2 条消息整窗）/,
      "Windows ⑤b picks round 1's measured later-chat row, not round 0/2's skipped ones");
    assert.match(later, /mock 模型/, "Windows ⑤b keeps its model label");
  } finally {
    rmSync(win, { recursive: true, force: true });
  }
  // macOS: two launches, round 0 answered/measured, round 1 warm skipped.
  const mac = tmpDir("mac-2launch-5b");
  try {
    write(mac, "perf-5-first-chat-mac.json", {
      ...docBase,
      firstChat: { windowMs: 4100, complete: true, missing: [], modelCalls: 1, modelNames: ["sd-mock"] },
      rows: [
        ...chatLaunch(0, "first", true).map((r) =>
          r.component === "first-chat-e2e" ? { ...r, durationMs: 4100 }
            : r.component === "later-chat-e2e" ? { ...r, durationMs: 520 } : r),
        ...chatLaunch(1, "warm", false).map(notApplicableLater),
      ],
    });
    const html = render(mac);
    const later = planCardOf(html, "⑤b 后续对话");
    assert.match(later, /大指标 · later-chat-e2e 520 ms（第 2 条消息整窗）/,
      "macOS ⑤b keeps round 0's measured later-chat row, not round 1's skipped one");
  } finally {
    rmSync(mac, { recursive: true, force: true });
  }
});

test("plan renderer (p): an all-skipped/notApplicable ⑤b never renders as 通过", () => {
  const tmp = tmpDir("all-not-applicable-5b");
  try {
    const notApplicableLater = (r) =>
      r.component === "later-chat-e2e"
        ? { ...r, verdict: "skipped", durationMs: null, notApplicable: true, note: "no later chat was answered" }
        : r;
    write(tmp, "perf-5-first-chat-win.json", {
      ...docBase,
      firstChat: { windowMs: 3272, complete: true, missing: [], modelCalls: 1, modelNames: ["sd-mock"] },
      rows: [
        ...chatLaunch(0, "first", false).map(notApplicableLater),
        ...chatLaunch(1, "first", true).map((r) => (r.component === "first-chat-e2e" ? { ...r, durationMs: 3272 } : r))
          .map(notApplicableLater),
        ...chatLaunch(2, "warm", false).map(notApplicableLater),
      ],
    });
    const html = render(tmp);
    const later = planCardOf(html, "⑤b 后续对话");
    assert.match(later, /<span class="r-badge skip">跳过<\/span>/,
      "an all-skipped/notApplicable ⑤b reads 跳过, never green");
    assert.doesNotMatch(later, /<span class="r-badge (ok|obs)">/, "it must not wear a passing/observing badge");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (o2): Windows 3-launch null-duration later-chat failures outrank skipped/notApplicable twins", () => {
  const notApplicable = (component, sessionIndex, sessionKind) => ({
    component, sessionIndex, sessionKind, verdict: "skipped", durationMs: null, budget: 180000,
    notApplicable: true, note: "no later chat was answered",
  });
  for (const [e2eVerdict, appVerdict] of [["hang", "misordered"], ["misordered", "hang"]]) {
    const tmp = tmpDir(`win-3launch-5b-null-${e2eVerdict}-${appVerdict}`);
    try {
      write(tmp, "perf-5-first-chat-win.json", {
        ...docBase,
        firstChat: { windowMs: 3272, complete: true, missing: [], modelCalls: 1, modelNames: ["sd-mock"] },
        rows: [
          // Round 0: no user data, no chat — later-chat rows are exemptions.
          { component: "first-chat-e2e", sessionIndex: 0, sessionKind: "first", verdict: "skipped", durationMs: null, budget: 180000 },
          notApplicable("later-chat-e2e", 0, "first"),
          notApplicable("later-chat-app", 0, "first"),
          // Round 1: the answered launch judges ⑤b; both failures carry
          // durationMs:null, exactly as judgeComponent writes a hang/misordered row.
          { component: "first-chat-e2e", sessionIndex: 1, sessionKind: "first", verdict: "ok", durationMs: 3272, budget: 180000 },
          { component: "later-chat-e2e", sessionIndex: 1, sessionKind: "first", verdict: e2eVerdict, durationMs: null, budget: 180000 },
          { component: "later-chat-app", sessionIndex: 1, sessionKind: "first", verdict: appVerdict, durationMs: null, budget: 180000 },
          // Round 2: warm launch sends no later chat — another skipped twin.
          notApplicable("later-chat-e2e", 2, "warm"),
          notApplicable("later-chat-app", 2, "warm"),
        ],
      });
      const html = render(tmp);
      const later = planCardOf(html, "⑤b 后续对话");
      assert.match(later, /<span class="r-badge bad">超时\/超标<\/span>/,
        `${e2eVerdict}/${appVerdict}: ⑤b must wear the red failure badge, not 跳过`);
      assert.ok(!/<span class="r-badge (skip|ok|obs)">/.test(later),
        `${e2eVerdict}/${appVerdict}: a judged failure must never render as skipped/passing`);
      assert.match(later, /later-chat-app/,
        `${e2eVerdict}/${appVerdict}: the failing later-chat-app row is still named on the ⑤b card`);
      assert.match(html, /hang 失败项 <b>1<\/b>/,
        `${e2eVerdict}/${appVerdict}: the hang row is counted exactly once`);
      const run = spawnSync(process.execPath, [PLAN, tmp, "--out", join(tmp, "..", "null-failure-out.html")], { encoding: "utf8" });
      assert.equal(run.status, 0, `${e2eVerdict}/${appVerdict}: stderr: ${run.stderr}`);
      assert.match(run.stdout, /hang rows 1 · obs rows 1 · reg rows 0/,
        `${e2eVerdict}/${appVerdict}: row counters keep the null-duration failure and do not double-count it`);
      const row = ledgerRow(html, "<b>后续对话（整窗 · 第 2 条起）（总）</b>");
      assert.match(row, e2eVerdict === "hang" ? />超时\/超标</ : />口径错误</,
        `${e2eVerdict}/${appVerdict}: the ⑤b ledger row carries the gate's verdict label`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("plan renderer (q): row counters include measured later-chat rows across chat windows without double counting", () => {
  const tmp = tmpDir("linux-5b-counters");
  try {
    const doc = linuxD3ChatDoc({ firstE2e: 1418, laterE2e: 2000, laterApp: 9000 });
    // Put skipped/notApplicable twins of the same components in the first
    // window; the measured rows in the second window must win, be counted once
    // each, and drive regression/hang counters with the first chat's obs row.
    doc.sessions[0].rows.push(
      d3ChatRow("later-chat-e2e", "skipped", null, { notApplicable: true, note: "no later chat was answered" }),
      d3ChatRow("later-chat-app", "skipped", null, { notApplicable: true, note: "no later chat was answered" }),
    );
    doc.sessions[1].rows = [
      d3ChatRow("later-chat-e2e", "regression", 2000, { budget: 1400 }),
      d3ChatRow("later-chat-app", "hang", 9000),
    ];
    write(tmp, "perf-5-first-chat-linux.json", doc);
    const html = render(tmp);
    assert.match(html, /hang 失败项 <b>1<\/b>/, "the later-chat-app hang is counted exactly once");
    assert.match(html, /regression 行 <b>1<\/b>/, "the later-chat-e2e regression is counted exactly once");
    assert.match(html, /观测中（基线待校准）<b>1<\/b>/, "only the first-chat obs row is counted as observing");
    const run = spawnSync(process.execPath, [PLAN, tmp, "--out", join(tmp, "..", "counter-out.html")], { encoding: "utf8" });
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.match(run.stdout, /hang rows 1/);
    assert.match(run.stdout, /reg rows 1/);
    assert.match(run.stdout, /obs rows 1/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (r): ⑤b history uses the measured later-chat row from a Linux D3 multi-window run", () => {
  const parent = tmpDir("linux-5b-history");
  const cur = join(parent, "20261218-100000");
  const prev = join(parent, "20261217-100000");
  try {
    mkdirSync(cur, { recursive: true });
    mkdirSync(prev, { recursive: true });
    const prevDoc = linuxD3ChatDoc({ firstE2e: 4000, laterE2e: 500, laterApp: 490 });
    prevDoc.sessions[0].rows.push(
      d3ChatRow("later-chat-e2e", "skipped", null, { notApplicable: true, note: "no later chat was answered" }),
    );
    write(prev, "perf-5-first-chat-linux.json", prevDoc);
    const curDoc = linuxD3ChatDoc({ firstE2e: 1418, laterE2e: 418, laterApp: 412 });
    curDoc.sessions[0].rows.push(
      d3ChatRow("later-chat-e2e", "skipped", null, { notApplicable: true, note: "no later chat was answered" }),
    );
    write(cur, "perf-5-first-chat-linux.json", curDoc);
    const html = render(cur);
    const later = planCardOf(html, "⑤b 后续对话");
    assert.match(later, /大指标 · later-chat-e2e 418 ms（第 2 条消息整窗）/, "the current point is the measured 418ms");
    const counts = [...later.matchAll(/<polyline[^>]*points="([^"]*)"/g)]
      .map((m) => m[1].trim().split(/\s+/).length);
    assert.ok(counts.length >= 1, "⑤b's big curve must render");
    assert.ok(counts.every((n) => n === 2),
      `⑤b history must hold the earlier measured point and this run once each, got ${JSON.stringify(counts)}`);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// --- PR #2603 review (2026-12-19), F16: the plan report hides a failing row the
// small-metric table does not list. The table is display only — the gate still
// judges every row — so the row-level counters and the ledger must be computed
// from ALL judged rows, and a failing unlisted row must be named on its card.
test("plan renderer (F16): a failing row the small-metric table does not list is still counted and named", () => {
  const tmp = tmpDir("unlisted-failure");
  try {
    const row = (component, durationMs, verdict) => ({ component, durationMs, verdict, budget: 180000, sessionIndex: 1, sessionKind: "first" });
    write(tmp, "perf-5-first-chat-win.json", {
      ...docBase,
      firstChat: { windowMs: 3272, complete: true, missing: [], modelCalls: 1, modelNames: ["mock"] },
      rows: [
        row("run-enqueue", 18, "ok"),
        row("run-schedule", 12, "ok"),
        row("agent-build", 190, "ok"),
        // nested inside first-byte: judged, not listed
        row("model-dispatch", 90000, "hang"),
        row("first-byte", 84, "ok"),
        row("first-chat-e2e", 3272, "ok"),
        // computed (window - model): judged, not listed
        row("first-chat-app", 3257, "ok"),
      ],
    });
    const html = render(tmp);
    assert.match(html, /hang 失败项 <b>1<\/b>/, "the hidden hang is counted, not dropped");
    // `render` returns only the HTML; the console line needs the process.
    const run = spawnSync(process.execPath, [PLAN, tmp, "--out", join(tmp, "..", "plan-out2.html")], { encoding: "utf8" });
    assert.equal(run.status, 0, `perf-report-plan.mjs must exit 0 (stderr: ${run.stderr})`);
    assert.match(run.stdout, /hang rows 1/, "the console line counts it too");
    const chatCard = html.slice(html.indexOf('<span class="r-card-title">⑤ 首对话'), html.indexOf('<span class="r-card-title">⑤b'));
    assert.match(chatCard, /model-dispatch/, "the failing hidden row is named on the ⑤ card");
    assert.doesNotMatch(chatCard, /<div class="r-subhead">[^<]*model-dispatch/,
      "and it is still not listed as a small-metric curve");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan renderer (F21): size rows are read in MB — a healthy size doc is 通过, not 观测中; a failing size row is still counted", () => {
  // PR #2603 review F21: the full-row pools read EVERY group as "ms". `mkRow`
  // only treats a healthy size row as having a baseline when unit === "MB",
  // so a healthy perf-1 doc whose ok rows carry no `baselineMB` arrived with
  // hasBaseline:false, and the report printed 观测中 3 for three passing rows.
  const row = (component, durationMs, verdict = "ok") => ({ component, durationMs, verdict, budget: 900 });
  const healthy = tmpDir("f21-healthy");
  try {
    write(healthy, "perf-1-installer-size-win.json", {
      ...docBase, installer: { path: "C:\\x\\Setup.exe", mb: 500 },
      rows: [row("installer", 500), row("backend", 400), row("python", 60)],
    });
    const run = spawnSync(process.execPath, [PLAN, healthy, "--out", join(healthy, "plan.html")], { encoding: "utf8" });
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.match(run.stdout, /obs rows 0/, "a healthy size doc has no 观测中 row");
    const html = readFileSync(join(healthy, "plan.html"), "utf8");
    assert.match(html, /① 安装包大小[^]*?通过/, "① reads as 通过");
    assert.doesNotMatch(html, /观测中（基线待校准）[^0-9]*[1-9]/, "no row is counted as awaiting a baseline");
  } finally {
    rmSync(healthy, { recursive: true, force: true });
  }
  // A size row that really fails is still a failure of ①.
  const failing = tmpDir("f21-failing");
  try {
    write(failing, "perf-1-installer-size-win.json", {
      ...docBase, installer: { path: "C:\\x\\Setup.exe", mb: 1400 },
      rows: [row("installer", 1400, "hang"), row("backend", 400), row("python", 60)],
    });
    const run = spawnSync(process.execPath, [PLAN, failing, "--out", join(failing, "plan.html")], { encoding: "utf8" });
    assert.equal(run.status, 0, `stderr: ${run.stderr}`);
    assert.match(run.stdout, /hang rows 1/, "the failing size row is counted once");
    assert.match(run.stdout, /obs rows 0/, "and the two passing rows are not 观测中");
  } finally {
    rmSync(failing, { recursive: true, force: true });
  }
});

test("plan renderer (F22): a chat row is counted in ⑤ only — never in the ③/④ launch pools", () => {
  // PR #2603 review F22: `readSessionsView` files the ⑤ chat rows into the
  // `first` / `warm` session, so pooling that session whole for ③/④ put every
  // chat row into the launch groups too. One hanging `model-dispatch` was
  // counted twice (hang rows 2) and named on the ③ card as a cold-start
  // failure. The launch pools now keep the launch rows only (`isChatRow` is
  // the writers' own classification).
  const launchRow = (component, sessionIndex) => ({ component, durationMs: 1000, verdict: "ok", budget: 30000, sessionIndex, sessionKind: sessionIndex === 0 ? "first" : "warm" });
  const chatRowOf = (component, sessionIndex, verdict = "ok") => ({ component, durationMs: verdict === "hang" ? 90000 : 1000, verdict, budget: 60000, sessionIndex, sessionKind: "first" });
  for (const [label, withIndex] of [["Windows: chat rows carry sessionIndex 0", true], ["Linux: chat rows carry no sessionIndex", false]]) {
    const tmp = tmpDir("f22-chat-pool");
    try {
      write(tmp, "perf-3-cold-start-win.json", { ...docBase, rows: [launchRow("shell-boot", 0), launchRow("api-ready", 0), launchRow("wizard-ui-ready", 0)] });
      write(tmp, "perf-4-warm-start-win.json", { ...docBase, rows: [launchRow("shell-boot", 2), launchRow("api-ready", 2), launchRow("ui-ready", 2)] });
      const chatRows = [
        chatRowOf("first-chat-e2e", 0), chatRowOf("run-enqueue", 0), chatRowOf("agent-build", 0),
        chatRowOf("model-dispatch", 0, "hang"), // nested inside first-byte: judged, not listed
        chatRowOf("first-byte", 0),
      ].map((r) => (withIndex ? r : (({ sessionIndex, ...rest }) => rest)(r)));
      const chatDoc = withIndex
        ? { ...docBase, exitCode: 1, rows: chatRows }
        : { ...docBase, exitCode: 1, sessions: [{ kind: "first", rows: chatRows }] };
      write(tmp, "perf-5-first-chat-win.json", chatDoc);
      const run = spawnSync(process.execPath, [PLAN, tmp, "--out", join(tmp, "plan.html")], { encoding: "utf8" });
      assert.equal(run.status, 0, `${label}: stderr: ${run.stderr}`);
      assert.match(run.stdout, /hang rows 1/, `${label}: the one hang is counted once`);
      const html = readFileSync(join(tmp, "plan.html"), "utf8");
      const cardOf = (title) => {
        const from = html.indexOf(`<span class="r-card-title">${title}`);
        assert.ok(from >= 0, `${label}: the ${title} card renders`);
        const next = html.indexOf('<span class="r-card-title">', from + 10);
        return html.slice(from, next < 0 ? undefined : next);
      };
      assert.match(cardOf("⑤ 首对话"), /model-dispatch/, `${label}: the failing chat row is named on ⑤`);
      for (const title of ["③ 首次初始化", "④ 热启动"]) {
        const card = cardOf(title);
        assert.doesNotMatch(card, /model-dispatch/, `${label}: a chat row is not named on the ${title.slice(0, 1)} card`);
        assert.doesNotMatch(card, /另有 \d+ 项不计入小指标表/, `${label}: the ${title.slice(0, 1)} card has no hidden failure to name`);
      }
      // The ledger (below the cards) files each row under its big metric with a
      // `<tr …><td colspan="6"><b>③ 首次初始化（冷启动）</b>` group header, so
      // slice the ledger by those headers: the hang must sit under ⑤ only.
      const ledgerOf = (from, to) => {
        const start = html.indexOf(`<b>${from}</b>`);
        assert.ok(start >= 0, `${label}: the ledger has a ${from} group`);
        const end = html.indexOf(`<b>${to}</b>`, start);
        assert.ok(end > start, `${label}: the ledger has a ${to} group after ${from}`);
        return html.slice(start, end);
      };
      assert.match(ledgerOf("⑤ 首对话", "⑤b 后续对话"), /【不计入小指标表】model-dispatch/, `${label}: the ledger files the chat row under ⑤`);
      for (const [from, to] of [["③ 首次初始化（冷启动）", "④ 热启动"], ["④ 热启动", "⑤ 首对话"]]) {
        assert.doesNotMatch(ledgerOf(from, to), /model-dispatch/, `${label}: the ledger does not file the chat row under ${from}`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
});
