// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// [windows-desktop] scripts/ 的 platform 适配层（0.B2《Windows 适配分层约定》§2 在
// 脚本层的落点）：所有 Windows/posix 分叉收敛到本文件，start-stack.mjs 与
// jiuwenswarm.mjs 只 import 这里的出口，不写内联 process.platform 分支。

import { spawn, spawnSync } from "node:child_process";
import { createServer, Socket } from "node:net";
import { closeSync, existsSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const isWindows = process.platform === "win32";
export const isMac = process.platform === "darwin";

/** Resolve a value that may be relative to the repository root. Absolute forms:
 *  posix `/x`, Windows `C:\x` / `C:/x`, UNC `\\host\share`. */
export function absoluteFromRepository(repositoryRoot, value) {
  if (/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(value)) return value;
  return join(repositoryRoot, value);
}

/** Relative location of the Windows AppContainer launcher inside a packaged
 *  backend tree. assemble-backend.mjs stages sdbox.exe at exactly this path
 *  (it is the build-side twin of this constant) and start-stack.mjs resolves
 *  it for the packaged Runner, so an install carries the launcher without the
 *  operator having to configure a path. */
export const BUNDLED_SDBOX_PATH = join("native", "sdbox", "sdbox.exe");

/** Which sdbox.exe the packaged Runner should use.
 *
 *  An explicit SCIENCE_AGENT_SDBOX_PATH always wins (operators point it at a
 *  differently built launcher). Otherwise a packaged Windows install uses the
 *  bundled launcher when assemble staged one; a source checkout, another
 *  platform, or an install built without the launcher returns undefined, and
 *  the Runner then asks for `sdbox.exe` on PATH and reports honestly when it
 *  is missing. The path is resolved and delivered even though layer 1 keeps
 *  the launch chain inert (design decision D6: `auto` stays on direct
 *  execution and the `appcontainer` provider value itself is rejected in the
 *  launcher layer; runner-side consumption arrives with issue #2885).
 *
 *  `exists` is injectable so the decision is testable off-Windows. */
export function bundledSdboxPath({
  explicit,
  packaged,
  platform = process.platform,
  repositoryRoot,
  exists = existsSync,
} = {}) {
  const requested = typeof explicit === "string" ? explicit.trim() : "";
  if (requested) return requested;
  if (!packaged || platform !== "win32") return undefined;
  const bundled = join(repositoryRoot ?? "", BUNDLED_SDBOX_PATH);
  return exists(bundled) ? bundled : undefined;
}

/** The Python interpreter inside a uv/virtualenv environment directory.
 *  posix: <env>/bin/python; Windows: <env>/Scripts/python.exe. */
export function venvPython(envDir) {
  return isWindows
    ? join(envDir, "Scripts", "python.exe")
    : join(envDir, "bin", "python");
}

/** The directory holding a venv's console entry points
 *  (jiuwenswarm-start etc.): posix `bin/`, Windows `Scripts/`. */
export function venvBinDir(envDir) {
  return join(envDir, isWindows ? "Scripts" : "bin");
}

/** Console entry point inside a venv, with the Windows .exe suffix. */
export function venvEntry(envDir, name) {
  return join(venvBinDir(envDir), isWindows ? `${name}.exe` : name);
}

/** Find a command on PATH (honours PATHEXT on Windows). Returns the absolute
 *  path or undefined. Pure filesystem scan — no shell involved. */
export function findOnPath(command, env = process.env) {
  const pathExt = isWindows
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  const names = isWindows && !pathExt.some(ext => command.toUpperCase().endsWith(ext))
    ? pathExt.map(ext => command + ext.toLowerCase())
    : [command];
  // Windows: a reconstructed env (e.g. under `node --test`) may carry the
  // variable as "Path" — the lookup itself stays case-sensitive in JS.
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Host Python discovery chain: explicit env → py launcher → python3 → python.
 *  Windows machines commonly have `python` but not `python3` (炸点③-6). */
export function findHostPython(env = process.env) {
  if (env.SCIENCE_AGENT_PYTHON_PATH && existsSync(env.SCIENCE_AGENT_PYTHON_PATH)) {
    return env.SCIENCE_AGENT_PYTHON_PATH;
  }
  if (isWindows) {
    const pyLauncher = findOnPath("py", env);
    if (pyLauncher) {
      const probe = spawnSync(pyLauncher, ["-3", "-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
      if (probe.status === 0) return probe.stdout.trim().split(/\r?\n/).pop();
    }
  }
  for (const name of isWindows ? ["python3", "python"] : ["python3"]) {
    const found = findOnPath(name, env);
    if (found) return found;
  }
  return undefined;
}

/** Minimal .env loader for the subset start-stack.sh gets via `set -a; source`.
 *  KEY=VALUE lines, optional `export ` prefix, optional quotes, # comments.
 *  Existing environment variables win (same as sourcing order in the shell).
 *  No command substitution — that is a bash feature, not a config format. */
export async function loadDotEnv(file, env = process.env) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  let loaded = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (env[match[1]] === undefined) {
      env[match[1]] = value;
      loaded += 1;
    }
  }
  return loaded;
}

/** TCP connect probe — the cross-platform answer to bash's /dev/tcp
 *  (used for "is the gateway already listening" reachability checks). */
export function probeTcp(host, port, timeoutMs = 2000) {
  return new Promise(resolveProbe => {
    const socket = new Socket();
    const done = ok => { socket.destroy(); resolveProbe(ok); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
    socket.connect(port, host);
  });
}

/** Bind test — the truthful "can we listen here" check. Catches Windows
 *  reserved port ranges (EACCES, 炸点③-4), not just occupied ports. */
export async function portAvailability(host, port) {
  return new Promise(resolveProbe => {
    const server = createServer();
    server.once("error", error => resolveProbe({ ok: false, code: error.code }));
    server.once("listening", () => server.close(() => resolveProbe({ ok: true })));
    server.listen({ host, port });
  });
}

/** Identify the process LISTENING on a local TCP port: "python.exe (PID 1234)".
 *
 * F10.6s: the port-conflict fail-fast used to tell the user to run
 * netstat themselves; on a packaged install (console-less parent) that is a
 * dead end for a tester. Resolve the occupant right here instead — best
 * effort, null when the tools are unavailable or the port has no listener. */
export function portOccupant(port) {
  if (!isWindows) return null;
  try {
    const netstat = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    if (netstat.status !== 0 || !netstat.stdout) return null;
    const pid = listeningPidFromNetstat(netstat.stdout, port);
    if (pid === null) return null;
    const tasklist = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    return occupantFromTasklist(tasklist.status === 0 ? (tasklist.stdout ?? "") : "", pid);
  } catch {
    return null;
  }
}

/** Extract the PID owning a LISTENING row for `port` from netstat -ano output.
 *  Pure string parsing so the Windows-only shape stays testable on any host
 *  (a format drift here silently degrades the conflict message to "another
 *  process"). */
export function listeningPidFromNetstat(netstatOutput, port) {
  // TCP    127.0.0.1:17674    0.0.0.0:0    LISTENING    12345
  const line = String(netstatOutput).split(/\r?\n/).find(l => {
    const cols = l.trim().split(/\s+/);
    return cols[0] === "TCP" && cols[3] === "LISTENING" && cols[1]?.endsWith(`:${port}`);
  });
  const pid = line?.trim().split(/\s+/).pop();
  if (!pid || !/^\d+$/.test(pid) || Number(pid) === 0) return null;
  return pid;
}

/** Turn tasklist CSV output (or its absence) into the occupant label. Pure. */
export function occupantFromTasklist(tasklistOutput, pid) {
  const out = String(tasklistOutput ?? "");
  const name = out.startsWith("INFO:") ? "" : (out.split(",")[0] ?? "").replace(/"/g, "").trim();
  return name ? `${name} (PID ${pid})` : `PID ${pid}`;
}

/** Poll a health endpoint (replaces curl in the bash script). */
export async function waitHealthy(name, url, { timeoutSeconds = 10, intervalMs = 200 } = {}) {
  const attempts = Math.max(1, Math.round((timeoutSeconds * 1000) / intervalMs));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(Math.max(intervalMs, 1000)) });
      if (response.ok) return true;
    } catch { /* not up yet */ }
    await delay(intervalMs);
  }
  process.stderr.write(`${name} did not become healthy at ${url} after ${Math.round(attempts * intervalMs / 1000)}s.\n`);
  return false;
}

