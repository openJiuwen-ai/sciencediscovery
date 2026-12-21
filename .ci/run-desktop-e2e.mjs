#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { desktopReportTests, summarizePlaywrightReport, unscheduledDesktopTests } from "./desktop-result.mjs";
import { desktopSystemSlice } from "./st-selection.mjs";
import { startSwarm, verifySwarmRuntime } from "../test/support/tagged/swarm.mjs";
import { runDesktopSystemLanes } from "./desktop-system-lanes.mjs";

// The modes CI_DESKTOP_SPECS may restrict to some spec files.
const selectable = ["mocked", "round2-system", "round2-native", "round2-macos"];
// There a restriction names what the host can run, not what a change touched,
// so the cases left out are reported with the result.
const native = ["round2-native", "round2-macos"];

const [mode] = process.argv.slice(2);
const startedAt = new Date().toISOString();

async function run() {
  const system = mode === "round2-system";
  if (!["mocked", "ui-st", "stack", "real", "round2-system", "round2-native", "round2-macos", "round2-store-ui"].includes(mode)) {
    console.error("Usage: node .ci/run-desktop-e2e.mjs mocked|ui-st|stack|real|round2-system|round2-native|round2-macos|round2-store-ui");
    return 2;
  }
  const root = resolve(process.env.CI_RESULTS_DIR || ".ci-results");
  const resultDir = resolve(root, "desktop-runs", mode);
  const planPath = resolve(resultDir, "plan.json");
  const fullPlanPath = resolve(resultDir, "plan-full.json");
  const reportPath = resolve(resultDir, "playwright-results.json");
  await mkdir(resultDir, { recursive: true });
  // A process that dies before writing its JSON must never reuse another run's report.
  await Promise.all([planPath, fullPlanPath, reportPath, resolve(root, `desktop-${mode}.json`)].map(path => rm(path, { force: true })));
  let selection;
  const finish = async (summary, exitCode) => {
    const status = exitCode === 0 ? "passed" : exitCode === 2 ? "blocked" : "failed";
    await writeFile(resolve(root, `desktop-${mode}.json`), `${JSON.stringify({
      mode, startedAt, finishedAt: new Date().toISOString(), status, exitCode, ...summary, ...(selection ? { selection } : {}),
    }, null, 2)}\n`);
    return exitCode;
  };
  const block = (reason, collectedPlan) => {
    console.error(`BLOCKED: desktop ${mode}: ${reason}`);
    if (collectedPlan) return finish({ ...summarizePlaywrightReport(collectedPlan), result: "BLOCKED", reason }, 2);
    return finish({ result: "BLOCKED", reason, planned: 0, collected: 0, executed: 0, passed: 0, failed: 0, skipped: 0, blocked: 0, capability_not_present: 0, not_run: 0 }, 2);
  };
  if (mode === "stack") {
    const required = ["E2E_API_TOKEN", "E2E_BASE_URL"];
    const missing = required.filter(name => !process.env[name]?.trim());
    if (missing.length) return block(`requires ${missing.join(", ")}`);
  }
  if (mode === "real") {
    const required = ["E2E_API_TOKEN", "E2E_BASE_URL", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN"];
    const missing = required.filter(name => !process.env[name]?.trim());
    if (process.env.CI_ALLOW_REAL !== "1") missing.unshift("CI_ALLOW_REAL=1");
    if (missing.length) return block(`requires ${missing.join(", ")}`);
  }
  // Cross-branch Store evidence has an explicit production-backend dependency;
  // it is not part of the 141-case client/Electron gate or default selection.
  if (mode === "round2-store-ui") {
    const backendRoot = process.env.ROUND2_API_ROOT?.trim();
    if (!backendRoot) return block("requires ROUND2_API_ROOT pointing to the compiled data-ci production backend");
    if (!existsSync(resolve(backendRoot, "services/api/dist/server.js"))) return block("ROUND2_API_ROOT has no compiled services/api/dist/server.js");
  }
  // Each native suite runs only on the platform it was written for. A different
  // host has none of what the cases need, which is BLOCKED, never a FAIL that
  // looks like a product regression.
  if (mode === "round2-macos" && process.platform !== "darwin") return block("requires a real macOS host, native Electron and a signed-in graphical desktop; no Windows platform substitution");
  if (mode === "round2-native" && process.platform !== "win32") return block("requires a real Windows host, native Electron and a signed-in graphical desktop; no platform substitution");
  const cli = resolve(".e2e/node_modules/playwright/cli.js");
  if (!existsSync(cli)) return block("Playwright is not installed in .e2e");
  const desktopDir = mode === "real" ? "apps/desktop/e2e-real" : mode === "stack" ? "apps/desktop/e2e-stack" : "apps/desktop/e2e";
  const config = resolve(mode.startsWith("round2-")
    ? `${desktopDir}/${mode.slice("round2-".length)}.config.ts`
    : `${desktopDir}/playwright.config.ts`);
  if (system && !existsSync(config)) return block("Desktop System Playwright configuration is missing");
  const args = [cli, "test", "--config", config];
  if (mode === "ui-st") args.push("--grep", "@ui-st");
  if (mode === "real" && process.env.CI_DESKTOP_GREP?.trim()) {
    args.push("--grep", process.env.CI_DESKTOP_GREP.trim());
  }
  let swarm;
  let executionEnv = process.env;
  const playwright = (output, extra = []) => spawnSync(process.execPath, [...args, "--output", resolve(resultDir, "test-results"), ...extra], {
    stdio: "inherit",
    env: { ...executionEnv, CI: "1", CI_RESULT_FILE: output, ROUND2_EVIDENCE_DIR: process.env.ROUND2_EVIDENCE_DIR || resultDir, PLAYWRIGHT_GREP: "" },
  });
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  let plan = { suites: [] };
  try {
    const requested = process.env.CI_DESKTOP_SPECS || "all";
    const specPattern = file => "(?:^|[\\\\/])" + basename(file).replaceAll(".", "\\.") + "$";
    let specs;
    if ((mode === "mocked" || native.includes(mode)) && requested !== "all") {
      specs = JSON.parse(requested);
      if (!Array.isArray(specs) || !specs.length || specs.some(file => !/^apps\/desktop\/e2e\/[\w-]+\.spec\.ts$/u.test(file) || !existsSync(resolve(file)))) {
        throw new Error("Invalid Desktop changed-path selection");
      }
      if (native.includes(mode)) {
        // The whole suite, collected before the restriction narrows the plan.
        const whole = playwright(fullPlanPath, ["--list"]);
        if (whole.status !== 0) throw new Error("Playwright collection of the whole Desktop suite failed");
      }
      args.push(...specs.map(specPattern));
    }
    if (system) {
      const slice = process.env.CI_DESKTOP_SYSTEM_SLICE || "main";
      const available = readdirSync(desktopDir).filter(name => desktopSystemSlice(name) === slice)
        .map(name => desktopDir + "/" + name).sort();
      const selected = requested === "all" ? available : JSON.parse(requested);
      if (!Array.isArray(selected) || !selected.length || selected.some(file => !available.includes(file))) {
        throw new Error("Invalid Desktop System slice or spec selection: " + slice);
      }
      if (requested !== "all") specs = selected;
      args.push(...selected.map(specPattern));
    } else if (mode === "ui-st" || (mode === "mocked" && !specs)) {
      args.push("(?:^|[\\\\/])(?!system-)[^\\\\/]+\\.spec\\.ts$");
    }
    if (mode === "real" && process.env.CI_DESKTOP_FILE?.trim()) {
      const file = process.env.CI_DESKTOP_FILE.trim();
      if (!/^apps\/desktop\/e2e-real\/[\w-]+\.real\.spec\.ts$/u.test(file) || !existsSync(resolve(file))) {
        throw new Error("Invalid Desktop real file selection");
      }
      args.push(specPattern(file));
    }
    const collection = playwright(planPath, ["--list"]);
    if (collection.status !== 0) throw new Error("Playwright collection failed");
    plan = read(planPath);
    if (!desktopReportTests(plan).size || plan.errors?.length) throw new Error("Playwright collection produced no valid Desktop plan");
    if (specs) {
      const collected = new Set(plan.suites.map(suite => suite.file?.replaceAll("\\", "/").split("/").at(-1)));
      const missing = specs.filter(file => !collected.has(file.split("/").at(-1)));
      if (missing.length) throw new Error(`Desktop selected specs were not collected: ${missing.join(", ")}`);
    }
    if (specs && native.includes(mode)) {
      selection = { specs, unscheduled: unscheduledDesktopTests(plan, read(fullPlanPath)) };
      for (const { source, title } of selection.unscheduled) console.error(`Desktop ${mode}: not scheduled on this host: ${source}: ${title}`);
    }
    if (mode === "round2-system" && process.env.CI_DESKTOP_SYSTEM_SLICE === "main") {
      const count = Number(process.env.CI_DESKTOP_SYSTEM_CONCURRENCY || '1');
      if (![1, 4].includes(count)) throw new Error('Desktop System concurrency must be 1 or 4');
      if (count === 4) {
        const summary = await runDesktopSystemLanes({ args, plan, resultDir, count });
        return finish(summary, summary.exitCode);
      }
    }
    if (mode.startsWith("round2-")) {
      try {
        // Every host starts its own instance and adapter when no adapter is
        // provided; scripts/with-jiuwenswarm.sh serves Windows and macOS too.
        if (!process.env.SCIENCE_AGENT_ADAPTER_URL) {
          swarm = startSwarm({ root: process.cwd(), env: { ...process.env, CI_RUNTIME_DIR: resultDir,
            JIUWENSWARM_INSTANCE: `st-desktop-${randomUUID()}` }, log: resolve(resultDir, "swarm.log") });
          executionEnv = { ...process.env, ...await swarm.ready };
        }
        await verifySwarmRuntime(executionEnv);
      } catch (error) {
        return await block(error.message, plan);
      }
    }
    const execution = playwright(reportPath);
    const report = existsSync(reportPath) ? read(reportPath) : undefined;
    const accounting = summarizePlaywrightReport(plan, report);
    const success = execution.status === 0 && accounting.result === "PASS";
    return finish({ ...accounting, result: !success && accounting.result === "PASS" ? "FAIL" : accounting.result, playwrightExitCode: execution.status }, success ? 0 : accounting.result === "BLOCKED" ? 2 : 1);
  } catch (error) {
    console.error(`Desktop ${mode}: ${error.message}`);
    let accounting;
    try { accounting = summarizePlaywrightReport(plan); }
    catch { accounting = summarizePlaywrightReport({ suites: [] }); }
    return finish({ ...accounting, problems: [...accounting.problems, error.message], result: "FAIL" }, 1);
  } finally {
    await swarm?.stop();
  }
}

process.exitCode = await run();
