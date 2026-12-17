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
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/
const chainPs1 = readFileSync(join(here, "scripts", "perf-local-metrics-win.ps1"), "utf8");
const chainSh = readFileSync(join(here, "scripts", "perf-local-metrics.sh"), "utf8");
const plan = readFileSync(join(here, "scripts", "perf-report-plan.mjs"), "utf8");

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
  assert.match(plan, /import \{ readMetricDoc \} from "\.\/lib\/perf-metrics-files\.mjs";/,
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
