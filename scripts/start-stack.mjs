// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// [windows-desktop] Cross-platform Node equivalent of start-stack.sh for
// local (host-process) mode.
// Usage: node scripts/start-stack.mjs --mode local [--no-build] [--no-node-build]
//           [--jiuwenswarm | --no-jiuwenswarm | --hyperbot]
// The original bash script stays untouched (Linux/macOS and Docker users are
// unaffected). Every platform fork lives in scripts/lib/stack-platform.mjs.
//
// Product contract (same start order and rules as start-stack.sh):
//   start order runner → memory-graph → evolve → JiuwenSwarm → adapter → api
//   an unhealthy runner only warns (the workbench stays usable);
//   any other sidecar failure stops the stack;
//   in local mode the API runs in the foreground and Ctrl-C tears down the
//   whole stack.
//
// One deliberate difference: an unhealthy memory-graph only warns here, while
// start-stack.sh still calls wait_healthy without ignoring its failure and so
// aborts the whole stack. Scientific memory is an optional, user-toggled
// feature — /api/health reports the sidecar as "degraded" and the workbench
// stays usable, which is what the launcher (services/launcher) does too. The
// bash entry point is left untouched for Linux/macOS and Docker users.

import { existsSync, copyFileSync, rmSync } from "node:fs";
import { copyFile, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  absoluteFromRepository, apiHeapBudgetMb, findHostPython, findOnPath, isMac, isWindows,
  loadDotEnv, portAvailability, portOccupant, probeTcp, spawnService, killTree, venvPython, waitHealthy,
} from "./lib/stack-platform.mjs";
import { applyHyperbotConnectionEnv } from "./lib/hyperbot-connection.mjs";
import {
  acquireLockfileMutex, lockfileMutexIsStale, releaseLockfileMutex,
} from "./lib/stack-lockfile-mutex.mjs";

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const repositoryRoot = resolve(scriptDir, "..");
process.chdir(repositoryRoot);

// Python services print to pipes in the OEM codepage by default (GBK on
// zh-CN), which surfaces as mojibake in the shell's stack log. Force UTF-8
// std streams for every Python child spawned under this stack —
// spawnService/jiuwenswarm inherit process.env, so one assignment covers all.
process.env.PYTHONIOENCODING ??= "utf-8";
// UTF-8 mode makes the child's std streams UTF-8 regardless of the console code
// page. PYTHONIOENCODING alone left the OEM codepage (GBK on zh-CN) in the
// failure log the shell displays (#2173).
process.env.PYTHONUTF8 ??= "1";

// Desktop marker. The payload venv's sitecustomize patches subprocess
// defaults (CREATE_NO_WINDOW) only when this is set, so the console-less
// shell launch never flashes cmd windows for jw's many subprocess spawns;
// dev terminals stay untouched.
process.env.SCIENCE_AGENT_DESKTOP ??= "1";

// The desktop UI manages the Skill selection (Project settings): a run stages — and installs in JiuwenSwarm —
// just what it enabled, then aligns JiuwenSwarm's own on/off switches. Server deployments use a shared native
// catalog and therefore do not advertise those saved selections as request-scoped visibility guarantees.
process.env.SCIENCE_AGENT_SKILL_SELECTION ??= "desktop";

const say = message => process.stderr.write(`${message}\n`);
const fail = message => { say(message); process.exit(1); };
const stackStarted = Date.now();

// [SD-PERF instrumentation] start-stack 进程内的统一毫秒打点。stderr 经
// spawnStack 的 "[stack:err]" 前缀回流 shell.log，与 shell/jw 两侧的
// [SD-PERF] 行拼成同一时间线。移除打点时 git checkout 本文件即可。
const perf = (event, extra = "") =>
  say(`[SD-PERF] stack ${event} +${Date.now() - stackStarted}ms${extra ? ` ${extra}` : ""}`);
perf("script-enter");

// ---------------------------------------------------------------------------
// Argument parsing (same shape and validation as the bash version)

function parseArgs(argv) {
  const options = { mode: "", modeSeen: false, noBuild: false, noNodeBuild: false, backend: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      if (options.modeSeen) fail("--mode may only be specified once.");
      options.modeSeen = true;
      if (arg === "--mode") {
        index += 1;
        if (index >= argv.length) fail("--mode requires local or docker.");
        options.mode = argv[index];
      } else {
        options.mode = arg.slice("--mode=".length);
      }
    } else if (arg === "--no-build") options.noBuild = true;
    else if (arg === "--no-node-build") options.noNodeBuild = true;
    else if (arg === "--jiuwenswarm") options.backend = "jiuwenswarm";
    else if (arg === "--no-jiuwenswarm") options.backend = "native";
    else if (arg === "--hyperbot") options.backend = "hyperbot";
    else if (["-h", "--help"].includes(arg)) { usage(); process.exit(0); }
    else { usage(process.stderr); fail(`Unknown option: ${arg}`); }
  }
  if (!["local", "docker"].includes(options.mode)) {
    usage(process.stderr);
    fail("--mode must be local or docker.");
  }
  return options;
}

function usage(stream = process.stdout) {
  stream.write(`Usage: node scripts/start-stack.mjs --mode local [options]

  --mode local|docker   local: host processes (Windows supported).
                        docker: not supported by this script; use scripts/start-stack.sh.
  --no-build            reuse the last build and Python environments
  --no-node-build       skip pnpm install/build, still sync Python environments
  --jiuwenswarm         run agent turns on JiuwenSwarm; needs
                        \`node scripts/jiuwenswarm.mjs setup\` once
  --no-jiuwenswarm      run agent turns on the native loop
  --hyperbot            use Hyperbot (default for local source mode and Hyperbot packages)

Environment mirrors start-stack.sh, notably:
  SCIENCE_DISCOVERY_DATA_DIR / SCIENCE_AGENT_EXECUTOR / SCIENCE_AGENT_PORT /
  SCIENCE_AGENT_RUNNER_PORT / SCIENCE_DISCOVERY_HEALTH_TIMEOUT_SECONDS /
  SCIENCE_AGENT_NPM_REGISTRY / SCIENCE_AGENT_PYPI_INDEX
`);
}

const options = parseArgs(process.argv.slice(2));
if (options.mode === "docker") {
  fail("docker mode is not supported by start-stack.mjs; use scripts/start-stack.sh --mode docker.");
}

// [windows-desktop] Packaged mode (the payload tree inside an installed
// package: no pnpm/uv/host Python): skip the source-mode dependency checks
// and bootstrapping, and reuse only the service order/supervision contract
// (single source for the product contract above). The shell injects
// SCIENCE_AGENT_PYTHON_PATH (the bundled interpreter) and unpacks the envs
// on first run.
const packaged = process.env.SCIENCE_AGENT_PACKAGED === "1";
if (packaged) options.noBuild = true;

// ---------------------------------------------------------------------------
// Preparation (the prepare_local equivalent)

await loadDotEnv(join(repositoryRoot, ".env"));

// Older packaged launchers without an executor setting used JiuwenSwarm.
const defaultBackend = packaged ? "jiuwenswarm" : "hyperbot";
const backend = options.backend || process.env.SCIENCE_AGENT_EXECUTOR?.trim() || defaultBackend;
let useJiuwenswarm;
if (backend === "jiuwenswarm") {
  useJiuwenswarm = true;
  process.env.SCIENCE_AGENT_ADAPTER = "1";
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
} else if (backend === "native" || backend === "hyperbot") {
  useJiuwenswarm = false;
  delete process.env.SCIENCE_AGENT_ADAPTER;
  if (backend === "hyperbot") process.env.SCIENCE_AGENT_EXECUTOR = backend;
  else delete process.env.SCIENCE_AGENT_EXECUTOR;
} else {
  fail(`SCIENCE_AGENT_EXECUTOR must be jiuwenswarm, native, or hyperbot, got ${backend}.`);
}

