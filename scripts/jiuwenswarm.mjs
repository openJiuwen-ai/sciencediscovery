// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// [windows-desktop] jiuwenswarm.sh 的跨平台 Node 等价物（F2.4）。
// 原 bash 脚本保持不动（Linux/macOS 用户不受影响）。平台分叉全部走
// scripts/lib/stack-platform.mjs（0.B2 分层约定）。

import { execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { get } from "node:http";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  findHostPython, probeTcp, readTextIfExists,
  spawnDetached, venvEntry, venvPython,
} from "./lib/stack-platform.mjs";

const execFileAsync = promisify(execFile);

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
export const repositoryRoot = resolve(scriptDir, "..");

export function jwConfig(env = process.env) {
  const root = env.JIUWENSWARM_ROOT ?? join(repositoryRoot, ".sciencediscovery-data", "jiuwenswarm");
  let home = env.JIUWENSWARM_HOME;
  if (home && !/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(home)) home = join(repositoryRoot, home);
  const instance = env.JIUWENSWARM_INSTANCE ?? "sciencediscovery";
  return {
    tag: env.JIUWENSWARM_TAG ?? "workswarm0.2.6",
    gitUrl: env.JIUWENSWARM_GIT_URL ?? "https://gitcode.com/openJiuwen/jiuwenswarm.git",
    root,
    instance,
    // Independent of root: the Docker image bakes the install read-only.
    src: env.JIUWENSWARM_SRC ?? join(root, "src"),
    dataDir: home ? join(home, ".jiuwenswarm") : join(root, "data"),
    logFile: home ? join(home, `jiuwenswarm-${instance}.log`) : join(root, "jiuwenswarm.log"),
    home,
  };
}

const venvDir = cfg => join(cfg.src, ".venv");
const jwPython = cfg => venvEntry(venvDir(cfg), "python");

/**
 * [windows-desktop] F10.6k —— uv trampoline 规避（2026-10-17 外机全灭根因）。
 * venv 里的 console-script exe（uv trampoline）在 PE 资源（UV_PYTHON_PATH/
 * UV_SCRIPT_DATA/UV_TRAMPOLINE_KIND）里烧录了构建机的绝对路径
 * （E:\CodeFile\…\src\.venv\Scripts\python.exe）：在开发机上该路径存在，
 * 打包模式验证全程假阳性；在任何其他机器上 spawn 即报
 * "uv trampoline failed to spawn Python child process: entity not found"
 * （外机日志与本机改名 dev venv 的复现实验逐字一致）。
 * 绕法：从 venv 自己的 entry_points.txt（纯文本）解析 console-script 入口，
 * 用 venv 的 python.exe -c 直调 —— 零二进制手术、布局无关、jw 升级自动跟随。
 * 解析不到时回退旧 trampoline exe（路径存在时仍可用，开发模式不受影响）。
 *
 * [macOS adaptation] W18 —— POSIX console scripts carry the SAME disease in
 * shebang form: jiuwenswarm-start et al. ship `#!` lines burned with the
 * BUILD machine's jw source venv path (measured: #!/Users/<builder>/.../
 * jiuwenswarm/src/.venv/bin/python3), and macOS kernel shebang parsing
 * breaks on ANY space in the interpreter path anyway (posix_spawn
 * experiment: target exists + path has a space → ENOENT; no space → runs).
 * A mounted DMG ("ScienceDiscovery 0.3.0-arm64") hits both at once. The
 * entry_points bypass sidesteps shebangs entirely — but it used to scan
 * only the WINDOWS venv layout (Lib/site-packages), so on POSIX it always
 * missed and fell back to the burned-in console script (the DMG first-run
 * died with spawn ENOENT after every other stage had gone green).
 * Scan BOTH layouts; on POSIX the direct-python spec is now the ONLY
 * working path, not an optimization.
 */
const jwEntryCache = new Map();

/**
 * [D3 P1-3] Frozen-exe spawn contract. When a frozen sd-jw onedir is
 * deployed (payload layout: <root>/frozen/sd-jw/sd-jw.exe, and the
 * dev sandbox .tmp-freeze-dist layout for local probing), the venv
 * entry resolution -- entry_points.txt scans, trampoline fallbacks,
 * burned-shebang dodges (F10.6k/W18) -- is RETIRED for the spawn
 * itself: every jw console script maps to `<exe> <entry>` through the
 * dispatcher (freeze/sd_exec_entry.py's table, which carries the real
 * [project.scripts] names). The frozen exe already contains the
 * patches (runtime hook), so PYTHONPATH-based sitecustomize transport
 * is unnecessary too.
 *
 * SD_JW_FREEZE=0 forces the venv path (verification-window dual-rail;
 * the env var is read once per process, never inherited by spawns).
 */
export function frozenJwExe(cfg) {
  // [D3 P3-4 early retirement] packaged mode REQUIRES the frozen rail — the
  // jw venv no longer ships, so a missing onedir is a broken install. Dev
  // mode keeps SD_JW_FREEZE=0 as the old-rail escape hatch.
  const packaged = process.env.SCIENCE_AGENT_PACKAGED === "1";
  if (packaged) {
    const found = frozenJwExeCandidates(cfg);
    if (!found) {
      throw new Error(
        "packaged mode requires the frozen sd-jw onedir (<root>/frozen/sd-jw/sd-jw.exe) — "
        + "the venv rail no longer ships; reinstall ScienceDiscovery.");
    }
    return found;
  }
  if (process.env.SD_JW_FREEZE === "0") return undefined;
  return frozenJwExeCandidates(cfg);
}

/** The frozen-onedir candidate scan shared by both modes:
 *   explicit:        SD_JW_FROZEN_EXE (wins when set; packagedEnv injects
 *                    the payload path — resources\backend\jw\frozen\...)
 *   payload deploy:  <root>/frozen/sd-jw/sd-jw/sd-jw.exe  (P1-5 onedir:
 *                    PyInstaller --distpath <root>/frozen/sd-jw produces
 *                    sd-jw/sd-jw.exe — TWO levels; the single-level
 *                    candidate below is the probe-era sandbox layout)
 *   probe sandbox:   <root>/frozen/sd-jw/sd-jw.exe (dev probing one-level)
 *   dev sandbox:     <root>/../../.tmp-freeze-dist/sd-jw/sd-jw.exe */
