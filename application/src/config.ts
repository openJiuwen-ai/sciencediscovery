// sd-shell configuration resolution. Pure functions only — everything here is
// unit-tested without Electron.
import { join, posix, win32 } from "node:path";
import { CURRENT_SHELL_PLATFORM } from "./shell-platform.ts";

/** Where the shell looks for the SD backend checkout.
 *  Packaged layout: <resources>/backend (app.isPackaged); dev: sibling
 *  checkout of the shell project, overridable via SD_SHELL_REPO. */
export function resolveRepoRoot(
  env: NodeJS.ProcessEnv,
  shellDir: string,
  packagedRoot?: string | null,
): string {
  if (env.SD_SHELL_REPO) return env.SD_SHELL_REPO;
  if (packagedRoot) return join(packagedRoot, "backend");
  return join(shellDir, "..", "sciencediscovery");
}

/** Data dir: explicit env wins; otherwise the SD default (user profile).
 *  darwin: HOME/.sciencediscovery (the wizard default is the full
 *  ~/Library/Application Support path — this is only the dev/legacy fallback
 *  for runs without wizard state, and it matches the dev-stack convention
 *  on POSIX). The join follows the TARGET platform's dialect, so an
 *  injected win32 branch produces backslashes on a darwin host and vice
 *  versa — same expectation on every test machine. */
export function resolveDataDir(env: NodeJS.ProcessEnv, platform: "win32" | "darwin" = CURRENT_SHELL_PLATFORM): string {
  if (env.SCIENCE_DISCOVERY_DATA_DIR) return env.SCIENCE_DISCOVERY_DATA_DIR;
  if (platform === "darwin") return posix.join(env.HOME ?? ".", ".sciencediscovery");
  return win32.join(env.USERPROFILE ?? ".", ".sciencediscovery");
}

/** Token file inside the data dir (same layout the stack writes at bootstrap). */
export function tokenFilePath(dataDir: string): string {
  return join(dataDir, "secrets", "auth-token");
}

/**
 * UI base URL the shell loads. Fixed by the stack's adapter: Desktop client on 4310.
 * Overridable for dev against a remote box.
 */
export function uiUrl(env: NodeJS.ProcessEnv): string {
  return (env.SD_SHELL_UI_URL ?? "http://127.0.0.1:4310").replace(/\/+$/, "");
}

/** Match the executor selected by start-stack and the packaged environment. */
export function usesJiuwenAdapter(env: NodeJS.ProcessEnv, packagedBackend?: "jiuwenswarm" | "hyperbot"): boolean {
  const executor = env.SCIENCE_AGENT_EXECUTOR?.trim();
  if (executor === "native") {
    throw new Error("SCIENCE_AGENT_EXECUTOR=native has been removed; SCIENCE_AGENT_EXECUTOR must be jiuwenswarm or hyperbot");
  }
  if (packagedBackend === "hyperbot") return false;
  return (executor || packagedBackend) === "jiuwenswarm";
}

/** Control API health endpoint for the selected backend. */
export function healthUrl(env: NodeJS.ProcessEnv, useAdapter = true): string {
  const fallback = useAdapter ? "http://127.0.0.1:4410/api/health" : `${uiUrl(env)}/api/health`;
  return (env.SD_SHELL_HEALTH_URL ?? fallback).replace(/\/+$/, "");
}

/**
 * Backend stack entry: start-stack.mjs contract. Runs foreground; SIGINT
 * triggers its internal killTree of the whole stack.
 */
export function stackEntry(repoRoot: string): string {
  return join(repoRoot, "scripts", "start-stack.mjs");
}
