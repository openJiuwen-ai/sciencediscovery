import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reconcileDesktopResults } from "./desktop-report.mjs";
import { summarizePlaywrightReport } from "./desktop-result.mjs";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });

function report(id, results = []) {
  return { suites: [{ specs: [{ id, file: "fixture.spec.ts", title: id, tests: [{ projectName: "desktop-chromium", results }] }] }] };
}

async function fixture(t, modes) {
  const root = await mkdtemp(join(tmpdir(), "desktop-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const plan = report("required");
  const actual = report("required", [{ status: "passed" }]);
  const write = (file, value) => writeFile(file, JSON.stringify(value));
  for (const mode of modes) {
    const dir = join(root, "desktop-runs", mode);
    await mkdir(dir, { recursive: true });
    await write(join(dir, "plan.json"), plan);
    await write(join(dir, "playwright-results.json"), actual);
    await write(join(root, `desktop-${mode}.json`), { mode, status: "passed", exitCode: 0, playwrightExitCode: 0, ...summarizePlaywrightReport(plan, actual) });
  }
  return root;
}

test("desktop evidence requires every selected mode to report a complete pass", async t => {
  const root = await fixture(t, ["ui-st"]);
  assert.deepEqual((await reconcileDesktopResults(root)).problems, ["mocked: desktop result summary is missing"]);
});

test("desktop reconciliation recomputes identity coverage from the collected plan and report", async t => {
  const root = await fixture(t, ["ui-st", "mocked"]);
  assert.deepEqual((await reconcileDesktopResults(root)).problems, []);
  const path = join(root, "desktop-runs", "ui-st", "playwright-results.json");
  await writeFile(path, JSON.stringify(report("foreign", [{ status: "passed" }])));
  const result = await reconcileDesktopResults(root);
  assert.ok(result.problems.includes("ui-st: reconciled result is FAIL"));
  assert.ok(result.problems.includes("ui-st: summary cases does not match raw evidence"));
  await rm(path);
  assert.ok((await reconcileDesktopResults(root)).problems.some(problem => problem.includes("missing or invalid Desktop execution evidence")));
});

test("desktop reconciliation reads the native Windows and macOS modes", async t => {
  const root = await fixture(t, ["round2-native", "round2-macos"]);
  const modes = ["round2-native", "round2-macos"];
  assert.deepEqual((await reconcileDesktopResults(root, modes)).problems, []);
  await rm(join(root, "desktop-round2-native.json"));
  assert.deepEqual((await reconcileDesktopResults(root, modes)).problems, ["round2-native: desktop result summary is missing"]);
});

test("a native platform summary states the cases its host left out, and reconciliation recounts them", async t => {
  const root = await fixture(t, ["round2-macos"]);
  const dir = join(root, "desktop-runs", "round2-macos");
  const summaryPath = join(root, "desktop-round2-macos.json");
  const summary = JSON.parse(await readFile(summaryPath, "utf8"));
  const whole = { suites: [{ specs: ["required", "left-out"].map(id => ({ id, file: "fixture.spec.ts", title: id, tests: [{ projectName: "desktop-chromium", results: [] }] })) }] };
  await writeFile(join(dir, "plan-full.json"), JSON.stringify(whole));
  const selection = unscheduled => writeFile(summaryPath, JSON.stringify({ ...summary, selection: { specs: ["fixture.spec.ts"], unscheduled } }));
  await selection([{ source: "fixture.spec.ts", title: "left-out" }]);
  assert.deepEqual((await reconcileDesktopResults(root, ["round2-macos"])).problems, []);
  // Understating the remainder, or losing the plan it is counted from, fails.
  await selection([]);
  assert.deepEqual((await reconcileDesktopResults(root, ["round2-macos"])).problems, ["round2-macos: unscheduled Desktop cases do not match the full plan"]);
  await rm(join(dir, "plan-full.json"));
  assert.ok((await reconcileDesktopResults(root, ["round2-macos"])).problems.some(problem => problem.startsWith("round2-macos: missing or invalid full Desktop plan")));
});
