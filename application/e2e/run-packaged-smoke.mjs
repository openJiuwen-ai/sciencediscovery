#!/usr/bin/env node
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Cross-platform packaged Electron client E2E driver (Plan A: tier:l4).
 *
 * Modes:
 *   node application/e2e/run-packaged-smoke.mjs [--installer <setup.exe|app.dmg>] [--exe <binary>]
 *   node application/e2e/run-packaged-smoke.mjs --drb59 --installer <setup.exe>
 *   node application/e2e/run-packaged-smoke.mjs --gaia --installer <setup.exe>
 *   node application/e2e/run-packaged-smoke.mjs --m13 --installer <setup.exe> | --exe <binary>
 *   node application/e2e/run-packaged-smoke.mjs --m08-path --exe <binary>
 *   node application/e2e/run-packaged-smoke.mjs --m08-path-local --exe <binary>
 *   node application/e2e/run-packaged-smoke.mjs --m11-state --exe <binary>
 *
 * --m08-path runs the M08 PATH packaged suite (live model required);
 * --m08-path-local runs only PKG-POS-02 with the local deterministic model
 * through the real HyperBot tool loop and needs no live-model credentials.
 *
 * --m11-state runs the M11 STATE packaged suite (IDEA-LIFE-01 and IDEA-LIFE-03)
 * with the local deterministic model through the real HyperBot tool loop and
 * needs no live-model credentials.
 *
 * - On Windows with --installer <setup.exe>: runs NSIS silent install (/S /D=<tmp>),
 *   executes the Electron Playwright smoke suite, then runs NSIS silent uninstall (/S)
 *   and verifies install directory cleanup.
 * - On macOS with --installer <app.dmg>: mounts via hdiutil -nobrowse, copies .app
 *   to a throwaway directory, executes the Electron Playwright smoke suite, and detaches.
 * - With --exe <binary> (or SD_E2E_ELECTRON_EXE): drives an already-unpacked executable directly.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyFrozenManifest } from "../../scripts/lib/frozen-manifest.mjs";

const startedAt = new Date().toISOString();
const here = dirname(fileURLToPath(import.meta.url));

/** Fill missing real-model variables from the repository root `.env`; never log values. */
function loadRealLlmEnvFromDotEnv() {
  const configured = process.env.SD_E2E_ENV_FILE?.trim();
  const candidates = [configured, resolve(here, "../..", ".env")].filter(Boolean);
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file) return;
  let contents;
  try { contents = readFileSync(file, "utf8"); } catch { return; }
  const allowed = new Set(["CI_ALLOW_REAL", "E2E_REAL", "E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN", "E2E_LLM_API_VARIANT", "E2E_LLM_VARIANT"]);
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const assignment = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const separator = assignment.indexOf("=");
    if (separator <= 0) continue;
    const key = assignment.slice(0, separator).trim();
    if (!allowed.has(key) || process.env[key]?.trim()) continue;
    let value = assignment.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (value) process.env[key] = value;
  }
}

function summarizeReportTests(report) {
  const tests = [];
  const walk = (suites, parents) => {
    for (const suite of suites ?? []) {
      const titlePath = [...parents, suite.title].filter(Boolean);
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
          const annotations = Array.isArray(test.annotations) ? test.annotations : [];
          const results = Array.isArray(test.results) ? test.results : [];
          const status = String(test.status ?? results.at(-1)?.status ?? "unknown");
          const blockedAnnotation = annotations.some((annotation) => annotation.type === "BLOCKED");
          tests.push({
            title: [...titlePath, spec.title].join(" > "),
            status,
            blockedAnnotation,
            annotations,
            results,
          });
        }
      }
      walk(suite.suites ?? [], titlePath);
    }
  };
  walk(report?.suites, []);
  const passed = tests.filter((test) => test.status === "expected" && test.results.some((result) => result.status === "passed"));
  const failed = tests.filter((test) => test.status === "unexpected"
    || test.results.some((result) => ["failed", "timedOut", "interrupted"].includes(String(result.status))));
  const flaky = tests.filter((test) => test.status === "flaky");
  const blocked = tests.filter((test) => test.status === "skipped" && test.blockedAnnotation);
  const unannotatedSkipped = tests.filter((test) => test.status === "skipped" && !test.blockedAnnotation);
  return {
    total: tests.length,
    passed: passed.length,
    failed: failed.length,
    flaky: flaky.length,
    blocked: blocked.length,
    unannotatedSkipped: unannotatedSkipped.length,
    blockedCases: blocked.map((test) => ({
      title: test.title,
      reason: test.annotations.find((annotation) => annotation.type === "BLOCKED")?.description ?? "",
    })),
    failedCases: failed.map((test) => test.title),
    subitemBlocked: tests
      .filter((test) => test.status === "expected" && test.blockedAnnotation)
      .flatMap((test) => test.annotations
        .filter((annotation) => annotation.type === "BLOCKED")
        .map((annotation) => ({ title: test.title, reason: annotation.description ?? "" }))),
  };
}