/**
 * The API's old-space budget.
 *
 * The API can only obey a limit that was passed when Node started, so every
 * launch path applies it here rather than leaning on V8's default — that
 * default is what the run in #1011 died of, with nothing in the log beforehand.
 * `start-stack.sh`, `services/launcher/src/serve.ts` and
 * `services/api/src/heap-budget.ts` carry the same default and the same variable
 * name; `scripts/api-heap-budget.test.mjs` fails when they drift apart.
 */
export const API_HEAP_BUDGET_ENV = "SCIENCE_AGENT_API_MAX_OLD_SPACE_MB";
export const DEFAULT_API_HEAP_BUDGET_MB = 3072;
export const MIN_API_HEAP_BUDGET_MB = 256;
export const MAX_API_HEAP_BUDGET_MB = 32768;

export function apiHeapBudgetMb(env = process.env) {
  const raw = env[API_HEAP_BUDGET_ENV]?.trim();
  if (!raw) return DEFAULT_API_HEAP_BUDGET_MB;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < MIN_API_HEAP_BUDGET_MB || value > MAX_API_HEAP_BUDGET_MB) {
    throw new Error(`${API_HEAP_BUDGET_ENV} must be an integer between ${MIN_API_HEAP_BUDGET_MB} and ${MAX_API_HEAP_BUDGET_MB}, received "${raw}"`);
  }
  return value;
}

