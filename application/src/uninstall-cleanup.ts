import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, resolve, sep } from "node:path";

/**
 * Post-exit cleanup for the macOS uninstall/deep-clean flow.
 *
 * Electron writes Preferences, Cache and window-state.json back into userData
 * while app.quit() shuts the shell down. Deleting userData before app.quit()
 * therefore leaves a freshly recreated state directory behind. The shell
 * launches this detached helper before quitting; the helper waits for the
 * shell PID to disappear, then removes userData (retrying and confirming it
 * stays gone). If the final removal still fails, the helper shows a native
 * macOS dialog so the user does not falsely believe everything was removed.
 */

export interface CleanupConfig {
  userDataDir: string;
  home: string;
  shellPid: number;
  waitTimeoutMs: number;
  settleMs: number;
  retryAttempts: number;
  retryIntervalMs: number;
}

export interface CleanupDeps {
  isAlive: (pid: number) => boolean;
  existsSync: (path: string) => boolean;
  removeSync: (path: string) => void;
  sleep: (ms: number) => Promise<void>;
  notify: (message: string) => void;
}

export interface CleanupOutcome {
  removed: boolean;
  reason?: "shell-alive" | "still-present";
  error?: string;
}

/**
 * Guard the destructive target: absolute, non-empty, never the filesystem
 * root, never the user's home directory and never an ancestor of home.
 */
export function isSafeUserDataDir(userDataDir: string | null | undefined, home: string): boolean {
  if (typeof userDataDir !== "string" || userDataDir.trim() === "") return false;
  if (!isAbsolute(userDataDir)) return false;
  const target = resolve(userDataDir);
  if (target === resolve(sep)) return false;
  if (typeof home === "string" && home.trim() !== "") {
    const homePath = resolve(home);
    if (target === homePath) return false;
    if (homePath.startsWith(target.endsWith(sep) ? target : target + sep)) return false;
  }
  return true;
}

/**
 * Wait for the shell process to exit, then delete userData with retries and a
 * quiet confirmation check. Kept self-contained (no module imports/closure
 * references) because its source is embedded into the detached helper script.
 */