function frozenJwExeCandidates(cfg) {
  const explicit = process.env.SD_JW_FROZEN_EXE;
  if (explicit && existsSync(explicit)) return explicit;
  const rels = [
    "frozen/sd-jw/sd-jw/sd-jw.exe", // payload onedir (2-level, the shipped shape)
    "frozen/sd-jw/sd-jw.exe",       // probe-era sandbox shape (1-level)
    "../../.tmp-freeze-dist/sd-jw/sd-jw.exe",
  ];
  for (const rel of rels) {
    const cand = resolve(cfg.root, rel);
    if (existsSync(cand)) return cand;
  }
  // [W12 twin] packaged fallback: the payload onedir also resolves off the
  // jw SRC tree the shell injects (JIUWENSWARM_SRC=resources\backend\jw and
  // frozen/ sits inside it) — covers a shell version predating the
  // SD_JW_FROZEN_EXE injection.
  const src = process.env.JIUWENSWARM_SRC;
  if (src) {
    // [W39/D3 follow-up] The suffix is extension-less on darwin and .exe on
    // win32 — try both spellings so the fallback actually hits on mac.
    for (const leaf of ["sd-jw", "sd-jw.exe"]) {
      const cand = join(src, "frozen", "sd-jw", "sd-jw", leaf);
      if (existsSync(cand)) return cand;
    }
  }
  return undefined;
}

/** Map a venv console-script name to its frozen dispatch entry. The
 *  dispatcher's table is the authority (freeze/sd_exec_entry.py); jw's
 *  `jiuwenswarm-<x>` naming maps to the bare `<x>` entry directly. */
function frozenEntryName(name) {
  return name.replace(/^jiuwenswarm-/, "");
}

/** The site-packages directories of a venv, Windows and POSIX layouts
 * (W18: scan both — the resolver runs on the TARGET platform's payload). */
function venvSitePackagesDirs(venvAbs) {
  const dirs = [join(venvAbs, "Lib", "site-packages")]; // win32 uv venvs
  try {
    const lib = join(venvAbs, "lib");
    for (const ent of readdirSync(lib, { withFileTypes: true })) {
      if (ent.isDirectory() && /^python3\.\d+$/.test(ent.name)) {
        dirs.push(join(lib, ent.name, "site-packages")); // POSIX venvs
      }
    }
  } catch {
    /* no lib/ dir: a win32-only venv — the first entry covers it */
  }
  return dirs;
}

export function resolveVenvEntry(venvAbs, name) {
  const key = `${venvAbs}::${name}`;
  if (jwEntryCache.has(key)) return jwEntryCache.get(key);

  // [D3 P1-3] Frozen layout short-circuit: if the frozen exe exists for
  // this tree, EVERY entry spawns through it — the venv scan below is
  // the venv-layout rail only (SD_JW_FREEZE=0 or no frozen payload).
  const frozenExe = frozenJwExe({ root: resolve(venvAbs, "..", "..") });
  if (frozenExe) {
    const spec = { exe: frozenExe, args: [frozenEntryName(name)], frozen: true };
    jwEntryCache.set(key, spec);
    return spec;
  }

  let spec = null;
  for (const sitePackages of venvSitePackagesDirs(venvAbs)) {
    try {
      for (const ent of readdirSync(sitePackages, { withFileTypes: true })) {
        if (!ent.isDirectory() || !ent.name.endsWith(".dist-info")) continue;
        let text;
        try {
          text = readFileSync(join(sitePackages, ent.name, "entry_points.txt"), "utf8");
        } catch {
          continue; // most dist-infos ship no entry_points.txt — keep scanning
        }
        const match = new RegExp(`^\\s*${name}\\s*=\\s*([\\w.]+):(\\w+)\\s*$`, "m").exec(text);
        if (match) {
          const code = `import sys; sys.argv[0] = ${JSON.stringify(name)}; `
            + `from ${match[1]} import ${match[2]} as _sd_entry; sys.exit(_sd_entry())`;
          spec = { exe: venvPython(venvAbs), args: ["-c", code] };
          break;
        }
      }
    } catch {
      /* this layout dir missing — try the next */
    }
    if (spec) break;
  }
  if (!spec) spec = { exe: venvEntry(venvAbs, name), args: [] };
  jwEntryCache.set(key, spec);
  return spec;
}

const jwEntry = (cfg, name) => resolveVenvEntry(venvDir(cfg), name);

/** "jw 已安装"语义：入口的 python.exe（entry_points 命中）或 trampoline
 *  exe（回退路径）实际存在 —— 等价于旧的 existsSync(jwBin(...)) 检查。 */
const jwInstalled = cfg => existsSync(resolveVenvEntry(venvDir(cfg), "jiuwenswarm-start").exe);

// [windows-desktop] F10.6 —— 启动链加固（owner 2026-10-16：新机器首启卡 8/10
// 600s+，是"卡住"不是"慢"）。三处根因对应三处修复：
//   1) 旧等待环上限是"90 次"而非"180 秒"——每次探测 spawn 冷 python 完整
//      import jw（冷机+杀软 30-60s/次），实际预算 45-90 分钟 → 改真·墙钟 deadline；
//   2) 探测靠 python `--status` → 改 TCP 直探 instance .env 的 GATEWAY_PORT，
//      python 只在终态确认时跑一次；
//   3) 子命令无超时、等待期零日志 → exec 一律加超时，环内定期打点，全链
//      阶段/耗时/退出码落 startup-diagnostics.log（新机器卡住时取回即可定位）。
const EXEC_TIMEOUT_MS = 180_000;   // 单条子命令（python）的墙钟上限
const PROBE_DEADLINE_MS = 240_000; // 等待 jw 就绪的总墙钟上限
// [windows-desktop] 0015 两段节奏：spawn 后的最初 10s 是 gateway 绑定端口
// 的高发窗口（dev 实测 listen 在 spawn 后 ~6-9s），250ms 密集探测把这层
// 延迟压到 1/8；之后端口仍静默说明 python import 期长，退到 1s 粗扫即可
// （每次探测是毫秒级 TCP connect，CPU 代价可忽略）。旧固定 2s 在"就绪
// 时刻 0-2s 均匀分布"假设下平均多等 ~1s，两段化后热区平均 <0.3s。
const PROBE_FAST_INTERVAL_MS = 250;
const PROBE_FAST_WINDOW_MS = 10_000;
const PROBE_INTERVAL_MS = 1_000;
const PROBE_PROGRESS_MS = 15_000;  // 打点间隔（stderr → shell.log → loading 页文案）

function probeIntervalMs(loopStartedAt) {
  return Date.now() - loopStartedAt < PROBE_FAST_WINDOW_MS ? PROBE_FAST_INTERVAL_MS : PROBE_INTERVAL_MS;
}

