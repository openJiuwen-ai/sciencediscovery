// [Issue #2506] Startup-failure copy + main.ts wiring.
//
// A packaged frozen boot whose payload disagrees with frozen-manifest.json
// must not leave the loading page waiting forever. bootstrapPackaged now
// throws a structured FrozenPayloadIntegrityError; main.ts catches the whole
// startupFlow body (all four call sites plus the whenReady chain) and pushes
// an error stage with a bounded reason.
//
// These cases pin both halves:
//   - the pure copies (counts, path cap, no digests on the page, full detail
//     in the log, usable copy for a non-integrity failure), and
//   - the source contract of main.ts, which cannot be imported into a test
//     (it is the Electron entry point). Same extractFunction approach as
//     agent-watch-gate.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  FrozenPayloadIntegrityError,
  STARTUP_FAILURE_LOG_PROBLEMS,
  STARTUP_FAILURE_SUMMARY_PATHS,
  frozenIntegrityHeadline,
  startupFailureCopy,
  startupFailureDetailLines,
  startupFailureSummary,
} from "../src/startup-failure.ts";

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, "..", "src", "main.ts"), "utf8");
const bootstrapSrc = readFileSync(join(here, "..", "src", "bootstrap.ts"), "utf8");

type Problem = {
  path: string;
  kind: "missing" | "not-a-file" | "size" | "hash" | "manifest";
  expected?: number | string;
  actual?: number | string;
};

/** Slice one top-level function out of a TS source by its signature. */
function extractFunction(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start < 0) return "";
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}

test("[#2506] an integrity failure carries every problem and keeps its historical headline", () => {
  const problems: Problem[] = [
    { path: "services/_internal/domain.cpython-312.pyc", kind: "size", expected: 3363, actual: 3405 },
    { path: "services/sandbox.cpython-312.pyc", kind: "size", expected: 2691, actual: 2733 },
    { path: "services/missing.cpython-312.pyc", kind: "missing" },
    { path: "services/digest.py", kind: "hash", expected: "a".repeat(64), actual: "b".repeat(64) },
    { path: "services/not-a-file.py", kind: "not-a-file" },
  ];
  const error = new FrozenPayloadIntegrityError(problems);

  assert.ok(error instanceof Error);
  assert.equal(error.name, "FrozenPayloadIntegrityError");
  assert.equal(error.problems.length, 5, "the structured list must not be truncated at the throw site");
  // Pin the first-problem prefix the existing F11 test already matches on.
  assert.match(error.message, /frozen payload integrity check FAILED: size services\/_internal\/domain\.cpython-312\.pyc/);
  assert.match(error.message, /\(5 problems\); reinstall ScienceDiscovery\./);
  // Manifest-only failure keeps the legacy exact wording too.
  assert.equal(
    frozenIntegrityHeadline([{ path: "frozen-manifest.json", kind: "manifest" }]),
    "frozen payload integrity check FAILED: manifest frozen-manifest.json (1 problem); reinstall ScienceDiscovery.",
  );
});

test("[#2506] the loading-page summary is bounded and names counts + the first paths", () => {
  const problems: Problem[] = [
    { path: "services/_internal/domain.cpython-312.pyc", kind: "size", expected: 3363, actual: 3405 },
    { path: "services/sandbox.cpython-312.pyc", kind: "size", expected: 2691, actual: 2733 },
    { path: "services/missing.cpython-312.pyc", kind: "missing" },
    { path: "jw/digest.py", kind: "hash", expected: "a".repeat(64), actual: "b".repeat(64) },
    { path: "jw/not-a-file.py", kind: "not-a-file" },
  ];
  const { summary, detailLines } = startupFailureCopy(new FrozenPayloadIntegrityError(problems));

  assert.match(summary, /安装文件校验失败：5 个文件与安装清单不一致/);
  assert.match(summary, /2 个大小/);
  assert.match(summary, /1 个缺失/);
  assert.match(summary, /1 个内容/);
  assert.match(summary, /1 个非文件/);
  assert.match(summary, /重新安装 ScienceDiscovery/);
  assert.match(summary, /重试/, "the summary must name the retry entry");
  assert.match(summary, /打开日志/, "the summary must name the log entry");
  // Only the first STARTUP_FAILURE_SUMMARY_PATHS paths, never the whole list.
  assert.equal((summary.match(/\.pyc|\.py\b/g) ?? []).length, STARTUP_FAILURE_SUMMARY_PATHS);
  assert.ok(summary.includes("services/_internal/domain.cpython-312.pyc"));
  assert.ok(!summary.includes("jw/digest.py"), "paths past the cap must stay out of the page");
  assert.ok(!summary.includes("a".repeat(64)), "hash digests must not leak into the page summary");
  assert.ok(!summary.includes("b".repeat(64)));
  assert.ok(summary.length < 320, `summary must stay readable, got ${summary.length} chars`);

  // The log detail keeps the expected/actual data for every problem.
  const detail = detailLines.join("\n");
  assert.match(detail, /size services\/_internal\/domain\.cpython-312\.pyc expected=3363 actual=3405/);
  assert.match(detail, /missing services\/missing\.cpython-312\.pyc/);
  assert.match(detail, /hash jw\/digest\.py expected=aaaaaaaaaaaaaaaa… actual=bbbbbbbbbbbbbbbb…/);
  assert.ok(!detail.includes("a".repeat(64)), "the log prints a digest prefix, not 64 characters per file");
});

