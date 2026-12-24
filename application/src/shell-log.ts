// Packaged Windows GUI processes often have a disconnected stdout. A
// console write then throws EPIPE and can abort an updater callback before
// shell.log is written. Dev and mac keep the console mirror.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export const SHELL_LOG_MAX_BYTES = 5 * 1024 * 1024;

export function shouldMirrorShellLogToConsole(platform: NodeJS.Platform, packaged: boolean): boolean {
  return !(packaged && platform === "win32");
}

export function isBrokenConsolePipe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

export function writeConsoleMirror(line: string, write: (text: string) => void = console.log): void {
  try {
    write(`[sd-shell] ${line}`);
  } catch (error) {
    // Only a dead console pipe is ignored. Any other console failure stays visible.
    if (!isBrokenConsolePipe(error)) throw error;
  }
}

export interface ShellLogFs {
  mkdirSync: typeof mkdirSync;
  existsSync: typeof existsSync;
  statSync: typeof statSync;
  renameSync: typeof renameSync;
  appendFileSync: typeof appendFileSync;
}

export function createShellLog(options: {
  dir: () => string;
  fs?: ShellLogFs;
  now?: () => Date;
}): { ensure: () => string | null; write: (line: string) => void } {
  let file: string | null = null;
  const fs = options.fs ?? { mkdirSync, existsSync, statSync, renameSync, appendFileSync };
  const now = options.now ?? (() => new Date());
  const ensure = (): string | null => {
    if (file) return file;
    try {
      const dir = options.dir();
      fs.mkdirSync(dir, { recursive: true });
      const next = join(dir, "shell.log");
      if (fs.existsSync(next) && fs.statSync(next).size > SHELL_LOG_MAX_BYTES) {
        fs.renameSync(next, join(dir, "shell.log.1"));
      }
      file = next;
    } catch {
      file = null; // logging must never break the app
    }
    return file;
  };
  const write = (line: string): void => {
    try {
      const path = ensure();
      if (path) fs.appendFileSync(path, `${now().toISOString()} ${line}\n`, "utf8");
    } catch { /* console already got it, or packaged Windows has no console */ }
  };
  return { ensure, write };
}

/** electron-updater defaults to console. On packaged Windows that console
 *  can be a closed pipe, and those library lines must not be copied to disk. */
export const silentUpdaterLogger: Record<"info" | "warn" | "error" | "debug", (...args: unknown[]) => void> = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};