/** 诊断日志路径：随 jw root 落盘（打包模式 = %LOCALAPPDATA%\ScienceDiscovery\jiuwenswarm\）。 */
export function startupDiagPath(cfg) {
  return join(cfg.root, "startup-diagnostics.log");
}

/** 追加一行时间戳诊断。fire-and-forget：诊断写失败绝不影响启动链本身。 */
export function diag(cfg, message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  return appendFile(startupDiagPath(cfg), line, "utf8").catch(() => {});
}

// [SD-PERF instrumentation] 统一毫秒级打点：同一时刻戳双写（stderr →
// shell.log 供拼接时间线；startup-diagnostics.log 供独立取证）。格式固定为
// `[SD-PERF] jw <event> +<ms>ms`，<ms> 为距 cmdStart 进入的墙钟毫秒。
// 移除打点时 git checkout 本文件即可。
function perfMark(cfg, event, baseAt, extra = "") {
  const elapsed = Date.now() - baseAt;
  const line = `[SD-PERF] jw ${event} +${elapsed}ms${extra ? ` ${extra}` : ""}`;
  process.stderr.write(`${line}\n`);
  return diag(cfg, line);
}

/** 错误摘要：message + 命令退出信息 + stderr 尾部（截断），供诊断文件定位"卡在哪条命令"。 */
export function stderrTail(text, maxChars = 600) {
  if (!text) return "";
  const clean = String(text).replace(/\s+/g, " ").trim();
  return clean.length <= maxChars ? clean : `…${clean.slice(-maxChars)}`;
}

function errSummary(error) {
  const e = error ?? {};
  const parts = [String(e.message ?? e)];
  if (e.killed || e.signal) parts.push(`killed=${e.killed ?? false} signal=${e.signal ?? ""}`);
  if (e.code) parts.push(`code=${e.code}`);
  const tail = stderrTail(e.stderr ?? "");
  if (tail) parts.push(`stderr: ${tail}`);
  return parts.join(" | ");
}

function run(command, args, { cwd, env, timeoutMs = EXEC_TIMEOUT_MS } = {}) {
  return execFileAsync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    // F10.6t: every jw setup/CLI step routes through here; from the
    // console-less packaged shell each execFile of a console-subsystem child
    // (python.exe) would otherwise allocate its own BLANK console window
    // (stdio is piped away, so nothing prints — field 2026-10-19: empty cmd
    // flashes during first-run init). Hide them all in one place.
    windowsHide: true,
    timeout: timeoutMs,
  });
}

/**
 * Provisioning `uv sync` fetches openjiuwen from gitcode; retry a transient
 * fetch failure a bounded number of times with backoff and per-attempt logging
 * (mirrors scripts/jiuwenswarm.sh run_uv_step). Exhaustion rethrows with the
 * SWARM_UNAVAILABLE token so the fail-closed setup outcome is unchanged.
 */
async function runUvProvisioningStep(cfg, label, action) {
  const maxAttempts = 3;
  let delayMs = 1000;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    process.stderr.write(`JiuwenSwarm: ${label} attempt ${attempt}/${maxAttempts}...\n`);
    await diag(cfg, `${label} attempt ${attempt}/${maxAttempts}`);
    try {
      return await action();
    } catch (error) {
      const detail = errSummary(error);
      if (attempt === maxAttempts) {
        await diag(cfg, `${label} attempt ${attempt}/${maxAttempts} failed; giving up — ${detail}`);
        process.stderr.write(`JiuwenSwarm: ${label} attempt ${attempt}/${maxAttempts} failed; giving up (SWARM_UNAVAILABLE).\n`);
        throw new Error(`SWARM_UNAVAILABLE: JiuwenSwarm ${label} failed after ${maxAttempts} attempts: ${detail}`, { cause: error });
      }
      await diag(cfg, `${label} attempt ${attempt}/${maxAttempts} failed; retrying in ${delayMs / 1000}s — ${detail}`);
      process.stderr.write(`JiuwenSwarm: ${label} attempt ${attempt}/${maxAttempts} failed; retrying in ${delayMs / 1000}s...\n`);
      await delay(delayMs);
      delayMs *= 2;
    }
  }
}