test("[#2506] shell.log detail is capped so a fully broken payload cannot flood it", () => {
  const problems: Problem[] = Array.from(
    { length: 25 },
    (_, i) => ({ path: `pkg/f${i}.pyc`, kind: "size", expected: 1, actual: 2 }),
  );
  const lines = startupFailureDetailLines(new FrozenPayloadIntegrityError(problems));

  assert.equal(lines.length, 1 + STARTUP_FAILURE_LOG_PROBLEMS + 1);
  assert.match(lines[0], /25 problems/);
  assert.match(lines.at(-1) ?? "", /and 5 more mismatched file\(s\)/);
  // The page summary is capped independently of the log cap.
  const summary = startupFailureSummary(new FrozenPayloadIntegrityError(problems));
  assert.equal((summary.match(/pkg\/f\d+\.pyc/g) ?? []).length, STARTUP_FAILURE_SUMMARY_PATHS);
  assert.match(summary, /等/);
});

test("[#2506] a long path is shortened on the page but kept whole in the log", () => {
  const longPath = `services/${"x".repeat(200)}/sandbox.cpython-312.pyc`;
  const copy = startupFailureCopy(new FrozenPayloadIntegrityError([{ path: longPath, kind: "size", expected: 1, actual: 2 }]));

  assert.ok(!copy.summary.includes(longPath), "the page summary truncates a very long path");
  assert.ok(copy.detailLines.some((line) => line.includes(longPath)), "shell.log keeps the searchable path");
  assert.match(copy.summary, /sandbox\.cpython-312\.pyc$|sandbox\.cpython-312\.pyc。/);
});

test("[#2506] a non-integrity startup failure still gets usable copy", () => {
  const err = Object.assign(new Error("EACCES: permission denied, open '/opt/sd/resources/python'"), { code: "EACCES" });
  const { summary, detailLines } = startupFailureCopy(err);

  assert.match(summary, /启动失败：EACCES: permission denied/);
  assert.match(summary, /重试/);
  assert.match(summary, /打开日志/);
  assert.match(summary, /重新安装 ScienceDiscovery/);
  assert.ok(summary.length < 400);

  const detail = detailLines.join("\n");
  assert.match(detail, /EACCES: permission denied/);

  // An oversized message is cut instead of filling the status line.
  const huge = new Error("boom ".repeat(200));
  const hugeSummary = startupFailureSummary(huge);
  assert.ok(hugeSummary.length < 320, `oversized errors must be cut, got ${hugeSummary.length} chars`);
  assert.match(hugeSummary, /…/);
});

test("[#2506] bootstrapPackaged throws the structured integrity error", () => {
  const bootstrapPackagedFn = extractFunction(bootstrapSrc, "export async function bootstrapPackaged(");
  assert.ok(bootstrapPackagedFn, "bootstrapPackaged must exist in bootstrap.ts");
  assert.match(
    bootstrapPackagedFn,
    /throw new FrozenPayloadIntegrityError\(verdict\.problems\)/,
    "the integrity failure must carry every problem, not only its first path",
  );
  assert.ok(
    !/throw new Error\(\s*`frozen payload integrity check FAILED/.test(bootstrapPackagedFn),
    "the bare-Error throw must be replaced by the structured one",
  );
});

test("[#2506] startupFlow catches its whole body and surfaces the failure", () => {
  const flowFn = extractFunction(mainSrc, "async function startupFlow(");
  const bodyFn = extractFunction(mainSrc, "async function startupFlowBody(");
  const surfaceFn = extractFunction(mainSrc, "async function surfaceStartupFailure(");
  assert.ok(flowFn && bodyFn && surfaceFn, "startupFlow, its body and surfaceStartupFailure must exist");

  // The wrapper must await the body inside try, so a reject cannot escape.
  assert.match(flowFn, /try \{\s*await startupFlowBody\(proxyEnv\);\s*\} catch \(err\) \{\s*await surfaceStartupFailure\(err\);/,
    "startupFlow must await its body inside try/catch and report through surfaceStartupFailure");
  // The body is the one that awaits the backend work, so the catch covers it.
  assert.match(bodyFn, /await ensureBackend\(endpoints, proxyEnv, dataDir\)/,
    "startupFlowBody must still be the place that awaits ensureBackend/bootstrapPackaged");

  // Reporting: shell.log detail first, then a fresh loading page + error stage.
  assert.match(surfaceFn, /startupFailureCopy\(err\)/);
  assert.match(surfaceFn, /log\(`startup failed: \$\{line\}`\)/,
    "the failure reason must reach shell.log, not only the console");
  assert.match(surfaceFn, /if \(quitConfirmed\) return;/, "a quitting app must not push a stage to a dying window");
  assert.match(surfaceFn, /await showLoading\(\)/,
    "the fresh loading page must register its listener before the error stage is pushed");
  assert.match(surfaceFn, /pushStage\("error", failure\.summary\)/);
});

test("[#2506] the whenReady chain consumes its own rejections", () => {
  const readyAt = mainSrc.indexOf("void app.whenReady().then(async () => {");
  assert.ok(readyAt >= 0, "the whenReady chain must exist");
  const chainTail = mainSrc.slice(readyAt);
  assert.match(chainTail, /\}\)\.catch\(\(err\) => \{[\s\S]*?surfaceStartupFailure\(err\)/,
    "the ready chain must end with a .catch that surfaces the failure instead of leaving an unhandled rejection");
});