const swarm = useJiuwenswarm ? await import("./jiuwenswarm.mjs") : undefined;

// Data-directory variable compatibility
if (process.env.SCIENCE_DISCOVERY_DATA_DIR) {
  if (process.env.SCIENCE_AGENT_DATA_DIR) {
    say("[compat] Both SCIENCE_DISCOVERY_DATA_DIR and SCIENCE_AGENT_DATA_DIR are set; SCIENCE_DISCOVERY_DATA_DIR takes precedence.");
  }
  process.env.SCIENCE_AGENT_DATA_DIR = process.env.SCIENCE_DISCOVERY_DATA_DIR;
} else if (process.env.SCIENCE_AGENT_DATA_DIR) {
  say("[compat] SCIENCE_AGENT_DATA_DIR is deprecated; using its value as SCIENCE_DISCOVERY_DATA_DIR.");
  process.env.SCIENCE_DISCOVERY_DATA_DIR = process.env.SCIENCE_AGENT_DATA_DIR;
}

// Dependency check: collect every problem, report them all at once (same
// semantics as the bash version; curl is no longer required — health checks
// use fetch)
const dependencyProblems = [];
const noteProblem = (headline, ...remedies) =>
  dependencyProblems.push([headline, ...remedies].map(line => `    ${line}`).join("\n"));

if (packaged) {
  // Packaged mode depends only on this process (the shell ships node) and the
  // bundled Python injected by the shell; the pnpm/uv/host discovery chain
  // does not apply (they neither exist nor need to exist on a clean machine).
  const bundled = process.env.SCIENCE_AGENT_PYTHON_PATH;
  if (!bundled || !existsSync(bundled)) {
    fail("SCIENCE_AGENT_PACKAGED=1 requires SCIENCE_AGENT_PYTHON_PATH to point at the bundled Python interpreter.");
  }
} else {
  const nodeVersion = process.versions.node.split(".").map(Number);
  if (!(nodeVersion[0] > 22 || (nodeVersion[0] === 22 && nodeVersion[1] >= 19))) {
    noteProblem(`Node.js 22.19+ is required; found ${process.versions.node}.`,
      "Upgrade it, for example: nvm install 22 && nvm use 22");
  }
  if (!findOnPath("pnpm")) {
    noteProblem("pnpm 11.1.2 is required to install and build the workspace, but no 'pnpm' is on PATH.",
      "Enable it through the bundled corepack: corepack enable && corepack prepare pnpm@11.1.2 --activate");
  }
  const hostPython = findHostPython();
  if (!hostPython) {
    noteProblem("Python 3 is required for workspace analysis, but no python interpreter was found.",
      isWindows
        ? "Install it from https://www.python.org/downloads/ (the py launcher, python3 or python are all recognised)."
        : "Install your distribution's python3 package (Debian/Ubuntu: sudo apt-get install -y python3).");
  }
  if (!findOnPath("uv")) {
    noteProblem("uv 0.9+ is required to build the Python service environments, but no 'uv' is on PATH.",
      isWindows
        ? "Install it: winget install astral-sh.uv  (or see https://docs.astral.sh/uv/)"
        : "Install it: curl -LsSf https://astral.sh/uv/install.sh | sh");
  }
  if (dependencyProblems.length) {
    process.stderr.write(`ScienceDiscovery cannot start from source: ${dependencyProblems.length} host dependency problem(s).\n\n`);
    for (const problem of dependencyProblems) process.stderr.write(`  - ${problem}\n\n`);
    process.stderr.write("  Requirements table: README.md#requirements\n  Local source mode:  docs/en/how-to/deployment.md#local-mode-host-processes\n");
    process.exit(1);
  }
  process.env.SCIENCE_AGENT_PYTHON_PATH ??= hostPython;
}
if (isMac) process.env.SCIENCE_AGENT_SHELL_PATH ??= "/bin/bash";
else if (isWindows) {
  // [windows-desktop] Windows has no /usr/bin/bash semantics: prefer Git
  // Bash, fall back to cmd. The shell-execution semantics are defined by the
  // executor layer; here we only guarantee the variable has a value.
  process.env.SCIENCE_AGENT_SHELL_PATH ??=
    findOnPath("bash") ?? process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe";
} else {
  process.env.SCIENCE_AGENT_SHELL_PATH ??= "/usr/bin/bash";
}

// Sandbox provider resolution: Windows runs without one — the runner probes
// its own capability in-process and degrades gracefully (direct execution,
// approval fallback applies), so the startup chain never exits here. `none` is
// the macOS direct-execution opt-in ([mac-direct]): the shell passes it only
// for an installation that turned the switch on, and the evolve side still
// enforces the per-run confirmation on top.
let sandboxProvider = process.env.SCIENCE_AGENT_SANDBOX_PROVIDER ?? "auto";
if (sandboxProvider === "auto") {
  if (isMac) sandboxProvider = "seatbelt";
  else if (isWindows) {
    sandboxProvider = "";
    say("[platform] Windows host: no native sandbox provider; the runner will report its capability and degrade gracefully (direct execution, approval fallback applies).");
  } else sandboxProvider = "bubblewrap";
}
if (!["", "bubblewrap", "seatbelt", "none"].includes(sandboxProvider)) {
  fail("SCIENCE_AGENT_SANDBOX_PROVIDER must be auto, bubblewrap, seatbelt, or none.");
}

// Data-directory resolution + one-time migration of a legacy data/ tree
const dataDir = absoluteFromRepository(repositoryRoot, process.env.SCIENCE_DISCOVERY_DATA_DIR ?? ".sciencediscovery-data");
if (!process.env.SCIENCE_DISCOVERY_DATA_DIR) {
  const legacy = join(repositoryRoot, "data");
  if (existsSync(legacy)) {
    if (existsSync(dataDir)) {
      say(`[compat] Skipped moving legacy data directory ${legacy} to ${dataDir}: target already exists.`);
    } else {
      try {
        await rename(legacy, dataDir);
        say(`[compat] Moved legacy data directory ${legacy} to ${dataDir}.`);
      } catch (error) {
        // On Windows the rename fails while the directory is in use (locked).
        fail(`[compat] Could not move legacy data directory ${legacy}: ${error.message}. Close the programs using it and retry.`);
      }
    }
  }
}

// Shared by the API and Hyperbot's host extension for per-skill switches.
process.env.SCIENCE_AGENT_HYPERBOT_SKILLS_STATE ||= join(dataDir, "hyperbot", "skills-state.json");
// Managed skill packages the user creates or imports into the catalog.
process.env.SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT ||= join(dataDir, "skills");

// Hyperbot connection settings saved from the product live in the data
// directory, with a read-only preset under the install's config/hyperbot/. Fill
// only variables the operator has not set, so an explicit environment still
// wins. A malformed file must not stop the stack: the API and the shell report
// it as a readable configuration error instead (#2173).
const hyperbotConnection = applyHyperbotConnectionEnv(process.env, { dataDir, repositoryRoot });
if (hyperbotConnection.error) {
  say(`WARNING: ignoring the Hyperbot connection file: ${hyperbotConnection.error}`);
}

// The shell may tell us to use the read-only payload venvs directly
// instead of copying them into the data directory. The env var is an absolute
// path to the directory that contains the sidecar venvs.
const envsDir = process.env.SCIENCE_AGENT_ENVS_DIR
  ? resolve(process.env.SCIENCE_AGENT_ENVS_DIR)
  : join(dataDir, "envs");

// SIZEOPT W2 (2026-11-03): the five Python sidecars share ONE venv — a uv
// workspace at the repository root resolves their constraints together
// (highest compatible version wins; see sizeopt\agent-knowledge\design\D1).
// "sd-services" is that shared venv both in dev (.sciencediscovery-data\envs)
// and in the payload (envs-template\sd-services, staged by assemble-backend).
const SHARED_ENV = join(envsDir, "sd-services");