/** Resolve a service command against the environment its child will get:
 *  callers pass *overrides* (e.g. { UV_PROJECT_ENVIRONMENT }), and looking up
 *  the command in the overrides alone finds no PATH at all. */
export function serviceCommand(command, env) {
  return command.includes(sep) || command.includes("/")
    ? command
    : findOnPath(command, { ...process.env, ...env });
}

let commandShimSequence = 0;

function commandShimLine(command, args, env) {
  const prefix = `SCIENCE_DISCOVERY_CMD_${process.pid}_${commandShimSequence += 1}`;
  const references = [command, ...args].map((value, index) => {
    if (/[\0\r\n"]/u.test(value)) throw new Error("Windows command arguments cannot contain NUL, newlines, or quotes");
    const name = `${prefix}_${index}`;
    env[name] = value;
    return `"%${name}%"`;
  });
  // /s /c expects an extra outer quote when the command itself is quoted.
  // Values travel through the child environment so cmd.exe never parses
  // metacharacters in them as part of this parent command line.
  return `"${references.join(" ")}"`;
}

/** Spawn a long-lived stack process. argv[0] is an absolute interpreter or a
 *  bare command resolved through PATH (.cmd suffix handled by findOnPath). */
export function spawnService(command, args, { env, cwd, stdio = "inherit" } = {}) {
  const resolved = serviceCommand(command, env);
  if (!resolved) throw new Error(`command not found on PATH: ${command}`);
  const childEnv = { ...process.env, ...env };
  // Windows CreateProcess cannot execute .cmd/.bat shims directly. Recent
  // Node releases reject that call with EINVAL instead of implicitly routing
  // it through cmd.exe. Invoke only those two script types through ComSpec;
  // native executables keep the shell-free path below.
  const commandShim = isWindows && /\.(?:cmd|bat)$/i.test(resolved);
  const executable = commandShim ? (childEnv.ComSpec ?? "C:\\Windows\\System32\\cmd.exe") : resolved;
  const commandLine = commandShim ? commandShimLine(resolved, args, childEnv) : undefined;
  const childArgs = commandShim ? ["/d", "/s", "/c", commandLine] : args;
  return spawn(executable, childArgs, {
    cwd,
    env: childEnv,
    stdio,
    windowsVerbatimArguments: commandShim,
    // Windows: no POSIX signals, children die via killTree (taskkill /T).
    // posix: keep default (same process group semantics as the bash script).
    windowsHide: true,
  });
}

/** Spawn fully detached with output to a log file — the Windows-capable
 * equivalent of `nohup … >log 2>&1 </dev/null & disown` (jiuwenswarm start).
 *
 * F10.6u: on Windows do NOT pass detached:true. With a console-less parent
 * (the Electron shell) the DETACHED_PROCESS + CREATE_NO_WINDOW flag combo
 * let Win11's default-terminal host open a VISIBLE console for the jw entry
 * python in the packaged first-run (field 2026-10-19; reproduced once —
 * window hosting .venv\Scripts\python.exe appeared 1.2s after spawn; four
 * byte-identical replications stayed clean, so the trigger is
 * non-deterministic). The five spawnService'd services (windowsHide, never
 * detached) have never shown a window anywhere — make this spawn
 * flag-identical to them. detached is unnecessary on Windows anyway:
 * children outlive their parent (no job object) and stop paths use
 * taskkill /T. POSIX keeps detached (setsid semantics). */
export function spawnDetached(command, args, { env, cwd, logFile }) {
  const out = openSync(logFile, "a");
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    detached: !isWindows,
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  // The child owns its dup'd handles from here on; the parent closing its own
  // descriptor does not disturb the child's logging and stops the parent from
  // leaking one fd per detached start.
  closeSync(out);
  child.unref();
  return child;
}

/** Stop a process tree. posix: SIGTERM. Windows: taskkill /T /F
 *  (process.kill on Windows is always a hard kill and does not reach children). */
export function killTree(child) {
  if (!child || child.pid === undefined) return;
  try {
    if (isWindows) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  } catch { /* already gone */ }
}

/** Read a small text file as UTF-8, tolerating a missing file. */
export async function readTextIfExists(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}