function parseArgs(argv) {
  const opts = {
    installer: "", exe: "", tier: "l4", biomni: false, drb59: false, gaia: false,
    m13: false, m14: false, m08Path: false, m08PathLocal: false, m11State: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--installer" && argv[i + 1]) opts.installer = resolve(argv[++i]);
    else if (argv[i] === "--exe" && argv[i + 1]) opts.exe = resolve(argv[++i]);
    else if (argv[i] === "--l5") opts.tier = "l5";
    else if (argv[i] === "--biomni") { opts.biomni = true; opts.tier = "l5"; }
    else if (argv[i] === "--drb59") { opts.drb59 = true; opts.tier = "l5"; }
    else if (argv[i] === "--gaia") { opts.gaia = true; opts.tier = "l5"; }
    else if (argv[i] === "--m13") opts.m13 = true;
    else if (argv[i] === "--m14") opts.m14 = true;
    else if (argv[i] === "--m08-path") { opts.m08Path = true; opts.tier = "l5"; }
    else if (argv[i] === "--m08-path-local") { opts.m08PathLocal = true; opts.tier = "l5"; }
    else if (argv[i] === "--m11-state") { opts.m11State = true; opts.tier = "l5"; }
  }
  return opts;
}

async function waitForFrozenVerifyProbe(resourcesPath, timeoutMs = 180_000) {
  if (!resourcesPath) return;
  const inflight = join(resourcesPath, ".frozen-verified.inflight");
  if (!existsSync(inflight)) return;
  const deadline = Date.now() + timeoutMs;
  console.log(`[packaged-smoke] Waiting for installer frozen-verify probe to release ${resourcesPath}`);
  while (existsSync(inflight) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  if (existsSync(inflight)) {
    console.error(`[packaged-smoke] Installer frozen-verify probe marker remains after ${timeoutMs}ms: ${inflight}`);
  } else {
    console.log("[packaged-smoke] Installer frozen-verify probe completed");
  }
}

function stopProcessesOwnedByInstall(installDir) {
  if (process.platform !== "win32" || !installDir) return true;
  const root = installDir.replace(/[\\/]+$/u, "");
  const rootBase64 = Buffer.from(root, "utf8").toString("base64");
  const script = `$root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${rootBase64}'))
$prefix = $root.TrimEnd('\\') + '\\'
$owned = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
if ($owned.Count -eq 0) { Write-Output '[packaged-smoke] No install-owned processes remain'; exit 0 }
foreach ($proc in $owned) {
  Write-Output ('[packaged-smoke] Stopping install-owned process pid={0} parent={1} name={2} path={3}' -f $proc.ProcessId, $proc.ParentProcessId, $proc.Name, $proc.ExecutablePath)
  & taskkill.exe /PID $proc.ProcessId /T /F | Out-String | Write-Output
}
$deadline = [DateTime]::UtcNow.AddSeconds(20)
do {
  Start-Sleep -Milliseconds 500
  $remaining = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
} while ($remaining.Count -gt 0 -and [DateTime]::UtcNow -lt $deadline)
if ($remaining.Count -gt 0) {
  foreach ($proc in $remaining) { Write-Output ('[packaged-smoke] Still running pid={0} name={1} path={2}' -f $proc.ProcessId, $proc.Name, $proc.ExecutablePath) }
  exit 3
}
exit 0`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error || result.status !== 0) {
    console.error(`[packaged-smoke] Could not stop all processes owned by ${installDir}: ${result.error?.message ?? `exit ${result.status}`}`);
    return false;
  }
  return true;
}