// [D3 P2-2] Frozen rail for the shared-venv sidecars: when a sd-services
// onedir exists (payload <dataDir>/frozen/sd-services layout from assemble
// stage 5.5b; explicit env override; dev sandbox .tmp-freeze-dist), the
// evolve/memory-graph sidecars spawn as `<exe> <entry>` / `<exe> -m <module>`
// (the dispatcher carries both channels) and the venv machinery below
// (uv sync, gateway venv probes) is bypassed. SD_SD_SERVICES_FREEZE=0
// forces the venv rail for the P4 verification window.
const FROZEN_SERVICES_EXE = (() => {
  // [D3 P3-4 early retirement] packaged mode REQUIRES the frozen rail: the
  // venv trees no longer ship, so a missing onedir is a broken install, not
  // a rail choice. Dev mode keeps SD_SD_SERVICES_FREEZE=0 as an escape hatch
  // for probing the old rail against a locally provisioned venv.
  if (packaged) {
    // The shell injects SCIENCE_AGENT_SD_SERVICES_EXE (packagedEnv, pointing
    // into the payload's resources tree) — trust it first. The fallbacks
    // cover a shell version predating that injection: the payload layout
    // (resources\envs-template\frozen\...) resolved off the repository root
    // this script runs from, then the historical dataDir copy.
    const explicit = process.env.SCIENCE_AGENT_SD_SERVICES_EXE?.trim();
    // [PR #1806 review] the onedir launcher is platform-spelled (win32
    // `<name>.exe`, darwin bare Mach-O name — build-mac.sh's 3d gate
    // asserts that shape), so probe both spellings per root. A host of
    // one family can stage a payload of the other (cross-build trees).
    const launcherSpellings = ["sd-services.exe", "sd-services"];
    const candidates = [
      ...(explicit ? [resolve(explicit)] : []),
    ];
    for (const root of [join(repositoryRoot, "resources", "envs-template"), dataDir]) {
      for (const spelling of launcherSpellings) {
        candidates.push(join(root, "frozen", "sd-services", "sd-services", spelling));
      }
    }
    const found = candidates.find((cand) => existsSync(cand));
    if (!found) {
      fail("packaged mode requires the frozen sd-services onedir — the venv rail no longer ships; reinstall ScienceDiscovery. (looked in: " + candidates.join("; ") + ")");
    }
    return found;
  }
  if (process.env.SD_SD_SERVICES_FREEZE === "0") return "";
  const explicit = process.env.SCIENCE_AGENT_SD_SERVICES_EXE?.trim();
  if (explicit && existsSync(resolve(explicit))) return resolve(explicit);
  // Same dual-spelling probe on the dev rail. (The first cut of this change
  // declared launcherSpellings inside the packaged branch above and
  // referenced it here — a block-scoped ReferenceError that killed the
  // dev launcher at module load on non-packaged hosts; CI caught it as a
  // 60s double-timeout on the start-stack fixture tests, local os:linux
  // skips hid it. Declared at the IIFE's top scope now.)
  const devSpellings = [
    ...["sd-services.exe", "sd-services"].map((s) => join(dataDir, "frozen", "sd-services", "sd-services", s)),
    resolve(repositoryRoot, ".tmp-freeze-dist", "sd-services", "sd-services.exe"),
  ];
  for (const cand of devSpellings) {
    if (existsSync(cand)) return cand;
  }
  return "";
})();
if (FROZEN_SERVICES_EXE) {
  say(`frozen sd-services exe: ${FROZEN_SERVICES_EXE} (spawn rail ${packaged ? "REQUIRED" : "ON"})`);
}

// Build (--no-build skips it). Registry overrides apply to this process only
// and never touch user/global configuration.
const runOpts = { cwd: repositoryRoot };
async function runStep(label, command, args, extraEnv = {}, cwd) {
  say(`==> ${label}`);
  const child = spawnService(command, args, { ...runOpts, ...(cwd ? { cwd } : {}), env: extraEnv });
  // A build step is a child like any service: an interrupt that lands mid-sync
  // has to be able to stop `uv` before the lockfile is restored, and only a
  // registered child can be stopped by shutdown(). The step is dropped again as
  // soon as it exits, so a later signal cannot kill a finished step.
  children.push(child);
  const forget = () => {
    const at = children.indexOf(child);
    if (at >= 0) children.splice(at, 1);
  };
  const code = await new Promise(resolveExit => child.once("exit", resolveExit));
  forget();
  // A child stopped by a shutdown exits on a signal, not with a status, and the
  // startup sequence must stop here: the rest of it would run against a
  // half-torn-down tree and race shutdown()'s own exit code (the missing-env
  // checks below would answer 1 before the interrupt answers 143). Never
  // settling parks the caller until shutdown() exits the process.
  if (shuttingDown) return new Promise(() => {});
  if (code !== 0) fail(`${label} failed with exit code ${code}.`);
}

// Active mirror-sync lockfile/backup pair, set only for the window a `uv sync`
// is running against a custom index. shutdown() restores it: the async finally
// in uvSyncProject cannot run under a SIGINT/SIGTERM handler, and an interrupt
// mid-sync would otherwise leave uv.lock holding mirror-resolved versions plus a
// stray uv.lock.stack-backup — exactly the failure the bash twin's trap closes.
let activeLockRestore = null;

// Cross-process mutex over the backup/restore window. Every launcher in one
// checkout shares the single workspace-root uv.lock and its one fixed backup
// path, so two stacks syncing against a mirror at once either collide on the
// backup (cp: File exists) or snapshot a lockfile the other has already
// dirtied. A mkdir lock is portable (no flock on macOS/Windows) and its pid
// file lets a waiter break the lock of a process that was killed outright. The
// bash twin (scripts/start-stack.sh) uses the same directory and pid file, so
// the two launchers exclude each other too.
const LOCKFILE_MUTEX_TIMEOUT_MS = Number(process.env.SCIENCE_STACK_LOCK_TIMEOUT_SECONDS || 900) * 1000;

function restoreActiveLockfile() {
  const pending = activeLockRestore;
  if (!pending) return;
  activeLockRestore = null;
  try {
    if (existsSync(pending.backup)) {
      copyFileSync(pending.backup, pending.lockfile);
      rmSync(pending.backup, { force: true });
    }
  } catch {
    // Best effort: an unreadable backup must not mask the real shutdown. The
    // working tree keeps whatever uv wrote; that is recoverable with a checkout.
  } finally {
    // Released only after the restore, so a waiter never snapshots a dirty lock.
    releaseLockfileMutex(pending.mutex);
  }
}

// No handler runs when the process is killed outright — the desktop shell stops
// the stack with `taskkill /T /F`, and power loss or the OOM killer behave the
// same. Entry is then the only place that can undo the interrupted sync: the
// backup is pristine by construction (uvSyncProject copies the committed
// lockfile into it before uv starts), so restoring it is always the right move.
function recoverLeftoverLockfile(root) {
  const lockfile = join(root, "uv.lock");
  const backup = join(root, "uv.lock.stack-backup");
  if (!existsSync(backup)) return false;
  // A live stack in this checkout owns the backup right now; only a backup whose
  // owner is gone is a leftover.
  const mutex = join(root, "uv.lock.stack-lock");
  if (existsSync(mutex) && !lockfileMutexIsStale(mutex)) return false;
  try {
    copyFileSync(backup, lockfile);
    rmSync(backup, { force: true });
    return true;
  } catch {
    return false;
  }
}

if (recoverLeftoverLockfile(repositoryRoot)) {
  say("[lockfile] restored uv.lock from a sync that a previous run did not finish");
}

