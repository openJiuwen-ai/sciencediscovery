// macOS GUI PATH enrichment for Electron `.app` launches from Finder/Dock.
//
// Packaged macOS apps launched by launchd inherit a minimal PATH
// (/usr/bin:/bin:/usr/sbin:/sbin) that omits Homebrew, /etc/paths.d/* (e.g.
// TeX Live), and user-space toolchains (~/.local/bin, ~/.cargo/bin, nvm, mise,
// pyenv). This module builds a guaranteed deterministic floor from /etc/paths,
// /etc/paths.d/*, and Homebrew prefixes, and optionally appends entries from
// a bounded POSIX login-shell probe when launched without a terminal.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, accessSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, posix } from "node:path";

export const MACOS_CORE_SYSTEM_PATHS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;
export const MACOS_HOMEBREW_PATHS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
] as const;

const MACOS_PATHS_FILE = "/etc/paths";
const MACOS_PATHS_DIR = "/etc/paths.d";
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const POSIX_SHELL_NAMES = new Set(["bash", "dash", "ksh", "mksh", "sh", "zsh"]);

export interface MacosPathDeps {
  platform?: NodeJS.Platform;
  readFile?: (filePath: string) => string | undefined;
  readDir?: (dirPath: string) => readonly string[];
  isDirectory?: (dirPath: string) => boolean;
  isExecutable?: (filePath: string) => boolean;
  probeLoginShell?: (shellPath: string, startMarker: string, endMarker: string, timeoutMs: number) => Promise<string | undefined>;
  timeoutMs?: number;
}

function defaultReadFile(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function defaultReadDir(dirPath: string): readonly string[] {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function defaultIsDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultProbeLoginShell(
  shellPath: string,
  startMarker: string,
  endMarker: string,
  timeoutMs: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const command = `printf '%s%s%s\\n' '${startMarker}' "$PATH" '${endMarker}'`;
    execFile(
      shellPath,
      ["-ilc", command],
      {
        encoding: "utf8",
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
        // Guard against interactive prompts or recursive shell hooks.
        env: { ...process.env, SD_PROBING_LOGIN_PATH: "1" },
      },
      (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        resolve(typeof stdout === "string" ? stdout : undefined);
      },
    );
  });
}

/** Parse a `/etc/paths`-style file into clean, absolute directory entries. */
export function parsePathsFile(contents: string): string[] {
  const entries: string[] = [];
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith("/")) continue;
    if (line.includes(":") || /[\0-\x1f\x7f]/u.test(line)) continue;
    entries.push(posix.resolve(line));
  }
  return entries;
}

/** Extract text wrapped between unique sentinel markers (survives noisy rc files). */
export function extractSentinelValue(
  output: string,
  startMarker: string,
  endMarker: string,
): string | undefined {
  const start = output.lastIndexOf(startMarker);
  if (start < 0) return undefined;
  const valueStart = start + startMarker.length;
  const end = output.indexOf(endMarker, valueStart);
  if (end < 0) return undefined;
  return output.slice(valueStart, end);
}

/** Deduplicate and join PATH entries while preserving first-seen order. */
export function mergePathEntries(
  existing: string | undefined,
  extra: readonly string[],
  sep = ":",
): string {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of [...(existing ?? "").split(sep), ...extra]) {
    const entry = raw.trim();
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result.join(sep);
}

/** Pick a POSIX-compatible login shell to probe `$PATH` safely on macOS. */
export function selectProbeShell(
  envShell: string | undefined,
  isExecutable: (filePath: string) => boolean = defaultIsExecutable,
): string | undefined {
  const candidates: string[] = [];
  if (envShell && envShell.startsWith("/") && POSIX_SHELL_NAMES.has(basename(envShell))) {
    candidates.push(envShell);
  }
  candidates.push("/bin/zsh", "/bin/bash");
  return candidates.find((candidate) => isExecutable(candidate));
}

/** Read macOS `/etc/paths`, `/etc/paths.d/*`, and Homebrew fallback directories. */
export function readMacosSystemPaths(deps: MacosPathDeps = {}): string[] {
  const readFile = deps.readFile ?? defaultReadFile;
  const readDir = deps.readDir ?? defaultReadDir;
  const isDirectory = deps.isDirectory ?? defaultIsDirectory;

  const candidates: string[] = [...MACOS_CORE_SYSTEM_PATHS];
  const mainPaths = readFile(MACOS_PATHS_FILE);
  if (mainPaths !== undefined) candidates.push(...parsePathsFile(mainPaths));

  const dropIns = [...readDir(MACOS_PATHS_DIR)]
    .filter((name) => name && !name.startsWith("."))
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const name of dropIns) {
    const content = readFile(posix.join(MACOS_PATHS_DIR, name));
    if (content !== undefined) candidates.push(...parsePathsFile(content));
  }
  candidates.push(...MACOS_HOMEBREW_PATHS);

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    if (!isDirectory(candidate)) continue;
    seen.add(candidate);
    existing.push(candidate);
  }
  return existing;
}

let cachedGuiPath: string | undefined;

/**
 * Resolve the enriched macOS `PATH` for the spawned backend stack.
 *
 * - On non-macOS platforms, returns `undefined` (caller leaves `PATH` untouched).
 * - Always merges the deterministic `/etc/paths`, `/etc/paths.d/*`, and
 *   Homebrew floor after existing `env.PATH` entries.
 * - When launched without `TERM` (Finder/Dock/Spotlight/`open -a`), runs a
 *   bounded POSIX login-shell probe once per process and appends any existing
 *   absolute directories it discovers (e.g. `~/.local/bin`, `~/.cargo/bin`,
 *   `nvm`, `mise`, `pyenv`).
 */
export async function resolveMacosGuiPath(
  env: NodeJS.ProcessEnv = process.env,
  deps: MacosPathDeps = {},
): Promise<string | undefined> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") return undefined;

  const isDefaultCall = env === process.env && Object.keys(deps).length === 0;
  if (isDefaultCall && cachedGuiPath !== undefined) return cachedGuiPath;

  const isDirectory = deps.isDirectory ?? defaultIsDirectory;
  const isExecutable = deps.isExecutable ?? defaultIsExecutable;
  const probe = deps.probeLoginShell ?? defaultProbeLoginShell;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  const floorEntries = readMacosSystemPaths(deps);
  const probedEntries: string[] = [];
  if (!env.TERM && env.SD_PROBING_LOGIN_PATH !== "1") {
    const shellPath = selectProbeShell(env.SHELL, isExecutable);
    if (shellPath) {
      const nonce = randomBytes(8).toString("hex");
      const startMarker = `__SD_PATH_START_${nonce}__`;
      const endMarker = `__SD_PATH_END_${nonce}__`;
      const output = await probe(shellPath, startMarker, endMarker, timeoutMs);
      const rawPath = output !== undefined ? extractSentinelValue(output, startMarker, endMarker) : undefined;
      if (rawPath !== undefined) {
        for (const rawEntry of rawPath.split(":")) {
          const entry = rawEntry.trim();
          if (!entry.startsWith("/") || /[\0-\x1f\x7f]/u.test(entry)) continue;
          const normalized = posix.resolve(entry);
          if (isDirectory(normalized)) probedEntries.push(normalized);
        }
      }
    }
  }

  const resolved = mergePathEntries(env.PATH, [...probedEntries, ...floorEntries]);
  if (isDefaultCall) cachedGuiPath = resolved;
  return resolved;
}