function writeSummary(resultDir, payload) {
  mkdirSync(resultDir, { recursive: true });
  writeFileSync(
    resolve(resultDir, "desktop-packaged.json"),
    `${JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), ...payload }, null, 2)}\n`,
  );
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.tier === "l5") loadRealLlmEnvFromDotEnv();
  if ([opts.biomni, opts.drb59, opts.gaia, opts.m13, opts.m08Path, opts.m08PathLocal, opts.m11State].filter(Boolean).length > 1) {
    console.error("Choose at most one of --biomni, --drb59, --gaia, --m13, --m08-path, --m08-path-local and --m11-state.");
    return 2;
  }
  if (opts.m13 && opts.tier === "l5") {
    console.error("--m13 cannot be combined with --l5/--biomni/--drb59/--gaia.");
    return 2;
  }
  const resultsRoot = resolve(process.env.CI_RESULTS_DIR || ".ci-results");
  const runDir = resolve(resultsRoot, "desktop-runs", "packaged");
  mkdirSync(runDir, { recursive: true });

  if (opts.biomni) {
    const reason = "no Windows BiomniBench L5 cases are currently enabled (da-13-3 is temporarily disabled)";
    console.error(`BLOCKED: ${reason}`);
    writeSummary(resultsRoot, { mode: "packaged-l5", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
    return 2;
  }

  if (opts.m13 && process.platform !== "win32") {
    const reason = `M13 Windows installed-client suite requires win32 (current: ${process.platform})`;
    console.error(`BLOCKED: ${reason}`);
    writeSummary(resultsRoot, { mode: "packaged-m13", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
    return 2;
  }

  if (process.platform !== "win32" && process.platform !== "darwin") {
    const reason = `packaged Electron smoke requires win32 or darwin (current: ${process.platform})`;
    console.error(`BLOCKED: ${reason}`);
    writeSummary(resultsRoot, { mode: "packaged", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
    return 2;
  }

  if ((opts.m08Path || opts.m08PathLocal) && process.platform !== "win32") {
    const reason = `M08 PATH packaged suite requires Windows (current: ${process.platform})`;
    console.error(`BLOCKED: ${reason}`);
    writeSummary(resultsRoot, { mode: "packaged", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
    return 2;
  }

  if (opts.m11State && process.platform !== "win32") {
    const reason = `M11 STATE packaged suite requires Windows (current: ${process.platform})`;
    console.error(`BLOCKED: ${reason}`);
    writeSummary(resultsRoot, { mode: "packaged", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
    return 2;
  }

  if (opts.tier === "l5" && !opts.m08PathLocal && !opts.m11State) {
    const missing = ["E2E_LLM_BASE_URL", "E2E_LLM_MODEL", "E2E_LLM_TOKEN"].filter((k) => !process.env[k]?.trim());
    if (opts.drb59 || opts.gaia) {
      if (process.platform !== "win32") missing.push("Windows host");
      if (opts.gaia && !process.env.GAIA_INPUT_DIR?.trim()) missing.push("GAIA_INPUT_DIR");
    } else if (opts.biomni) {
      missing.push(...["BIOMNI_DATA_ROOT", "BIOMNI_JUDGE_BASE_URL", "BIOMNI_JUDGE_MODEL", "BIOMNI_JUDGE_API_KEY"].filter(k => !process.env[k]?.trim()));
      if (process.platform !== "win32") missing.push("Windows host");
    }
    if (process.env.CI_ALLOW_REAL !== "1" && process.env.E2E_REAL !== "1") missing.unshift("CI_ALLOW_REAL=1");
    if (missing.length) {
      const reason = `packaged L5 real suite requires ${missing.join(", ")}`;
      console.error(`BLOCKED: ${reason}`);
      writeSummary(resultsRoot, { mode: "packaged-l5", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
      return 2;
    }
  }

  const cli = resolve(".e2e/node_modules/playwright/cli.js");
  if (!existsSync(cli)) {
    const reason = "Playwright is not installed in .e2e";
    console.error(`BLOCKED: ${reason}`);
    writeSummary(resultsRoot, { mode: "packaged", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
    return 2;
  }

  const configuredTempRoot = process.env.SD_E2E_TEMP_ROOT?.trim();
  const tempRoot = configuredTempRoot ? resolve(configuredTempRoot) : tmpdir();
  const workDir = mkdtempSync(join(tempRoot, "sd-packaged-smoke-"));
  let exePath = opts.exe || process.env.SD_E2E_ELECTRON_EXE?.trim() || "";
  let windowsInstallDir = "";
  let uninstallAttempted = false;
  let primaryFailure = "";
  let uninstallFailure = "";
  let processCleanupFailure = "";
  let macMountDir = "";

  try {
    if (opts.installer) {
      if (!existsSync(opts.installer)) {
        throw new Error(`Installer not found: ${opts.installer}`);
      }
      if (process.platform === "win32") {
        windowsInstallDir = join(workDir, "install");
        if (windowsInstallDir.length > 66) {
          throw new Error(`Windows install root exceeds the frozen payload path budget (66 chars): ${windowsInstallDir} (${windowsInstallDir.length})`);
        }
        console.log(`[packaged-smoke] Silent NSIS install -> ${windowsInstallDir} (${windowsInstallDir.length} chars)`);
        // NSIS requires /D= to be the last parameter without surrounding quotes.
        const installRes = spawnSync(opts.installer, ["/S", `/D=${windowsInstallDir}`], {
          stdio: "inherit",
          timeout: 300_000,
        });
        if (installRes.status !== 0) {
          throw new Error(`NSIS silent install failed with exit code ${installRes.status}`);
        }
        await waitForFrozenVerifyProbe(join(windowsInstallDir, "resources"));
        exePath = join(windowsInstallDir, "ScienceDiscovery.exe");
        const resourcesPath = join(windowsInstallDir, "resources");
        if (opts.tier === "l5" || opts.m13) {
          const build = JSON.parse(readFileSync(join(resourcesPath, "version.json"), "utf8"));
          if (build.agentBackend !== "hyperbot") throw new Error("Windows packaged L5/M13 requires a HyperBot installer");
        }
        const manifestPath = join(resourcesPath, "frozen-manifest.json");
        if (!existsSync(manifestPath)) {
          throw new Error(`Installed payload is missing frozen-manifest.json: ${manifestPath}`);
        }
        const frozenManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        const verification = await verifyFrozenManifest(frozenManifest, (entryPath) => {
          const [rootKey, ...parts] = entryPath.split("/");
          const base = rootKey === "jw"
            ? join(resourcesPath, "backend", "jw", "frozen", "sd-jw", "sd-jw")
            : rootKey === "services"
              ? join(resourcesPath, "envs-template", "frozen", "sd-services", "sd-services")
              : join(resourcesPath, "__invalid_manifest_root__");
          return join(base, ...parts);
        });
        if (verification.problems.length > 0) {
          const examples = verification.problems.slice(0, 5)
            .map((problem) => `${problem.kind}:${problem.path}`).join(", ");
          throw new Error(`Installed frozen payload failed verification (${verification.problems.length}/${verification.checked}); ${examples}`);
        }
        console.log(`[packaged-smoke] Installed frozen payload verified (${verification.checked} files)`);
      } else if (process.platform === "darwin") {
        macMountDir = join(workDir, "mnt");
        const appCopyDir = join(workDir, "app");
        mkdirSync(macMountDir, { recursive: true });
        mkdirSync(appCopyDir, { recursive: true });
        console.log(`[packaged-smoke] Attaching DMG -> ${macMountDir}`);
        const attach = spawnSync("hdiutil", ["attach", opts.installer, "-nobrowse", "-mountpoint", macMountDir], {
          stdio: "inherit",
        });
        if (attach.status !== 0) throw new Error(`hdiutil attach failed (${attach.status})`);
        const copy = spawnSync("cp", ["-R", join(macMountDir, "ScienceDiscovery.app"), appCopyDir], {
          stdio: "inherit",
        });
        if (copy.status !== 0) throw new Error(`cp .app failed (${copy.status})`);
        exePath = join(appCopyDir, "ScienceDiscovery.app", "Contents", "MacOS", "ScienceDiscovery");
      }
    }

    if (!exePath || !existsSync(exePath)) {
      const reason = `packaged Electron executable not found: ${exePath || "<unset>"}`;
      console.error(`BLOCKED: ${reason}`);
      writeSummary(resultsRoot, { mode: "packaged", status: "blocked", result: "BLOCKED", reason, exitCode: 2 });
      return 2;
    }

    if (!opts.installer && process.platform === "win32" && (opts.tier === "l5" || opts.m13)) {
      const resourcesPath = join(dirname(exePath), "resources");
      const versionPath = join(resourcesPath, "version.json");
      if (!existsSync(versionPath)) {
        throw new Error(`Windows packaged L5/M13 requires a HyperBot payload; missing ${versionPath}`);
      }
      const build = JSON.parse(readFileSync(versionPath, "utf8"));
      if (build.agentBackend !== "hyperbot") {
        throw new Error(`Windows packaged L5/M13 requires a HyperBot payload (agentBackend=${build.agentBackend ?? "unknown"})`);
      }
    }

    const reportPath = resolve(runDir, "playwright-results.json");
    const osTag = process.platform === "win32" ? "@os:windows" : "@os:macos";
    const tierTag = opts.m14 ? "@suite:m14" : opts.tier === "l5" ? "@tier:l5" : "@tier:l4";
    const drbTag = "@benchmark:drb59";
    const selection = opts.drb59 ? `(?=.*${drbTag})`
      : opts.biomni ? "(?=.*Windows BiomniBench-)" : opts.gaia ? "(?=.*@benchmark:gaia)"
        : opts.m14 ? "(?=.*@suite:m14)" : "";
    const runGaia = opts.tier === "l5" && process.platform === "win32" && !opts.drb59 && !opts.biomni
      && Boolean(process.env.GAIA_INPUT_DIR?.trim());
    const gaiaFilter = runGaia ? "" : "(?!.*@benchmark:gaia)";
    const grepPattern = opts.m13
      ? `^${gaiaFilter}(?=.*${osTag})(?=.*@suite:m13)`
      : `^${gaiaFilter}(?=.*${osTag})(?=.*${tierTag})${selection}`;
    const suiteConfig = opts.m08Path || opts.m08PathLocal
      ? "application/e2e/research-package-path/playwright.config.ts"
      : opts.m11State ? "application/e2e/idea-tree-state/playwright.config.ts" : "";
    const config = resolve(suiteConfig || "application/e2e/playwright.config.ts");
    const grepArgs = opts.m08Path
      ? []
      : opts.m08PathLocal ? ["--grep", "PKG-POS-02"] : opts.m11State ? [] : ["--grep", grepPattern];
    const suiteLabel = opts.m08Path
      ? "M08 PATH"
      : opts.m08PathLocal ? "M08 PATH local"
        : opts.m11State ? "M11 STATE local" : `${osTag} ${opts.m13 ? "@suite:m13" : tierTag}`;

    console.log(`[packaged-smoke] Running Playwright Electron suite (${suiteLabel}) against ${exePath}`);
    const pw = spawnSync(
      process.execPath,
      [
        cli, "test", "--config", config, ...grepArgs,
        "--output", resolve(runDir, "test-results"),
        ...(opts.tier === "l5" && !suiteConfig ? ["--workers=2"] : []),
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          CI: "1",
          CI_RESULT_FILE: reportPath,
          SD_E2E_ELECTRON_EXE: exePath,
          // Keep the clients' per-case data under the short, run-owned directory.
          ...(process.platform === "win32" && configuredTempRoot ? { SD_E2E_TEMP_ROOT: workDir } : {}),
        },
      },
    );

    let uninstallOk = true;
    let installedProcessesStopped = true;
    if (windowsInstallDir) {
      await waitForFrozenVerifyProbe(join(windowsInstallDir, "resources"));
      installedProcessesStopped = stopProcessesOwnedByInstall(windowsInstallDir);
      if (!installedProcessesStopped) processCleanupFailure = `install-owned processes remain before uninstall: ${windowsInstallDir}`;
      const uninstaller = join(windowsInstallDir, "Uninstall ScienceDiscovery.exe");
      if (existsSync(uninstaller)) {
        console.log(`[packaged-smoke] Silent NSIS uninstall <- ${windowsInstallDir}`);
        uninstallAttempted = true;
        const uninstallRes = spawnSync(uninstaller, ["/S"], { stdio: "inherit", timeout: 180_000 });
        uninstallOk = uninstallRes.status === 0;
        if (!uninstallOk) {
          uninstallFailure = `silent uninstall failed (status=${uninstallRes.status}, signal=${uninstallRes.signal ?? "none"})`;
          console.error(`[packaged-smoke] Cleanup ${uninstallFailure}`);
        }
      }
    }

    const report = existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) : undefined;
    const m14Expected = 18;
    const m14Summary = opts.m14 && report ? summarizeReportTests(report) : undefined;
    const m13Summary = opts.m13 && report ? summarizeReportTests(report) : undefined;
    const expected = opts.m13 ? 44
      : opts.m14 ? m14Expected
        : opts.m08Path ? 2 : opts.m08PathLocal ? 1 : opts.m11State ? 2
          : opts.drb59 || opts.gaia ? 1 : opts.biomni ? 0
            : opts.tier === "l5" ? (process.platform === "win32" ? 4 : 6)
              : process.platform === "win32" ? 19 : 2;
    const m13Passed = Boolean(report && report.stats?.expected === expected && report.stats?.unexpected === 0
      && report.stats?.skipped === 0 && report.stats?.flaky === 0);
    const passed = opts.m14
      ? pw.status === 0 && uninstallOk && installedProcessesStopped && m14Summary !== undefined
        && m14Summary.total === m14Expected && m14Summary.failed === 0 && m14Summary.flaky === 0
        && m14Summary.unannotatedSkipped === 0 && m14Summary.passed + m14Summary.blocked === m14Expected
      : pw.status === 0 && uninstallOk && installedProcessesStopped && (opts.m13
        ? m13Passed
        : report?.stats?.expected === expected && report.stats.unexpected === 0 && report.stats.skipped === 0 && report.stats.flaky === 0);
    const m13Blocked = Boolean(opts.m13 && !passed && pw.status === 0 && uninstallOk && installedProcessesStopped
      && m13Summary !== undefined && m13Summary.total === expected && m13Summary.failed === 0 && m13Summary.flaky === 0
      && m13Summary.unannotatedSkipped === 0 && m13Summary.blocked > 0);
    const allBlocked = opts.m14 && passed && m14Summary?.blocked === m14Expected;
    const result = opts.m14
      ? (passed ? (m14Summary.blocked > 0 ? (allBlocked ? "BLOCKED" : "PASS_WITH_BLOCKED") : "PASS") : "FAIL")
      : opts.m13
        ? (passed ? "PASS" : m13Blocked ? "BLOCKED" : "FAIL")
        : (passed ? "PASS" : "FAIL");
    const exitCode = opts.m13 && !passed ? (m13Blocked ? 2 : 1) : passed ? 0 : 1;
    const status = opts.m14
      ? (allBlocked ? "blocked" : passed ? "passed" : "failed")
      : opts.m13
        ? (passed ? "passed" : m13Blocked ? "blocked" : "failed")
        : (passed ? "passed" : "failed");
    writeSummary(resultsRoot, {
      mode: opts.m13 ? "packaged-m13" : "packaged",
      platform: process.platform,
      executable: exePath,
      status,
      result,
      ...(opts.m13 ? {
        suite: "m13",
        blocked: m13Summary?.blocked ?? report?.stats?.skipped ?? null,
        expectedTests: expected,
        caseSummary: m13Summary,
      } : {}),
      playwrightExitCode: pw.status,
      uninstallOk,
      installedProcessesStopped,
      ...(opts.m14 ? {
        expectedCases: m14Expected,
        caseSummary: m14Summary,
      } : {}),
      ...([uninstallFailure, processCleanupFailure].filter(Boolean).length
        ? { cleanupFailure: [uninstallFailure, processCleanupFailure].filter(Boolean).join("; ") }
        : {}),
      reportStats: report?.stats ?? null,
      exitCode,
    });
    return exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    primaryFailure = message;
    console.error(`[packaged-smoke] FAIL: ${message}`);
    writeSummary(resultsRoot, {
      mode: "packaged",
      platform: process.platform,
      status: "failed",
      result: "FAIL",
      reason: message,
      exitCode: 1,
    });
    return 1;
  } finally {
    // A preflight error can throw before the normal test-and-uninstall path.
    // Still run NSIS cleanup so the diagnostic path does not leave registry
    // entries or a half-installed tree behind.
    let cleanupFailure = "";
    if (windowsInstallDir && !uninstallAttempted) {
      await waitForFrozenVerifyProbe(join(windowsInstallDir, "resources"));
      if (!stopProcessesOwnedByInstall(windowsInstallDir)) {
        processCleanupFailure = `install-owned processes remain before cleanup uninstall: ${windowsInstallDir}`;
      }
      const uninstaller = join(windowsInstallDir, "Uninstall ScienceDiscovery.exe");
      if (existsSync(uninstaller)) {
        console.log(`[packaged-smoke] Cleanup uninstall <- ${windowsInstallDir}`);
        const uninstallRes = spawnSync(uninstaller, ["/S"], { stdio: "inherit", timeout: 180_000 });
        if (uninstallRes.status !== 0) {
          uninstallFailure = `silent uninstall failed (status=${uninstallRes.status}, signal=${uninstallRes.signal ?? "none"})`;
          console.error(`[packaged-smoke] Cleanup ${uninstallFailure}`);
        }
      }
    }
    if (windowsInstallDir && !stopProcessesOwnedByInstall(windowsInstallDir)) {
      processCleanupFailure ||= `install-owned processes remain after uninstall: ${windowsInstallDir}`;
    }
    if (macMountDir) {
      spawnSync("hdiutil", ["detach", macMountDir, "-force"], { stdio: "ignore" });
    }
    const deferWindowsTempCleanup = process.platform === "win32"
      && windowsInstallDir !== ""
      && process.env.SD_E2E_SUBST_CREATED === "1";
    if (deferWindowsTempCleanup) {
      // The workflow owns the S: subst mapping. Remove that mapping first, then
      // delete this exact uniquely named directory from RUNNER_TEMP's physical path.
      const marker = resolve(resultsRoot, "windows-temp-workdir.txt");
      writeFileSync(marker, `${basename(workDir)}\n`);
      console.log(`[packaged-smoke] Deferring temporary directory removal until the workflow unmaps S: (${marker})`);
    } else {
      let removeError;
      // NSIS and Windows Defender can keep a just-uninstalled file tree open
      // briefly. Retry for up to a minute before reporting EBUSY.
      for (let attempt = 0; attempt < 12; attempt += 1) {
        try {
          rmSync(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 500 });
          removeError = undefined;
          break;
        } catch (error) {
          removeError = error;
          if (attempt < 11) await new Promise((resolveWait) => setTimeout(resolveWait, 5_000));
        }
      }
      if (removeError) {
        cleanupFailure = `temporary directory removal failed: ${removeError.message}`;
        console.error(`[packaged-smoke] Cleanup failed (${workDir}): ${cleanupFailure}`);
      }
    }
    cleanupFailure = [uninstallFailure, processCleanupFailure, cleanupFailure].filter(Boolean).join("; ");
    if (cleanupFailure) {
      writeSummary(resultsRoot, {
        mode: "packaged",
        platform: process.platform,
        status: "failed",
        result: "FAIL",
        ...(primaryFailure ? { reason: primaryFailure } : {}),
        cleanupFailure,
        exitCode: 1,
      });
      process.exitCode = 1;
    }
  }
}

const result = await run();
process.exitCode = process.exitCode || result;