// True only for a mirror: the official index is what uv.lock already records, so
// `--locked` holds and no backup is needed (mirrors the bash twin's
// stack_pypi_index_is_mirror). Keep the literal in step with
// package_indexes.pypi_simple in config/external-urls.json.
function pypiIndexIsMirror() {
  const index = (process.env.SCIENCE_AGENT_PYPI_INDEX ?? "").trim().replace(/\/+$/, "").toLowerCase();
  return index !== "" && index !== "https://pypi.org/simple";
}

async function uvSyncProject(projectDir, envDir, { locked, extraArgs = [] }) {
  const env = { UV_PROJECT_ENVIRONMENT: envDir };
  if (process.env.SCIENCE_AGENT_PYPI_INDEX) env.UV_DEFAULT_INDEX = process.env.SCIENCE_AGENT_PYPI_INDEX;
  // With a custom PyPI index, --locked always fails (uv.lock records the
  // index URL); back up and restore the lockfile so the mirror never dirties
  // the working tree (same semantics as the bash uv_sync_project). The bash
  // version cds into the project directory in a subshell before syncing
  // (`uv sync` resolves by cwd).
  if (pypiIndexIsMirror() && locked) {
    // The workspace root's lock, not one under projectDir: one root uv.lock
    // resolves every member and `uv sync` run inside a member rewrites THAT
    // lock. Naming projectDir/uv.lock pointed at a file this repository no
    // longer has, so a locked mirror sync died in copyFile before reaching uv.
    const lockfile = join(repositoryRoot, "uv.lock");
    const backup = join(repositoryRoot, "uv.lock.stack-backup");
    const mutex = join(repositoryRoot, "uv.lock.stack-lock");
    await acquireLockfileMutex(mutex, { timeoutMs: LOCKFILE_MUTEX_TIMEOUT_MS, onTimeout: fail });
    // Holding the mutex, any backup still on disk belongs to a dead run: put the
    // pristine lock back before snapshotting, or its dirt becomes the baseline.
    if (existsSync(backup)) {
      copyFileSync(backup, lockfile);
      rmSync(backup, { force: true });
    }
    // Copy, not rename: a rename parks the lockfile away, so a hard kill
    // outside the finally (power loss, taskkill) would leave the tree without
    // a lockfile at all. With a copy the original stays in place and the
    // backup only ever adds a file. Restoring also copies and unlinks — on
    // Windows a rename onto an existing target fails if uv still holds a
    // handle to the rewritten lockfile, while an overwrite copy degrades
    // gracefully.
    // Publish the triple BEFORE the copy so a teardown at any later point
    // releases the mutex; cleanup() restores it if the process is torn down
    // before the finally below runs.
    activeLockRestore = { lockfile, backup, mutex };
    try {
      await copyFile(lockfile, backup);
      await runStep(`uv sync ${projectDir}`, "uv", ["sync", ...extraArgs], env, projectDir);
    } finally {
      // Synchronous and idempotent, and it clears the global as its first step:
      // there is no window in which the pair is forgotten but not yet restored,
      // and nothing here can be abandoned by process.exit the way an awaited
      // copyFile could be.
      restoreActiveLockfile();
    }
    return;
  }
  await runStep(`uv sync ${projectDir}`, "uv", ["sync", ...(locked ? ["--locked"] : []), ...extraArgs], env, projectDir);
}

// Registered BEFORE the build block below, not after it. The mirror syncs run
// at top level inside that block, and a handler installed afterwards cannot
// catch an interrupt that lands while uv is resolving: Node's default SIGINT
// behaviour terminates the process, and the sync's async finally never runs.
const children = [];
let shuttingDown = false;
// [mac-desktop] W20 —— jw 由 cmdStart 内 spawnDetached 起独立进程组，
// 不在上面的 children[] 册上；teardown 时若不走 jw 官方 --stop，darwin 上
// 整组 4 进程（python -c 直调 + app + agentserver + gateway）成孤儿泄漏
// （实测：AppleEvent quit 后 start-stack 组全清、jw 组全存活）。双平台
// 同漏——win32 detached:false 但 unref 后同样脱离名册。
let jwRunning = false;

/** Start the detached jw group, arming its teardown BEFORE the await.
 *
 * cmdStart spawns the group detached (setsid + unref — off the children[]
 * roster) and only then waits out its own probe deadline; a deadline timeout
 * rejects WITHOUT stopping what it already spawned. cleanupSync()/shutdown()
 * stop that group only while jwRunning is set, so setting the flag after the
 * await leaves a failed first launch's group alive holding 20000/20001 — and
 * the shell's one-shot auto-restart then spawns a second supervisor over the
 * same instance/data dir (#1673). Arm the flag first, and on rejection stop the
 * group synchronously before rethrowing, so a failed start is torn down before
 * fail()/process.exit(1) in the sidecar path and before the lazy path carries
 * on with its warning.
 */
async function startJwGroup(cfg, options) {
  jwRunning = true;
  try {
    await swarm.cmdStart(cfg, options);
  } catch (error) {
    // Stop before clearing the flag: the stop is synchronous and idempotent, so
    // an exit that lands mid-stop cannot run it twice or leave it unrun.
    try {
      swarm.stopDetachedSync(cfg);
    } finally {
      jwRunning = false;
    }
    throw error;
  }
}

/** Kill every registered child and resolve once each one has exited.
 *
 * `killTree` only asks: on POSIX it sends SIGTERM, and `uv` keeps writing the
 * lockfile until it is actually gone. Restoring the lockfile before that is the
 * defect this waits out, so the wait is bounded and escalates to SIGKILL rather
 * than hanging shutdown on a wedged child.
 */
async function stopChildren() {
  const pending = children.splice(0);
  await Promise.all(pending.map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(done => child.once("exit", done));
    killTree(child);
    await Promise.race([exited, delay(5_000)]);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }));
}

// Synchronous fallback for `process.on("exit")`, where nothing can be awaited.
// Order still matters: kill first, restore after, so a child that dies during
// this turn cannot rewrite the lockfile behind the restore. jw's stop is LAST
// of all (it spawns a python; children[] die first so a wedged service cannot
// delay jw's own stop).
function cleanupSync() {
  for (const child of children.splice(0)) killTree(child);
  restoreActiveLockfile();
  if (jwRunning) swarm.stopDetachedSync(swarm.jwConfig());
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopChildren();
  restoreActiveLockfile();
  // W20: the detached jw group is off the children[] roster — stop it via
  // jw's official --stop path after the registered children have settled.
  if (jwRunning) swarm.stopDetachedSync(swarm.jwConfig());
  process.exit(code);
}

process.on("SIGINT", () => { void shutdown(130); });
process.on("SIGTERM", () => { void shutdown(143); });
process.on("exit", cleanupSync);

if (!options.noBuild) {
  if (!options.noNodeBuild) {
    const registryArgs = process.env.SCIENCE_AGENT_NPM_REGISTRY ? ["--registry", process.env.SCIENCE_AGENT_NPM_REGISTRY] : [];
    await runStep("pnpm install", "pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", ...registryArgs]);
  }
  // One workspace sync provisions all five sidecar services into the shared
  // venv (paper is a non-package member; its deps ride along). --extra
  // candidates carries the evolve candidate runtime (the AST gate admits
  // pandas/numpy/scipy/sklearn) unless stub-only was requested.
  const workspaceExtraArgs = process.env.SCIENCE_AGENT_EVOLVE_STUB_ONLY === "1" ? [] : ["--extra", "candidates"];
  await uvSyncProject(repositoryRoot, SHARED_ENV, { locked: true, extraArgs: workspaceExtraArgs });
  if (!options.noNodeBuild) {
    await runStep("pnpm build", "pnpm", ["build"]);
    if (!isWindows && !isMac) await runStep("pnpm runner:binary", "pnpm", ["runner:binary"]);
  }
}