/** run() 的诊断版：起止/耗时/失败摘要（含 stderr 尾部）都落诊断文件。 */
async function runLogged(cfg, label, command, args, opts = {}) {
  const started = Date.now();
  await diag(cfg, `▶ ${label}: ${command} ${args.map(a => `"${a}"`).join(" ")}`);
  try {
    const result = await run(command, args, opts);
    await diag(cfg, `✔ ${label}: ok in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return result;
  } catch (error) {
    await diag(cfg, `✖ ${label}: failed in ${((Date.now() - started) / 1000).toFixed(1)}s — ${errSummary(error)}`);
    throw error;
  }
}

function instanceWorkspace(cfg) {
  return join(cfg.home ?? process.env.HOME ?? process.env.USERPROFILE ?? "", ".jiuwenswarm-instances", cfg.instance);
}

/**
 * [windows-desktop] F10.6l ③ —— 实例 workspace 的 config.yaml 路径。init 是否
 * 需要跑应判它（而非 workspace 目录存在）：半成品 workspace（目录在、
 * config\config.yaml 缺——进程被杀中途/历史残留，2026-10-17 本机实测）
 * 会让 applyConfig 直接抛 "config.yaml not found; run setup first"。
 */
export function instanceConfigPath(cfg) {
  return join(instanceWorkspace(cfg), "config", "config.yaml");
}

/** `jiuwenswarm-start --status` → { raw, running, ports: {gateway, web, agent_server} }
 *  [W39/D3 follow-up] Parse BOTH streams: the frozen exe (PyInstaller
 *  bootloader pre-attaches a root stderr handler, so jw's
 *  basicConfig(stream=sys.stdout) is a no-op) prints the status table on
 *  stderr, while the venv rail prints it on stdout. Reading stdout only
 *  made jwEnv fail with "Could not read the instance ports" on every
 *  frozen build — the adapter then starts without its endpoints. */
export async function instanceStatus(cfg) {
  const entry = jwEntry(cfg, "jiuwenswarm-start");
  const { stdout, stderr } = await runLogged(cfg, "status", entry.exe, [...entry.args, "--status", cfg.instance], {
    env: { JIUWENSWARM_DATA_DIR: cfg.dataDir, ...(cfg.home ? { JIUWENSWARM_HOME: cfg.home } : {}) },
  });
  const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
  const ports = {};
  for (const line of combined.split(/\r?\n/)) {
    const match = /^\s+(gateway|web|agent_server):\s*(\S+)\s*$/.exec(line);
    if (match) ports[match[1]] = match[2];
  }
  return { raw: combined, running: /^\s*Status:\s+running\s*$/m.test(combined), ports };
}

/** is_up: all three instance ports answer. Fast path probes the .env ports
 *  with bare TCP (no python spawn — a cold `jiuwenswarm-start --status` is a
 *  full jw import, 30-60s on cold machines); the python status check only
 *  runs when the ports don't all answer (to tell "still starting" from
 *  "another process squatted the port").
 *  [windows-desktop] 0015 note: when the bootstrap .env carries the full
 *  port set, the python status fallback returns exactly the same ports the
 *  TCP probes just failed on — re-probing them via a cold python adds ~2.6s
 *  (dev measurement) with zero new information, and it fires on every
 *  still-starting poll round. Fast-fail in that case; keep the fallback only
 *  for the no/partial-.env situation where it is the sole port source. */
export async function isUp(cfg) {
  try {
    const ports = await readInstancePorts(cfg);
    if (ports?.gateway && ports.web && ports.agentServer) {
      const answers = await Promise.all([
        probeTcp("127.0.0.1", ports.gateway),
        probeTcp("127.0.0.1", ports.web),
        probeTcp("127.0.0.1", ports.agentServer),
      ]);
      // Full .env port set: the probes are authoritative — no python spawn.
      return answers.every(Boolean);
    }
    const status = await instanceStatus(cfg);
    if (!status.running || !status.ports.gateway) return false;
    const expected = [Number(status.ports.gateway), Number(status.ports.web), Number(status.ports.agent_server)].filter(Boolean);
    const results = await Promise.all(expected.map(p => probeTcp("127.0.0.1", p)));
    return results.every(Boolean);
  } catch {
    return false;
  }
}

/**
 * [windows-desktop] F10.6 —— Parse the bootstrap .env that jiuwenswarm-init
 * writes into the instance workspace (AGENT_SERVER_PORT / WEB_PORT /
 * GATEWAY_PORT). Pure — the probe loop reads these to TCP-probe the gateway
 * without spawning a cold python per attempt. Null when nothing parses.
 */
export function parseInstanceEnvPorts(text) {
  if (!text) return null;
  const get = name => {
    const match = new RegExp(`^\\s*${name}=(\\d+)\\s*$`, "m").exec(text);
    return match ? Number(match[1]) : undefined;
  };
  const ports = {
    gateway: get("GATEWAY_PORT"),
    web: get("WEB_PORT"),
    agentServer: get("AGENT_SERVER_PORT"),
  };
  return ports.gateway || ports.web || ports.agentServer ? ports : null;
}

/** This instance's ports from its bootstrap .env (no python spawn). */
export async function readInstancePorts(cfg) {
  const text = await readTextIfExists(join(instanceWorkspace(cfg), ".env"));
  return parseInstanceEnvPorts(text);
}

async function applyCompatibilityPatches(cfg) {
  const python = findHostPython();
  if (!python) throw new Error("python3/python is required to apply the compatibility patches.");
  await run(python, [join(scriptDir, "swarm-patches.py"), "apply", cfg.src, cfg.tag]);
}

const PATCHES_VERIFIED_MARKER = ".sd-patches-verified";

/**
 * [windows-desktop] SIZEOPT W11#2 —— verifyPatches 指纹缓存。
 * 旧 marker 只记 "tag:src"：补丁文件内容变了（新增 0020、修订任一 patch）
 * 或 src 树被外部改动时缓存不失效，装机树与补丁链脱钩也照样跳过校验。
 * 现在 marker 记 JSON 指纹：补丁目录每个 .patch 的 name+size+mtimeMs，
 * 外加 src 侧 .sciencediscovery-patches.json（manifest）的同款指纹——
 * 任何一项变化即重跑完整 verify。保守取向与 W4 一致：缓存只是跳过
 * "已经证明过没变" 的重复校验，失效判定宁可多跑不可漏跑。
 * 逃生口：--force-verify 参数或 JIUWENSWARM_FORCE_VERIFY=1 强制重校验。
 *
 * （历史注记：旧实现 recordVerified 里用了 writeFileSync 却从未 import，
 * ReferenceError 被 try/catch 吞掉 → marker 从未落盘 → 缓存从未命中，
 * 每次启动都重付 0.87s verify——这正是 W11#2 量到的开销本身。）
 */
export function patchesDirFor(cfg) {
  return join(scriptDir, "..", "jiuwen_swarm", "patches", cfg.tag);
}

export function fileFingerprint(path) {
  try {
    const st = statSync(path);
    return { name: basename(path), size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return null; // missing file — represent as null so the comparison fails closed
  }
}

export function verifyFingerprint(cfg, patchesDir = patchesDirFor(cfg)) {
  let names;
  try {
    names = readdirSync(patchesDir).filter(n => n.endsWith(".patch")).sort();
  } catch {
    return null; // no patch dir → no trustworthy fingerprint → always re-verify
  }
  return {
    tag: cfg.tag,
    src: cfg.src,
    patches: names.map(n => fileFingerprint(join(patchesDir, n))),
    manifest: fileFingerprint(join(cfg.src, ".sciencediscovery-patches.json")),
  };
}

export const fingerprintEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function getVerifiedFingerprint(cfg) {
  try {
    const marker = join(cfg.root, PATCHES_VERIFIED_MARKER);
    const parsed = JSON.parse(readFileSync(marker, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null; // absent/legacy("tag:src" 纯文本)/corrupt → re-verify
  }
}

export function recordVerified(cfg, fingerprint) {
  try {
    const marker = join(cfg.root, PATCHES_VERIFIED_MARKER);
    writeFileSync(marker, JSON.stringify(fingerprint), "utf8");
  } catch { /* marker is best-effort */ }
}

const forceVerifyRequested = process.argv.includes("--force-verify")
  || process.env.JIUWENSWARM_FORCE_VERIFY === "1";

async function verifyCompatibilityPatches(cfg) {
  const fingerprint = verifyFingerprint(cfg);
  if (!forceVerifyRequested && fingerprint !== null
      && fingerprintEqual(getVerifiedFingerprint(cfg), fingerprint)) {
    process.stderr.write("JiuwenSwarm: compatibility patches already verified (fingerprint match); skipping.\n");
    return;
  }
  // [D3 P3-4 early retirement] the verify chain no longer spawns the jw venv
  // python (the venv rail is retired from the payload; jwPython(cfg) resolves
  // to the frozen dispatcher exe, which takes ENTRY names / -m / paper — NOT
  // -c). The locate step's whole purpose was "the directory containing the
  // jiuwenswarm package" — that is cfg.src by construction, so the -c probe
  // is replaced by the known path. The verify itself runs on the BUNDLED base
  // interpreter (SCIENCE_AGENT_PYTHON_PATH, injected by the packaged shell;
  // dev falls back to findHostPython) — swarm-patches.py is pure stdlib,
  // which the base python fully covers.
  const verifierPython = process.env.SCIENCE_AGENT_PYTHON_PATH && existsSync(process.env.SCIENCE_AGENT_PYTHON_PATH)
    ? process.env.SCIENCE_AGENT_PYTHON_PATH
    : findHostPython();
  if (!verifierPython) {
    throw new Error("python3/python is required to verify the jw compatibility patches (set SCIENCE_AGENT_PYTHON_PATH).");
  }
  await runLogged(cfg, "verify", verifierPython, [join(scriptDir, "swarm-patches.py"), "verify", cfg.src, cfg.tag]);
  // fingerprint 为 null（补丁目录缺失等异常态）时不落 marker：verify 虽然过了，
  // 但下次仍应重新校验——缓存只覆盖"指纹可计算且匹配"这一种可信状态。
  if (fingerprint !== null) recordVerified(cfg, fingerprint);
}

/** The three settings the adapter depends on, applied idempotently.
 *  Direct JS port of the inline Python in jiuwenswarm.sh apply_config(). */
export async function applyConfig(cfg, { contextWindowTokens = process.env.JIUWENSWARM_CONTEXT_WINDOW_TOKENS ?? "" } = {}) {
  const configPath = join(instanceWorkspace(cfg), "config", "config.yaml");
  let text = await readTextIfExists(configPath);
  if (text === undefined) throw new Error(`${configPath} not found; run setup first.`);

  // MCP tools must be direct tools: the adapter reaches the model through its
  // own proxy under the tool names ScienceDiscovery defined.
  if (/^progressive_tool_enabled:.*$/m.test(text)) {
    text = text.replace(/^progressive_tool_enabled:.*$/m, "progressive_tool_enabled: false");
  } else {
    text = `progressive_tool_enabled: false\n${text}`;
  }

  const marker = "  # set by scripts/jiuwenswarm.sh";
  const windowValue = contextWindowTokens.trim();
  text = text.replace(new RegExp(`^    context_window_tokens:.*${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\r?\\n`, "m"), "");
  if (windowValue) {
    if (!/^\d+$/.test(windowValue) || Number(windowValue) <= 0) {
      throw new Error("JIUWENSWARM_CONTEXT_WINDOW_TOKENS must be a positive integer");
    }
    const engine = /^(  context_engine_config:\r?\n)/m;
    if (!engine.test(text)) throw new Error(`context_engine_config not found in ${configPath}`);
    text = text.replace(engine, `$1    context_window_tokens: ${windowValue}${marker}\n`);
  }
  await writeFile(configPath, text, "utf8");
  process.stderr.write(`config: progressive_tool_enabled: false${windowValue ? `, context_window_tokens: ${windowValue}` : ""}\n`);

  // Free search switches: registered only at start-up; default on until the
  // API applies the System Settings values with config.set.
  const envPath = join(instanceWorkspace(cfg), "config", ".env");
  const envText = (await readTextIfExists(envPath)) ?? "";
  const missing = ["FREE_SEARCH_DDG_ENABLED", "FREE_SEARCH_BING_ENABLED"]
    .filter(name => !new RegExp(`^${name}=`, "m").test(envText));
  if (missing.length) {
    const prefix = envText === "" || envText.endsWith("\n") ? "" : "\n";
    await appendFile(envPath, prefix + missing.map(name => `${name}="true"\n`).join(""), "utf8");
  }
}

export async function cmdSetup(cfg = jwConfig()) {
  if (jwInstalled(cfg) && !existsSync(join(cfg.src, ".git"))) {
    // Pre-baked (Docker image style): nothing to clone, only verify patches.
    process.stderr.write(`Using the pre-installed JiuwenSwarm at ${cfg.src}.\n`);
    await verifyCompatibilityPatches(cfg);
  } else {
    const git = spawnSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
    if (git.status !== 0) throw new Error("git is required: install git");
    const uv = spawnSync("uv", ["--version"], { stdio: "ignore", windowsHide: true });
    if (uv.status !== 0) throw new Error("uv is required: https://docs.astral.sh/uv/");

    await mkdir(cfg.root, { recursive: true });
    if (!existsSync(join(cfg.src, ".git"))) {
      process.stderr.write(`Cloning JiuwenSwarm ${cfg.tag}...\n`);
      await run("git", ["clone", "--quiet", "--depth", "1", "--branch", cfg.tag, cfg.gitUrl, cfg.src]);
    } else {
      const { stdout } = await run("git", ["-C", cfg.src, "describe", "--tags", "--exact-match"]).catch(() => ({ stdout: "" }));
      const have = stdout.trim();
      if (have !== cfg.tag) {
        throw new Error(`${cfg.src} is at '${have || "an untagged commit"}', not ${cfg.tag}. Remove it or set JIUWENSWARM_ROOT.`);
      }
    }
    await applyCompatibilityPatches(cfg);
    process.stderr.write("Installing JiuwenSwarm (Python 3.12, its own virtualenv)...\n");
    // SIZEOPT 1A-1: --no-default-groups keeps the dev/lint groups (mypy,
    // ruff, pylint, pytest, ...) out of the shipped venv — they are build-time
    // tooling the runtime never imports (size scan 2026-11-02: ~40 MB). This
    // is the Node twin of scripts/jiuwenswarm.sh cmd_setup; the two must stay
    // in step, and the payload ships this one (assemble-backend copies it to
    // backend/scripts), so whatever the bash path measures is what must land
    // here too. The CI contract check restores pytest itself
    // (.ci/run-research-python.sh) and drives the bash path, so nothing
    // consumes the dev groups from this venv.
    const uvEnv = {
      UV_HTTP_TIMEOUT: process.env.UV_HTTP_TIMEOUT ?? "300",
      ...(process.env.SCIENCE_AGENT_PYPI_INDEX ? { UV_DEFAULT_INDEX: process.env.SCIENCE_AGENT_PYPI_INDEX } : {}),
    };
    await runUvProvisioningStep(cfg, "uv sync", () =>
      run("uv", ["sync", "--python", "3.12", "--no-default-groups"], {
        cwd: cfg.src,
        env: uvEnv,
      }));
    // [W39] assemble-backend's freeze build runs PyInstaller FROM THIS venv
    // ("Build contract: PyInstaller runs from the staged tree's OWN venv
    // python"), but PyInstaller lives in the jw pyproject's `dev` extra —
    // which --no-default-groups just excluded. The Node twin of the bash
    // fix (27bc07a): install the build tool exactly as the jw uv.lock pins
    // BOTH halves (pyinstaller 6.20.0 + hooks-contrib 2026.4 — the assemble
    // preflight compares the staged venv against that lock; a >= range or
    // an unpinned dependency resolves to a newer release and fails the
    // preflight); the dev group stays out. The import check makes the
    // install self-healing for venvs staged before this fix (the uv cache
    // can hand back a pre-W39 venv): a stale slim venv heals here instead
    // of dying at assemble with "No module named PyInstaller" (run
    // 47995254953, the mac CI path that drives this .mjs twin).
    const venvPy = venvPython(venvDir(cfg));
    const probe = spawnSync(venvPy, ["-c", "import PyInstaller"], { stdio: "ignore", windowsHide: true });
    if (probe.status !== 0) {
      process.stderr.write("JiuwenSwarm: installing the freeze build tool (pyinstaller 6.20.0, hooks-contrib 2026.4)...\n");
      await runUvProvisioningStep(cfg, "uv pip install", () =>
        run("uv", ["pip", "install", "--python", venvPy, "pyinstaller==6.20.0", "pyinstaller-hooks-contrib==2026.4"], {
          cwd: cfg.src,
          env: uvEnv,
        }));
    }
  }
  await mkdir(cfg.dataDir, { recursive: true });
  if (!existsSync(instanceWorkspace(cfg))) {
    process.stderr.write(`Creating instance ${cfg.instance}...\n`);
    const entry = jwEntry(cfg, "jiuwenswarm-init");
    await run(entry.exe, [...entry.args, "--name", cfg.instance], {
      env: { JIUWENSWARM_DATA_DIR: cfg.dataDir, ...(cfg.home ? { JIUWENSWARM_HOME: cfg.home } : {}) },
    });
  }
  await applyConfig(cfg);
  process.stderr.write("Done. Start it with: node scripts/jiuwenswarm.mjs start\n");
}

export async function cmdStart(cfg = jwConfig(), opts = {}) {
  const startedAt = Date.now();
  await diag(cfg, `──── start begin: instance=${cfg.instance} pid=${process.pid}`);
  await diag(cfg, `config: root=${cfg.root} src=${cfg.src} dataDir=${cfg.dataDir} log=${cfg.logFile} home=${cfg.home ?? "(unset)"}`);
  await perfMark(cfg, "cmdStart-enter", startedAt);
  try {
    if (!jwInstalled(cfg)) {
      throw new Error("Not installed; run: node scripts/jiuwenswarm.mjs setup");
    }
    await perfMark(cfg, "jwInstalled-check", startedAt);
    // [windows-desktop] F10 —— packaged 首启（或源码模式忘记 init）没有 instance
    // workspace：applyConfig 需要它的 config.yaml。jiuwenswarm-init 是离线脚手架
    // （从包内模板生成 config），与 cmdSetup 末段同一条命令，幂等。
    // [windows-desktop] F10.6l ③ —— 判定从「workspace 目录存在」收紧为
    // 「config\config.yaml 存在」（见 instanceConfigPath）。
    if (!existsSync(instanceConfigPath(cfg))) {
      // [windows-desktop] F10.6l ① —— init 是环前最长静默步（冷机一次完整
      // python import），与 pre-check/verify 同类：进入即打一行，映射到
      // loading/向导页，不再零输出形似冻结。
      process.stderr.write(`JiuwenSwarm: initializing instance workspace "${cfg.instance}" (cold machine: this can take a few minutes)...\n`);
      const initStarted = Date.now();
      await mkdir(cfg.dataDir, { recursive: true });
      const entry = jwEntry(cfg, "jiuwenswarm-init");
      await runLogged(cfg, "init", entry.exe, [...entry.args, "--name", cfg.instance], {
        env: { JIUWENSWARM_DATA_DIR: cfg.dataDir, ...(cfg.home ? { JIUWENSWARM_HOME: cfg.home } : {}) },
      });
      await perfMark(cfg, "jiuwenswarm-init", startedAt, `self=${Date.now() - initStarted}ms`);
    } else {
      await perfMark(cfg, "init-skip-config-exists", startedAt);
    }
    const configStarted = Date.now();
    // [windows-desktop] F10.6l ① —— applyConfig 同为环前静默步，进入即打一行。
    process.stderr.write("JiuwenSwarm: applying instance config...\n");
    await applyConfig(cfg);
    await perfMark(cfg, "applyConfig", startedAt, `self=${Date.now() - configStarted}ms`);

    // [windows-desktop] F10.6 —— 起前快查：TCP 直探 .env 里的 GATEWAY_PORT；
    // 不通直接视为未启动（省一次冷 python status —— 冷机一次就是一个完整
    // jw import，30-60s+）。TCP 通了才用 python status 确认真在跑（防端口
    // 恰好被别的进程占用）。
    const ports = await readInstancePorts(cfg);
    await perfMark(cfg, "readInstancePorts", startedAt, ports ? `gateway=${ports.gateway} web=${ports.web} agent=${ports.agentServer}` : "no-env");
    await diag(cfg, `instance ports (.env): ${ports ? `gateway=${ports.gateway} web=${ports.web} agent=${ports.agentServer}` : "unavailable (fallback: python status probes)"}`);
    // [windows-desktop] F10.6 —— 前置阶段心跳：预检/补丁校验在冷机上要数
    // 分钟（每个 exec 180s 超时但串行），此前零输出，8/10 表现为冻结
    // （2026-10-17 外机实测截图证实）。探测环的「已等 Ns」管不到这里。
    process.stderr.write("JiuwenSwarm: pre-checking instance status (cold machine: this can take a few minutes)...\n");
    const precheckStarted = Date.now();
    let alreadyUp;
    if (ports?.gateway) {
      alreadyUp = (await probeTcp("127.0.0.1", ports.gateway)) && (await isUp(cfg));
    } else {
      alreadyUp = await isUp(cfg);
    }
    await perfMark(cfg, "precheck-isUp", startedAt, `self=${Date.now() - precheckStarted}ms alreadyUp=${alreadyUp}`);
    if (alreadyUp) {
      process.stderr.write(`JiuwenSwarm instance ${cfg.instance} is already up.\n`);
      await diag(cfg, "pre-check: already up");
      await perfMark(cfg, "done-already-up", startedAt);
      return;
    }
    process.stderr.write("JiuwenSwarm: verifying compatibility patches (cold machine: this can take a few minutes)...\n");
    const verifyStarted = Date.now();
    await verifyCompatibilityPatches(cfg);
    await perfMark(cfg, "verifyPatches", startedAt, `self=${Date.now() - verifyStarted}ms`);
    // Detached completely (the nohup/disown equivalent): a background job that
    // keeps the caller's stdout open makes piping scripts wait forever.
    // [windows-desktop] F10.6 —— spawnDetached 以追加模式打开日志文件；当
    // instance 工作区还在但 jw root（打包模式 = dataDir\jiuwenswarm）被清空
    // 时该目录可能不存在，openSync 直接抛错 → 先确保目录存在。
    await mkdir(dirname(cfg.logFile), { recursive: true });
    await perfMark(cfg, "logdir-mkdir", startedAt);
    // [mac-desktop] W19 —— packaged first launch: JIUWENSWARM_ROOT points at
    // <dataDir>/jiuwenswarm, which nobody creates (dev mode root lives inside
    // the repo, so it always exists there). Node spawn with a missing cwd
    // fails with ENOENT that misleadingly names the EXE path — create the
    // root before spawning (same pattern as the logdir mkdir above and the
    // cmdSetup mkdir).
    await mkdir(cfg.root, { recursive: true });
    await perfMark(cfg, "rootdir-mkdir", startedAt);
    // [W39-L2] Peer-stagger hook: the cold-start of the jw app (frozen Python,
    // Defender first-scan, workspace IO) competes with the control API's own
    // boot on a fresh first launch — r21 field account had the api's
    // entry0→listen stretch to 5.6s where an idle machine does it in 0.26s
    // (W36). The pre-phase above (init + applyConfig + ports + verify) must
    // still run FIRST: the adapter needs the instance .env ports, and init
    // is what writes them. This hook lets the caller park the app spawn until
    // the API has bound its port, then resume. No hook → zero behavior change.
    if (typeof opts?.waitBeforeAppSpawn === "function") {
      const gateStarted = Date.now();
      await perfMark(cfg, "app-spawn-gate-enter", startedAt);
      await opts.waitBeforeAppSpawn();
      await perfMark(cfg, "app-spawn-gate-exit", startedAt, `wait=${Date.now() - gateStarted}ms`);
    }
    const bootstrapPath = join(repositoryRoot, "services", "adapter", "src", "sciencediscovery_adapter");
    const startEntry = jwEntry(cfg, "jiuwenswarm-start");
    const spawnStarted = Date.now();
    const child = spawnDetached(startEntry.exe, [...startEntry.args, "--name", cfg.instance, "app"], {
      cwd: cfg.root,
      logFile: cfg.logFile,
      env: {
        SCIENCE_AGENT_JIUWENSWARM_BOOTSTRAP: "1",
        PYTHONPATH: [bootstrapPath, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
        JIUWENSWARM_DATA_DIR: cfg.dataDir,
        ...(cfg.home ? { JIUWENSWARM_HOME: cfg.home } : {}),
      },
    });
    await perfMark(cfg, "spawn-jw-app", startedAt, `self=${Date.now() - spawnStarted}ms pid=${child.pid ?? "?"}`);
    await diag(cfg, `spawn: detached pid=${child.pid ?? "?"} log=${cfg.logFile} elapsed=${Date.now() - spawnStarted}ms`);

    // [windows-desktop] F10.6 —— 等待环：真·墙钟 deadline（240s）+ TCP 直探
    // （毫秒级，替代旧的"每 2s 一个冷 python status"）+ 每 15s 打点（stderr →
    // shell.log → loading 页显示"已等 Ns"，卡住不再表现为冻结）。旧行为的
    // "90 次 × 冷 python" 在杀软机器上实为 45-90 分钟假死，见文件头注释。
    const loopStartedAt = Date.now();
    const deadline = loopStartedAt + PROBE_DEADLINE_MS;
    let attempt = 0;
    let lastProgressAt = 0;
    let gatewayFirstTcp = null; // [SD-PERF] gateway 端口首次 TCP 可达时刻
    for (;;) {
      if (Date.now() >= deadline) break;
      attempt += 1;
      const listening = ports?.gateway
        ? await probeTcp("127.0.0.1", ports.gateway, 2000)
        : await isUp(cfg); // 无 .env 端口的兜底：python status（单次有超时，总时长被 deadline 罩住）
      if (listening) {
        if (gatewayFirstTcp === null) {
          gatewayFirstTcp = Date.now();
          await perfMark(cfg, "gateway-first-tcp", startedAt, `wait=${gatewayFirstTcp - loopStartedAt}ms probe#${attempt}`);
        }
        // Gateway binds first; web + agent_server follow seconds later. Poll
        // those two tightly (no fixed 6s sleep, no cold-python status — the
        // old confirmation was a full jw import that cost 30-60s on every
        // start), then confirm the web port actually speaks HTTP.
        // ports === null (no .env): listening came from the isUp() fallback,
        // which already confirmed all three ports — nothing left to wait for.
        const settleNeeded = Boolean(ports?.web && ports?.agentServer);
        const settleDeadline = Date.now() + 30_000;
        let settled = !settleNeeded;
        while (!settled && Date.now() < settleDeadline) {
          const restAnswer = await Promise.all([
            probeTcp("127.0.0.1", ports.web, 1000),
            probeTcp("127.0.0.1", ports.agentServer, 1000),
          ]);
          if (restAnswer.every(Boolean)) { settled = true; break; }
          await delay(500);
        }
        if (!settled) {
          await diag(cfg, `probe #${attempt}: gateway answered but web/agent_server did not settle in 30s; continuing`);
          await delay(probeIntervalMs(loopStartedAt));
          continue;
        }
        let httpOk = true;
        if (ports?.web) {
          httpOk = await new Promise(resolveHttp => {
            const req = get(`http://127.0.0.1:${ports.web}/`, { timeout: 3000 }, res => { res.resume(); resolveHttp(true); });
            req.on("error", () => resolveHttp(false));
            req.on("timeout", () => { req.destroy(); resolveHttp(false); });
          });
        }
        if (httpOk) {
          process.stderr.write(`JiuwenSwarm instance ${cfg.instance} is up (gateway ${ports?.gateway ?? "?"}, web ${ports?.web ?? "?"}, agent ${ports?.agentServer ?? "?"}).\n`);
          await perfMark(cfg, "IS-UP", startedAt, `loopTotal=${Date.now() - loopStartedAt}ms probe#${attempt}`);
          await diag(cfg, `up: attempt #${attempt} gateway=${ports?.gateway ?? "?"} web=${ports?.web ?? "?"} agent=${ports?.agentServer ?? "?"} (tcp+http, no python status)`);
          return;
        }
        await diag(cfg, `probe #${attempt}: ports answered but web HTTP check failed; continuing`);
      } else {
        const elapsedSec = Math.round((Date.now() - loopStartedAt) / 1000);
        if (Date.now() - lastProgressAt >= PROBE_PROGRESS_MS) {
          lastProgressAt = Date.now();
          process.stderr.write(`JiuwenSwarm: still starting (${elapsedSec}s elapsed, probe #${attempt})...\n`);
          await diag(cfg, `probe #${attempt}: gateway ${ports?.gateway ?? "?"} not listening after ${elapsedSec}s`);
        }
      }
      await delay(probeIntervalMs(loopStartedAt));
    }
    // (review follow-up) one bounded --status read at the deadline, not per
    // round: inside the loop the TCP probes are authoritative while the
    // .env ports match the running instance (the normal case), but a stale
    // .env / hand-edited .env / squatter turns the probes blind. A single
    // status reading at failure time says which one it was (real ports vs
    // probed ports vs nothing running) without taxing normal starts.
    let deadlineStatus = "";
    try {
      const status = await instanceStatus(cfg);
      const sp = status?.ports ?? {};
      if (sp.gateway || sp.web || sp.agent_server) {
        deadlineStatus = `; deadline status: gateway=${sp.gateway ?? "?"} web=${sp.web ?? "?"} agent=${sp.agent_server ?? "?"}` +
          ` (probed .env ports: gateway=${ports?.gateway ?? "?"} web=${ports?.web ?? "?"} agent=${ports?.agentServer ?? "?"} — mismatch means a stale .env or a squatter)`;
      } else {
        deadlineStatus = `; deadline status: ${status?.running ? "running" : "not running"} (no ports reported)`;
      }
    } catch {
      deadlineStatus = "; deadline status: unavailable (instance not reporting)";
    }
    throw new Error(
      `JiuwenSwarm did not come up within ${PROBE_DEADLINE_MS / 1000}s (probes: ${attempt})` +
      deadlineStatus +
      `; diagnostics: ${startupDiagPath(cfg)}; instance log: ${cfg.logFile}`,
    );
  } finally {
    await perfMark(cfg, "cmdStart-exit", startedAt);
    await diag(cfg, `──── start end: total=${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  }
}

export async function cmdStop(cfg = jwConfig()) {
  if (!jwInstalled(cfg)) return;
  const entry = jwEntry(cfg, "jiuwenswarm-start");
  await run(entry.exe, [...entry.args, "--stop", cfg.instance], {
    env: { JIUWENSWARM_DATA_DIR: cfg.dataDir, ...(cfg.home ? { JIUWENSWARM_HOME: cfg.home } : {}) },
  }).catch(() => {});
}

/** [mac-desktop] W20 —— 同步形态停 jw（信号处理器安全版 cmdStop）。
 * start-stack 的 cleanup() 在 SIGTERM/SIGINT/exit 处理器里跑：那里只能用
 * 同步原语——async cmdStop 的 execFile 回调永远等不到（cleanup 后立刻
 * process.exit）。jw 由 spawnDetached 起独立进程组（不在 start-stack 的
 * children[] 册上），app 退出时若不显式停它，darwin 上整组 4 进程成孤儿
 * （实测）；win32 同漏（detached:false 但 unref 后同样脱离名册）。走 jw
 * 官方 --stop（与 cmdStop 同一条命令），spawnSync 有界等待防挂死。 */
export function stopDetachedSync(cfg = jwConfig()) {
  if (!jwInstalled(cfg)) return;
  const entry = jwEntry(cfg, "jiuwenswarm-start");
  try {
    spawnSync(entry.exe, [...entry.args, "--stop", cfg.instance], {
      cwd: cfg.root,
      env: { ...process.env, JIUWENSWARM_DATA_DIR: cfg.dataDir, ...(cfg.home ? { JIUWENSWARM_HOME: cfg.home } : {}) },
      windowsHide: true,
      timeout: 15_000,
    });
  } catch { /* best-effort: an unresponsive jw must not wedge the stop chain */ }
}

/** env: the exports the adapter needs (start-stack consumes them directly). */
export async function jwEnv(cfg = jwConfig()) {
  if (!jwInstalled(cfg)) {
    throw new Error("Not installed; run: node scripts/jiuwenswarm.mjs setup");
  }
  const status = await instanceStatus(cfg);
  if (!status.ports.gateway || !status.ports.web) {
    throw new Error("Could not read the instance ports.");
  }
  // Chats use the gateway's /tui route; management calls (mcp.*, models.*) /ws.
  return {
    JIUWENSWARM_GATEWAY_URL: `ws://127.0.0.1:${status.ports.gateway}/tui`,
    JIUWENSWARM_MGMT_URL: `ws://127.0.0.1:${status.ports.web}/ws`,
  };
}