export async function cleanupUserDataAfterExit(
  config: CleanupConfig,
  deps: CleanupDeps,
): Promise<CleanupOutcome> {
  const userDataDir = config.userDataDir;
  const shellPid = config.shellPid;
  const waitTimeoutMs = config.waitTimeoutMs >= 0 ? config.waitTimeoutMs : 30_000;
  const settleMs = config.settleMs >= 0 ? config.settleMs : 100;
  const retryAttempts = config.retryAttempts > 0 ? config.retryAttempts : 30;
  const retryIntervalMs = config.retryIntervalMs > 0 ? config.retryIntervalMs : 100;
  const failureMessage = (detail: string): string =>
    `未能删除用户数据目录：\n${userDataDir}\n\n${detail}\n请手动删除该目录，或重新执行「卸载与数据清理」。`;

  const waitDeadline = Date.now() + waitTimeoutMs;
  while (deps.isAlive(shellPid)) {
    if (Date.now() >= waitDeadline) {
      const detail = `等待应用退出超时（进程 ${shellPid} 仍在运行）`;
      deps.notify(failureMessage(detail));
      return { removed: false, reason: "shell-alive", error: detail };
    }
    await deps.sleep(50);
  }

  if (settleMs > 0) await deps.sleep(settleMs);

  let lastError = "";
  for (let attempt = 0; attempt < retryAttempts; attempt += 1) {
    try {
      if (deps.existsSync(userDataDir)) deps.removeSync(userDataDir);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    // Quiet confirmation: a full interval after removal, re-check the path is
    // still absent so a late Electron writer cannot silently resurrect it.
    await deps.sleep(retryIntervalMs);
    if (!deps.existsSync(userDataDir)) return { removed: true };
  }

  const detail = lastError ? `删除失败：${lastError}` : "目录在删除后仍然存在";
  deps.notify(failureMessage(detail));
  return { removed: false, reason: "still-present", error: detail };
}

function buildHelperScript(): string {
  const core = cleanupUserDataAfterExit.toString();
  return [
    'const fs = require("node:fs");',
    'const cp = require("node:child_process");',
    'const path = require("node:path");',
    `const cleanupUserDataAfterExit = ${core};`,
    'const config = JSON.parse(process.argv[1] || "{}");',
    'const rawTarget = typeof config.userDataDir === "string" ? config.userDataDir : "";',
    'const rawHome = typeof config.home === "string" ? config.home : "";',
    'const target = rawTarget ? path.resolve(rawTarget) : "";',
    'const home = rawHome ? path.resolve(rawHome) : "";',
    'const safe = Boolean(rawTarget) && path.isAbsolute(rawTarget) && Boolean(target) && target !== path.parse(target).root && (!home || (target !== home && !home.startsWith(target + path.sep)));',
    'if (!safe) process.exit(2);',
    'const deps = {',
    '  isAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error && error.code === "EPERM"); } },',
    '  existsSync: (p) => fs.existsSync(p),',
    '  removeSync: (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),',
    '  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),',
    '  notify: (message) => {',
    '    try {',
    '      cp.execFileSync("/usr/bin/osascript", [',
    '        "-e", "on run argv",',
    '        "-e", `display dialog (item 1 of argv) with title "卸载与数据清理" buttons {"确定"} default button 1 with icon caution`,',
    '        "-e", "end run",',
    '        message,',
    '      ], { stdio: "ignore" });',
    '    } catch { /* osascript unavailable: helper still exits non-zero */ }',
    '  },',
    '};',
    'cleanupUserDataAfterExit(config, deps).then((result) => process.exit(result && result.removed ? 0 : 1), () => process.exit(1));',
  ].join("\n");
}

export interface LaunchCleanupOptions {
  userDataDir: string | null | undefined;
  home: string;
  shellPid?: number;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  waitTimeoutMs?: number;
  settleMs?: number;
  retryAttempts?: number;
  retryIntervalMs?: number;
}

export type LaunchCleanupResult =
  | { ok: true; pid: number }
  | { ok: false; error: string };

/**
 * Spawn the detached cleanup helper. Resolves on the actual `spawn` event so a
 * synchronous or asynchronous spawn failure (bad executable, EACCES) is
 * surfaced to the caller before it decides to quit the shell.
 */
export async function launchUninstallCleanup(options: LaunchCleanupOptions): Promise<LaunchCleanupResult> {
  const userDataDir = options.userDataDir;
  if (typeof userDataDir !== "string" || !isSafeUserDataDir(userDataDir, options.home)) {
    return { ok: false, error: `refusing unsafe userData cleanup target: ${String(userDataDir)}` };
  }
  const config: CleanupConfig = {
    userDataDir,
    home: options.home,
    shellPid: options.shellPid ?? process.pid,
    waitTimeoutMs: options.waitTimeoutMs ?? 30_000,
    settleMs: options.settleMs ?? 100,
    retryAttempts: options.retryAttempts ?? 30,
    retryIntervalMs: options.retryIntervalMs ?? 100,
  };
  const execPath = options.execPath ?? process.execPath;
  const spawnFn = options.spawnFn ?? spawn;
  const script = buildHelperScript();
  return await new Promise<LaunchCleanupResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn(execPath, ["-e", script, JSON.stringify(config)], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...(options.env ?? process.env), ELECTRON_RUN_AS_NODE: "1" },
      });
    } catch (error) {
      resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let settled = false;
    const finish = (result: LaunchCleanupResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("error", (error) => {
      finish({ ok: false, error: error.message });
    });
    child.once("spawn", () => {
      child.unref();
      finish({ ok: true, pid: child.pid ?? 0 });
    });
  });
}