// Gateway interpreter discovery: two known locations, in the same order as
// resolveMcpPython; venvPython() handles bin/python vs Scripts/python.exe
// internally. [D3 P2-2] frozen rail: the exe IS the interpreter for every
// bundled MCP server; resolveMcpPython in the API resolves the same file
// (node-client.ts), so the env passthrough below just points there.
let gatewayPython = process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH;
if (!gatewayPython || !existsSync(gatewayPython)) {
  // [D3 P3-4 early retirement] packaged: the frozen exe is the only bundled
  // interpreter (FROZEN_SERVICES_EXE resolution above already failed hard
  // when it is missing, so this list cannot be empty in packaged mode).
  const candidates = packaged
    ? [FROZEN_SERVICES_EXE]
    : [
      ...(FROZEN_SERVICES_EXE ? [FROZEN_SERVICES_EXE] : []),
      venvPython(SHARED_ENV),
      venvPython(join(repositoryRoot, "services", "gateway", ".venv")),
    ];
  gatewayPython = candidates.find(existsSync);
}
if (!gatewayPython) {
  fail(packaged
    ? `the frozen sd-services exe is missing; the packaged installation is incomplete — reinstall ScienceDiscovery.`
    : `${SHARED_ENV} is missing (needed for the bundled Python MCP servers). Run without --no-build once to provision it.`);
}

// memory-graph: provision unconditionally (the feature toggle lives in
// System Settings; the environment must be ready)
// [D3 P2-2] frozen rail: the exe spawns it via the -m channel.
let memoryGraphPython = packaged
  ? FROZEN_SERVICES_EXE  // [P3-4] packaged: frozen exe only, resolver failed hard otherwise
  : (FROZEN_SERVICES_EXE || venvPython(SHARED_ENV));
if (!packaged && !FROZEN_SERVICES_EXE && !existsSync(memoryGraphPython)) {
  say("Provisioning the shared Python environment (workspace)...");
  await uvSyncProject(repositoryRoot, SHARED_ENV, { locked: true, extraArgs: ["--extra", "candidates"] });
}
if (!existsSync(memoryGraphPython)) memoryGraphPython = "";

// evolve: the candidate runtime lives in the shared venv via the workspace's
// candidates extra (synced above). [D3 P2-2] frozen rail: the exe carries
// the candidates four (collect_all in the P2-1 spec).
let evolvePython = packaged
  ? FROZEN_SERVICES_EXE  // [P3-4] packaged: frozen exe only
  : (FROZEN_SERVICES_EXE || venvPython(SHARED_ENV));
if (!existsSync(evolvePython)) evolvePython = "";

// adapter: the JiuwenSwarm front door (on by default)
let adapterPython = "";
if (process.env.SCIENCE_AGENT_ADAPTER === "1") {
  adapterPython = packaged
    ? FROZEN_SERVICES_EXE  // [P3-4] packaged: frozen exe only
    : (FROZEN_SERVICES_EXE || venvPython(SHARED_ENV));
  if (!packaged && !FROZEN_SERVICES_EXE && !existsSync(adapterPython)) {
    say("Provisioning the shared Python environment (workspace)...");
    await uvSyncProject(repositoryRoot, SHARED_ENV, { locked: true });
  }
  if (!existsSync(adapterPython)) adapterPython = "";
}

// Runner environment assembly: every *_PATH/*_DIR passthrough is rewritten to
// a repository-absolute path (absoluteFromRepository recognises C:\ and UNC).
const runnerEnv = {
  SCIENCE_AGENT_BWRAP_PATH: process.env.SCIENCE_AGENT_BWRAP_PATH ?? "bwrap",
  ...(sandboxProvider ? { SCIENCE_AGENT_SANDBOX_PROVIDER: sandboxProvider } : {}),
  SCIENCE_AGENT_SEATBELT_PATH: process.env.SCIENCE_AGENT_SEATBELT_PATH ?? "/usr/bin/sandbox-exec",
  SCIENCE_AGENT_PYTHON_PATH: process.env.SCIENCE_AGENT_PYTHON_PATH,
  SCIENCE_AGENT_DATA_DIR: dataDir,
  SCIENCE_AGENT_RUNNER_HOST: process.env.SCIENCE_AGENT_RUNNER_HOST ?? "127.0.0.1",
  SCIENCE_AGENT_RUNNER_PORT: process.env.SCIENCE_AGENT_RUNNER_PORT ?? "4311",
  SCIENCE_AGENT_RUNNER_TOKEN: process.env.SCIENCE_AGENT_RUNNER_TOKEN ?? "sciencediscovery-runner-local",
  SCIENTIFIC_ENVS: "1",
};
for (const name of [
  "SCIENCE_AGENT_PROVISIONER_PATH", "SCIENCE_AGENT_PACKAGE_CACHE_DIR", "SCIENCE_AGENT_PYPI_INDEX",
  "SCIENCE_AGENT_SCIENTIFIC_CHANNELS", "SCIENCE_AGENT_KERNEL_IDLE_MS",
  "SCIENCE_AGENT_EXEC_TIMEOUT_MS", "SCIENCE_AGENT_NPU_BROKER",
  "SCIENCE_AGENT_NPU_WORKLOAD_CONFIG", "SCIENCE_AGENT_NPU_PYTHON",
  "SCIENCE_AGENT_NPU_SMOKE_SCRIPT", "SCIENCE_AGENT_NPU_PROTENIX_SCRIPT",
]) {
  if (process.env[name]) {
    runnerEnv[name] = name.endsWith("_PATH") || name.endsWith("_DIR")
      ? absoluteFromRepository(repositoryRoot, process.env[name])
      : process.env[name];
  }
}

// pnpm api runs with the service directory as cwd, so these three resolutions
// must be given explicitly
process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH =
  absoluteFromRepository(repositoryRoot, process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH ?? "extensions_config.json");
process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH ??= gatewayPython;
// SIZEOPT W2: the paper sidecar shares the one sd-services workspace venv
// with the gateway, so export its interpreter too. Without this the api falls
// through to its <data-dir>/envs/paper default
// (services/api/src/bootstrap/config.ts:225) — a per-member layout W2 no
// longer provisions on the dev path. The packaged and image layouts set the
// variable themselves (bootstrap.ts / Dockerfile) and are unaffected.
// gatewayPython is the already-existence-checked interpreter for that shared
// venv (resolved and gated above at the gateway step), so paper reuses it.
process.env.SCIENCE_AGENT_PAPER_PYTHON_PATH ??= gatewayPython;

// ---------------------------------------------------------------------------
// Port pre-flight: the Windows reserved ranges' EACCES must surface before
// anything is spawned, with the remedy attached

const runnerHost = runnerEnv.SCIENCE_AGENT_RUNNER_HOST;
const runnerPort = Number(runnerEnv.SCIENCE_AGENT_RUNNER_PORT);
const publicPort = Number(process.env.SCIENCE_AGENT_PORT ?? 4310);
const legacyPort = Number(process.env.SCIENCE_AGENT_LEGACY_PORT ?? publicPort + 100);
const memoryGraphPort = Number(process.env.SCIENCE_AGENT_MEMORY_GRAPH_PORT ?? 17674);
const evolvePort = Number(process.env.SCIENCE_AGENT_EVOLVE_PORT ?? 4313);