async function main() {
  const cfg = jwConfig();
  switch (process.argv[2]) {
    case "setup": await cmdSetup(cfg); break;
    case "start": await cmdStart(cfg); break;
    case "stop": await cmdStop(cfg); break;
    case "status": {
      if (!jwInstalled(cfg)) { console.log("not installed"); process.exitCode = 1; break; }
      const status = await instanceStatus(cfg);
      process.stdout.write(status.raw);
      if (await isUp(cfg)) console.log("gateway: reachable");
      else { console.log("gateway: not reachable"); process.exitCode = 1; }
      break;
    }
    case "env": {
      const env = await jwEnv(cfg);
      console.log(`export JIUWENSWARM_GATEWAY_URL=${env.JIUWENSWARM_GATEWAY_URL}`);
      console.log(`export JIUWENSWARM_MGMT_URL=${env.JIUWENSWARM_MGMT_URL}`);
      break;
    }
    default:
      process.stderr.write([
        "Usage: node scripts/jiuwenswarm.mjs <setup|start|stop|status|env>",
        "",
        "Cross-platform (Windows/macOS/Linux) equivalent of scripts/jiuwenswarm.sh.",
        "Env: JIUWENSWARM_TAG / JIUWENSWARM_GIT_URL / JIUWENSWARM_ROOT / JIUWENSWARM_SRC /",
        "     JIUWENSWARM_INSTANCE / JIUWENSWARM_HOME / SCIENCE_AGENT_PYPI_INDEX / UV_HTTP_TIMEOUT",
        "",
      ].join("\n"));
      if (process.argv[2] && !["-h", "--help", "help"].includes(process.argv[2])) process.exitCode = 2;
  }
}

const invokedAsCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