// The shell's port-epoch system may shift the memory-graph port, and the
// API's client is URL-driven — so URL and port must come from one source.
// When this stack supervises its own sidecar on `memoryGraphPort`, the URL is
// derived from the port rather than inherited. A stale
// SCIENCE_AGENT_MEMORY_GRAPH_URL would otherwise leave the API talking to a
// different instance (or to nothing) while the sidecar started here answers
// its own /health; that route is unauthenticated, so the UI would read
// "healthy" while every write 401s or lands in another process's graph.
//
// When it starts no sidecar — SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE=0, or no
// bundled python for the graph — the explicit URL is the only one there is,
// and repointing the API at a loopback port this stack never bound would leave
// scientific memory permanently "degraded" with nothing but a warning to
// explain it. Keep what the operator set.
const startsMemoryGraph = process.env.SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE !== "0" && memoryGraphPython !== "";
const memoryGraphUrl = `http://127.0.0.1:${memoryGraphPort}`;
const inheritedMemoryGraphUrl = process.env.SCIENCE_AGENT_MEMORY_GRAPH_URL?.trim();
if (startsMemoryGraph) {
  if (inheritedMemoryGraphUrl && inheritedMemoryGraphUrl !== memoryGraphUrl) {
    say(`WARNING: ignoring SCIENCE_AGENT_MEMORY_GRAPH_URL=${inheritedMemoryGraphUrl}; `
      + `this stack points the API at the sidecar it starts (${memoryGraphUrl}).`);
  }
  process.env.SCIENCE_AGENT_MEMORY_GRAPH_URL = memoryGraphUrl;
} else if (inheritedMemoryGraphUrl) {
  process.env.SCIENCE_AGENT_MEMORY_GRAPH_URL = inheritedMemoryGraphUrl;
}

// Same contract for evolve, which has no launcher control plane in this
// script: the API reaches the sidecar only through these two variables, and
// `spawnService` hands its own process.env to both sides. Without them the
// sidecar started and stayed healthy while the API reported it uninitialized —
// the desktop then offered an install that could not change anything.
if (evolvePython) {
  process.env.SCIENCE_AGENT_EVOLVE_URL ??= `http://127.0.0.1:${evolvePort}`;
  process.env.SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN ??= "sciencediscovery-evolve-local";
}

// [D3 P3-4, W12 fourth strike] The frozen sd-services exe's -m spawn inherits
// this stack's cwd, not the repository root: the gateway sources it imports
// (uniprot_mcp et al.) read external URLs at IMPORT time from
// config/external-urls.json via the parent-walk, which no longer reaches the
// backend payload (the venv rail's editable link used to provide that hop).
// The assemble step ships the file at backend/config/external-urls.json and
// node-client.ts hands the absolute path to bundled MCP servers (W12); the
// stack-spawned services deserve the same contract. Without this every
// frozen-rail adapter/evolve/memory-graph boot dies at import with
// "External URL configuration not found".
if (!process.env.SCIENCE_AGENT_EXTERNAL_URLS_PATH) {
  const externalUrls = resolve(repositoryRoot, "config", "external-urls.json");
  if (existsSync(externalUrls)) process.env.SCIENCE_AGENT_EXTERNAL_URLS_PATH = externalUrls;
}

// Allow JiuwenSwarm to start in the background so the control API can be
// ready earlier. The adapter still needs JiuwenSwarm, so it starts
// after JiuwenSwarm is up.
const lazyJiuwen = process.env.SCIENCE_AGENT_LAZY_JIUWEN === "1";

const portsToCheck = [
  { name: "runner", host: runnerHost, port: runnerPort },
  { name: "api", host: "127.0.0.1", port: useJiuwenswarm ? legacyPort : publicPort },
  ...(useJiuwenswarm ? [{ name: "adapter", host: "127.0.0.1", port: publicPort }] : []),
  ...(startsMemoryGraph ? [{ name: "memory-graph", host: "127.0.0.1", port: memoryGraphPort }] : []),
  ...(evolvePython ? [{ name: "evolve", host: "127.0.0.1", port: evolvePort }] : []),
];
const portFailures = [];
for (const { name, host, port } of portsToCheck) {
  const result = await portAvailability(host, port);
  if (!result.ok) portFailures.push({ name, host, port, code: result.code });
}
perf("port-preflight-done", `checked=${portsToCheck.length} failures=${portFailures.length}`);
if (portFailures.length) {
  say("Cannot bind the ports this stack needs:");
  for (const { name, host, port, code } of portFailures) {
    if (code === "EADDRINUSE") {
      // Name the occupant so a tester can act on the spot instead of
      // running netstat by hand (dead end from a console-less install).
      const who = portOccupant(port);
      say(`  - ${name} ${host}:${port} — occupied by ${who ?? "another process"}.`);
    } else if (code === "EACCES") {
      say(`  - ${name} ${host}:${port} — reserved by Windows (Hyper-V/WSL dynamic exclusion range): netsh interface ipv4 show excludedportrange protocol=tcp; pick a port outside them via the matching SCIENCE_AGENT_*_PORT.`);
    } else {
      say(`  - ${name} ${host}:${port} — unavailable (${code}).`);
    }
  }
  say("Close the occupying program(s) (or exit the other ScienceDiscovery from its tray icon), then retry / 请关闭占用端口的程序（或退出托盘里已有的 ScienceDiscovery）后重试。");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Spawn phase (the start_stack equivalent: order and supervision semantics
// are the product contract)


const healthTimeoutSeconds = Number(process.env.SCIENCE_DISCOVERY_HEALTH_TIMEOUT_SECONDS ?? 20);
// A cold Windows start pays first-touch import cost for fastapi/uvicorn under
// Defender's initial scan; the optional memory graph gets a floor so it is not
// declared dead while it is still loading.
const memoryGraphTimeoutSeconds = Math.max(healthTimeoutSeconds, 60);
const runnerUrl = process.env.SCIENCE_AGENT_RUNNER_URL ?? `http://${runnerHost}:${runnerPort}`;

try {
  let hyperbot;
  if (packaged && backend === "hyperbot" && !process.env.SCIENCE_AGENT_HYPERBOT_URL
    && (isMac || isWindows || process.platform === "linux")) {
    say("Starting the bundled Hyperbot service...");
    perf("hyperbot-start");
    try {
      const { startBundledHyperbot } = await import("./lib/hyperbot-desktop.mjs");
      hyperbot = await startBundledHyperbot({
        home: join(repositoryRoot, "hyperbot"),
        directory: join(dataDir, "hyperbot"),
        repositoryRoot,
        python: process.env.SCIENCE_AGENT_PYTHON_PATH,
        publicPort,
      });
      children.push(hyperbot.child);
      perf("hyperbot-spawn");
      Object.assign(process.env, await hyperbot.ready);
      perf("hyperbot-ready");
    } catch (error) {
      // macOS keeps the old contract: a bundled runtime that cannot start is a
      // fatal installation fault. Windows and Linux continue without it so the
      // control API comes up and the shell can show the Hyperbot connection
      // guide instead of a dead "retry" page (#2173).
      if (isMac) throw error;
      say(`WARNING: the bundled Hyperbot service could not start (${error instanceof Error ? error.message : String(error)}); `
        + "continuing so the Hyperbot connection guide can open.");
      hyperbot = undefined;
    }
  } else {
    // [SD-PERF] G1：非打包 Hyperbot 会话（JiuwenSwarm / 源码模式 / 外部 URL）
    // 不启动内嵌 runtime，发 skipped 标记让 hyperbot-ready 判 skipped 而非 hang。
    perf("hyperbot-skipped", "feature-off");
  }

  say("Starting the sandbox runner daemon...");
  perf("runner-spawn");
  children.push(spawnService(process.execPath, [join("services", "runner", "dist", "server.js")], { env: runnerEnv }));
  if (!await waitHealthy("runner", `${runnerUrl}/health`, { timeoutSeconds: healthTimeoutSeconds })) {
    say("WARNING: local compute is unavailable; the workbench will remain accessible. Configure a remote Runner or repair local execution.");
  }
  perf("runner-healthy");

  // [windows-desktop] Service start-order optimization: sidecars/JiuwenSwarm
  // and the control API start in parallel instead of the API waiting for
  // every sidecar to become healthy, which compresses the wizard's "local
  // API service" self-check from minutes to seconds.
  if (useJiuwenswarm && !adapterPython) {
    fail("SCIENCE_AGENT_EXECUTOR=jiuwenswarm needs the adapter: also set SCIENCE_AGENT_ADAPTER=1.");
  }

  // The adapter's Settings.from_env refuses SCIENCE_AGENT_EXECUTOR=jiuwenswarm
  // unless the override opt-in is present: this launcher owns the JiuwenSwarm
  // endpoints it passes (instance .env ports → JIUWENSWARM_GATEWAY_URL /
  // JIUWENSWARM_MGMT_URL), mirroring services/launcher/src/jiuwenswarm.ts and
  // scripts/start-stack.sh. Without this the adapter dies at boot with
  // "JiuwenSwarm requires explicit SD-owned endpoints" and the UI front door
  // (public port) never comes up. spawnService inherits process.env, so the
  // assignment covers both the lazy (bootAdapter) and non-lazy startAdapter()
  // paths below.
  if (useJiuwenswarm) process.env.SCIENCE_AGENT_JIUWENSWARM_OVERRIDES = "1";

  // Helper: start the adapter on the public port, proxying to the legacy API.
  // The extra env can be used to inject the dynamic JiuwenSwarm URLs once they
  // are known (lazy start), so the adapter talks to the correct ports.
  let adapterChild = null;
  function startAdapter(extraEnv = {}) {
    say(`Starting the adapter on port ${publicPort} (legacy API on ${legacyPort})...`);
    perf("adapter-spawn");
    adapterChild = spawnService(adapterPython, ["-m", "sciencediscovery_adapter.server"], {
      env: { SCIENCE_AGENT_LEGACY_PORT: String(legacyPort), ...extraEnv },
    });
    children.push(adapterChild);
    process.env.SCIENCE_AGENT_ADAPTER_URL ??= `http://127.0.0.1:${publicPort}`;
  }

  // [W39-L2] Peer-stagger gate: on a fresh first launch the jw app cold-start
  // (frozen Python + Defender first-scan) and the memory-graph/evolve
  // cold-starts all compete with the control API's own boot for CPU/IO —
  // the r21 field account had the api's entry0→listen stretch to 5.6s where
  // an idle machine does it in 0.26s (W36: pure sibling competition; the api's
  // own code is sub-second). The gate defers those spawns until the API has
  // actually bound its port, keeping the boot window exclusive to the api.
  // The port is the api's bind surface (probeTcp, not an HTTP health gate):
  // the point is "the api's own boot is done", not "everything is healthy".
  // Bounded at 60s and fail-open: a gate that never passes must not cost
  // functionality, only the stagger (the pre-W39 behavior is what we return
  // to). Uses legacyPort (the port the api child binds — 4410 with jw,
  // publicPort without).
  const apiBindPort = useJiuwenswarm ? legacyPort : publicPort;
  let apiBindGatePromise = null;
  function waitApiBoundGate() {
    apiBindGatePromise ??= (async () => {
      const gateStart = Date.now();
      const deadline = gateStart + 60_000;
      for (;;) {
        if (await probeTcp("127.0.0.1", apiBindPort, 1000)) {
          perf("peer-stagger-gate-pass", `wait=${Date.now() - gateStart}ms`);
          return;
        }
        if (Date.now() >= deadline) {
          say("WARNING: [W39-L2] the api port did not answer within 60s; starting the deferred peers anyway (fail-open).");
          perf("peer-stagger-gate-failopen", `wait=${Date.now() - gateStart}ms`);
          return;
        }
        await delay(500);
      }
    })();
    return apiBindGatePromise;
  }

  // Sidecars: memory-graph and evolve run in the background. The control API
  // does not need them to answer /api/health, so don't block the API on them.
  // A sidecar this stack is NOT starting emits an explicit *-skipped perf
  // marker instead of nothing: the timing gate judges an absent pair as a
  // hang, so a legitimately-disabled component must say so (F7 — the
  // evidence-based exemption the gate reads, same shape as unpack's).
  const sidecarPromises = [];
  if (startsMemoryGraph) {
    sidecarPromises.push((async () => {
      // [W39-L2] Defer the spawn until the api has bound its port: the
      // memory-graph cold-start (frozen exe + Defender) is exactly one of
      // the r21 fresh-boot competitors of the api's own boot window.
      say("Starting the memory-graph service...");
      await waitApiBoundGate();
      perf("memory-graph-spawn");
      const memoryGraphChild = spawnService(memoryGraphPython, ["-m", "sciencediscovery_memory_graph.server"], {
        env: {
          SCIENCE_AGENT_DATA_DIR: dataDir,
          // The default for the local store. Without it the graph lands in
          // ~/.science-agent/memory-graph, outside the app's data lifecycle
          // (uninstall, backup and migration would miss it), and two sidecars
          // on different ports would append to the same JSONL files with
          // per-process node ids. An explicit value still wins: it is the
          // documented way to point this stack at a store an earlier install
          // wrote, and services/launcher resolves it the same way.
          SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR: process.env.SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR?.trim()
            || join(dataDir, "memory-graph"),
          SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_HTTP: process.env.SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_HTTP ?? "http://127.0.0.1:7474",
          SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: process.env.SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN ?? "sciencediscovery-memory-graph-local",
        },
      });
      children.push(memoryGraphChild);
      if (await waitHealthy("memory-graph", `${memoryGraphUrl}/health`, { timeoutSeconds: memoryGraphTimeoutSeconds })) {
        perf("memory-graph-healthy");
      } else {
        // Scientific memory is optional and user-toggled: a sidecar that will
        // not come up must not take the whole app down. The API process was
        // already spawned above with its own env snapshot, so there is nothing
        // to hand off — it simply finds the sidecar unreachable and reports
        // memoryGraph="degraded" on /api/health, which the UI shows.
        // The healthy marker is NOT emitted here (F7 review): the gate must
        // see the pair as missing and flag it, not read a lie.
        const childIndex = children.indexOf(memoryGraphChild);
        if (childIndex >= 0) children.splice(childIndex, 1);
        killTree(memoryGraphChild);
        say("WARNING: the memory-graph service is unavailable; continuing without scientific memory.");
      }
    })());
  } else {
    perf("memory-graph-skipped", "feature-off");
  }
  if (evolvePython) {
    sidecarPromises.push((async () => {
      // [W39-L2] Same peer-stagger gate as memory-graph above.
      say("Starting the evolve service...");
      await waitApiBoundGate();
      perf("evolve-spawn");
      children.push(spawnService(evolvePython, ["-m", "sciencediscovery_evolve.server"], {
        env: {
          SCIENCE_AGENT_DATA_DIR: dataDir,
          SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: process.env.SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN ?? "sciencediscovery-evolve-local",
        },
      }));
      // [D3 P3-4] the frozen dispatcher's first cold start pays a one-time
      // cost (AV scans the onedir's DLLs on first load — measured minutes on
      // locked-down machines), same class as memory-graph's 60s floor.
      const evolveTimeout = Math.max(healthTimeoutSeconds, 60);
      if (!await waitHealthy("evolve", `http://127.0.0.1:${evolvePort}/health`, { timeoutSeconds: evolveTimeout })) {
        throw new Error("evolve sidecar failed to start; stopping the stack.");
      }
      perf("evolve-healthy");
    })());
  } else {
    perf("evolve-skipped", "feature-off");
  }

  // JiuwenSwarm: lazy mode starts in the background and does not block the
  // adapter; the adapter can proxy /api/health while JiuwenSwarm is still
  // booting. Use the instance's existing .env ports (or defaults) so the adapter
  // starts immediately with the correct URLs.
  if (!useJiuwenswarm) {
    // Hyperbot/native stacks never spawn JiuwenSwarm. Emit the same evidence-
    // based skip marker the gate already understands for memory-graph/evolve
    // (F7), so jw-ready and the Jiuwen-only first-chat segments are skipped
    // instead of hanging a Hyperbot package smoke.
    perf("jw-skipped", "feature-off");
  } else {
    const cfg = swarm.jwConfig();
    if (lazyJiuwen) {
      const urlsFromPorts = p => ({
        JIUWENSWARM_GATEWAY_URL: `ws://127.0.0.1:${p.gateway}/tui`,
        JIUWENSWARM_MGMT_URL: `ws://127.0.0.1:${p.web}/ws`,
      });
      const DEFAULT_JW_URLS = urlsFromPorts({ gateway: 19001, web: 19000 });
      const bootAdapter = urls => {
        process.env.JIUWENSWARM_GATEWAY_URL = urls.JIUWENSWARM_GATEWAY_URL;
        process.env.JIUWENSWARM_MGMT_URL = urls.JIUWENSWARM_MGMT_URL;
        if (adapterPython) startAdapter({ ...urls });
      };
      const ports = await swarm.readInstancePorts(cfg);
      // A brand-new instance's port group is decided by the init conflict
      // scan (defaults 19000/19001 shift up when occupied, e.g. 20000/20001)
      // and is unknowable before init writes the bootstrap .env. Starting
      // the adapter before that would permanently mis-point it at the wrong
      // ports (first-run chats all hit gateway unreachable). Therefore:
      //   existing instance (.env present) → start immediately with the
      //     .env ports (fast path, behavior unchanged);
      //   brand-new instance → poll the .env in the background and start the
      //     adapter with the real ports as soon as init writes it.
      let jwSideSettled = false;
      (async () => {
        try {
          if (!await swarm.isUp(cfg)) {
            say("JiuwenSwarm is not running; starting it in the background (node scripts/jiuwenswarm.mjs start)...");
            perf("jw-bg-start-enter");
            // [W39-L2] waitBeforeAppSpawn: the jw pre-phase (init + ports +
            // verify) still runs immediately — the adapter deferred-start
            // poll below needs the .env ports it writes — but the app spawn
            // (frozen Python cold-start, the heaviest fresh-boot competitor)
            // parks behind the api-bind gate. The IS-UP probe loop resumes
            // after the gate exactly as before.
            await startJwGroup(cfg, { waitBeforeAppSpawn: waitApiBoundGate });
            perf("jw-bg-start-settled");
          }
          const env = await swarm.jwEnv(cfg).catch(() => null);
          if (env) Object.assign(process.env, env);
        } catch (error) {
          say(`JiuwenSwarm background start failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          jwSideSettled = true;
        }
      })();
      if (ports) {
        bootAdapter(urlsFromPorts(ports));
      } else {
        (async () => {
          const deadline = Date.now() + 300_000;
          for (;;) {
            const fresh = await swarm.readInstancePorts(cfg);
            if (fresh) { bootAdapter(urlsFromPorts(fresh)); break; }
            // JiuwenSwarm already settled (running / started / failed) but the
            // .env is still missing: stop waiting, use the ports from python
            // status, and finally fall back to the default group (no worse
            // than the old behavior).
            if (jwSideSettled || Date.now() >= deadline) {
              const env = await swarm.jwEnv(cfg).catch(() => null);
              bootAdapter(env ?? DEFAULT_JW_URLS);
              if (!env) say("WARNING: JiuwenSwarm instance .env not found; the adapter is starting on default ports (web 19000, gateway 19001).");
              break;
            }
            await delay(1000);
          }
        })().catch(error => {
          say(`Adapter deferred start failed: ${error instanceof Error ? error.message : String(error)}`);
          bootAdapter(DEFAULT_JW_URLS);
        });
      }
    } else {
      sidecarPromises.push((async () => {
        if (!process.env.JIUWENSWARM_GATEWAY_URL || !process.env.JIUWENSWARM_MGMT_URL) {
          const env = await swarm.jwEnv(cfg).catch(() => null);
          if (env) Object.assign(process.env, env);
        }
        const gatewayPort = Number(new URL(process.env.JIUWENSWARM_GATEWAY_URL ?? "ws://127.0.0.1:0/").port || 0);
        if (!gatewayPort || !await swarm.isUp(cfg)) {
          say("JiuwenSwarm is not running; starting it (node scripts/jiuwenswarm.mjs start)...");
          // [W39-L2] same api-bind gate as the lazy branch above.
          await startJwGroup(cfg, { waitBeforeAppSpawn: waitApiBoundGate });
          // PAB-6: a bare await here let one flaky jwEnv() read (half-written
          // instance file right after start, transient fs error) reject the
          // whole sidecar promise with no fallback — the process env would
          // miss the jw URLs and every later spawn derailed. Degrade to a
          // warning + keep whatever the pre-start probe above established.
          const startedEnv = await swarm.jwEnv(cfg).catch(error => {
            say(`WARNING: JiuwenSwarm env read-back failed after start (${error instanceof Error ? error.message : String(error)}); keeping previously detected URLs`);
            return null;
          });
          if (startedEnv) Object.assign(process.env, startedEnv);
        }
      })());
    }
  }

  // API: start as soon as the runner is healthy, before sidecars finish.
  process.env.SCIENCE_AGENT_ADAPTER_URL ??= `http://127.0.0.1:${publicPort}`;
  say(`[perf] start-stack pre-API elapsed=${Date.now() - stackStarted}ms`);
  perf("api-spawn");
  say("Starting the control API...");
  const apiEntry = process.env.SCIENCE_AGENT_API_ENTRYPOINT ?? join(repositoryRoot, "services", "api", "dist", "server.js");
  if (process.env.SCIENCE_AGENT_API_ENTRYPOINT && !existsSync(process.env.SCIENCE_AGENT_API_ENTRYPOINT)) {
    fail("SCIENCE_AGENT_API_ENTRYPOINT requires a local existing module");
  }
  // The API's old-space budget. Setting it here rather than relying on V8's
  // default is what makes the abort in #1011 a budget decision: the API logs the
  // flag it received and warns before it reaches the limit. One default, one
  // environment variable, the same pair as start-stack.sh and the launcher.
  const apiChild = spawnService(process.execPath, [`--max-old-space-size=${apiHeapBudgetMb()}`, apiEntry], {
    cwd: join(repositoryRoot, "services", "api"),
    env: useJiuwenswarm
      ? { SCIENCE_AGENT_PORT: String(legacyPort), SCIENCE_AGENT_PUBLIC_PORT: String(publicPort) }
      : { SCIENCE_AGENT_PORT: String(publicPort) },
  });
  children.push(apiChild);
  const apiExited = new Promise((resolveExit, rejectExit) => {
    apiChild.once("error", rejectExit);
    apiChild.once("exit", (code) => resolveExit(code ?? 1));
  });
  // [SD-PERF instrumentation] API 的 stdout("ScienceDiscovery listening on…")
  // 走 inherit 直通本进程 stderr 无法拦截，改用健康口首次 200 时刻代替
  // listen 时刻 —— 由 shell 侧的 health-200 打点承担（shell.log 可见）。

  // Adapter: in lazy mode it is started from the JiuwenSwarm background
  // promise once we know the real JiuwenSwarm ports. In non-lazy mode keep
  // the original contract: wait for JiuwenSwarm to be ready before starting
  // the adapter.
  if (useJiuwenswarm && adapterPython && !lazyJiuwen) {
    Promise.all(sidecarPromises).then(() => startAdapter()).catch(() => {});
  }

  // Observe an early control API exit while the sidecars are still becoming ready.
  const apiExitCode = await Promise.race([
    apiExited,
    Promise.all(sidecarPromises).then(() => apiExited),
    ...(hyperbot ? [hyperbot.exited.then((status) => {
      throw new Error(`Bundled Hyperbot exited (${status})`);
    })] : []),
  ]);
  await shutdown(apiExitCode);
} catch (error) {
  cleanupSync();
  fail(error instanceof Error ? error.message : String(error));
}
