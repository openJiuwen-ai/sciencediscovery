// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/**
 * OBS release.yaml updater for the Electron shell (Option A).
 *
 * Replaces electron-updater's semver-only feed with the product's own rules:
 *   - release channel compares x.y.z (正式版)
 *   - daily channel compares build date YYYYMMDD (开发版)
 * The object deliberately has the same event surface setupAutoUpdate()
 * consumes (update-available, update-not-available, download-progress,
 * update-downloaded) so the existing card, drain gate and settings row stay
 * unchanged; only the source of truth and the download/install bytes differ.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DEFAULT_RELEASE_MANIFEST_URL,
  DEFAULT_UPDATE_CHANNEL,
  ReleaseUpdateError,
  UPDATE_ERROR_CODES,
  isUpdateChannel,
  parseReleaseManifest,
  selectReleaseUpdate,
  type LocalReleaseIdentity,
  type ReleaseManifest,
  type ReleaseUpdateInfo,
  type UpdateChannel,
} from "./release-manifest.ts";
import type { CheckStep } from "./updater.ts";

const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Electron patches `node:fs` so paths ending in `.asar` behave like directories.
 * That patch makes `rmSync(<bundle containing app.asar>, { recursive: true })`
 * recurse into app.asar and end in rmdirSync(app.asar), which fails with ENOTDIR
 * (the on-disk asar is a regular file). Electron's `original-fs` bypasses the
 * asar patch. Plain Node (unit tests) has no `original-fs`; its fs is already
 * unpatched, so fall back to `node:fs` there.
 */
function loadBundleFs(): typeof nodeFs {
  try {
    const requireFromApp = createRequire(process.execPath);
    return requireFromApp("original-fs") as typeof nodeFs;
  } catch {
    return nodeFs;
  }
}

const bundleFs = loadBundleFs();

/**
 * Best-effort removal of an app bundle that may contain `app.asar`. Never
 * throws: callers decide whether a failed cleanup must block or only log.
 * Returns false when the path could not be removed.
 */
export function removeAppBundleTree(path: string, log: (line: string) => void): boolean {
  try {
    bundleFs.rmSync(path, { recursive: true, force: true });
    return true;
  } catch (error) {
    log(`update: could not remove ${path}: ${String(error)}`);
    return false;
  }
}

/** Async variant for startup recovery so deleting a large old bundle cannot
 *  block the main process before the first window paints. */
export async function removeAppBundleTreeAsync(path: string, log: (line: string) => void): Promise<boolean> {
  try {
    await bundleFs.promises.rm(path, { recursive: true, force: true });
    return true;
  } catch (error) {
    log(`update: could not remove ${path}: ${String(error)}`);
    return false;
  }
}

export interface InstallContext {
  downloadedPath: string;
  update: ReleaseUpdateInfo;
  platform: NodeJS.Platform;
  execPath: string;
  log: (line: string) => void;
  quitApp: () => void;
  /** macOS: clear the in-flight install marker once the bundle swap succeeded. */
  clearInstallMarker?: () => boolean;
}

export interface ReleaseUpdaterOptions {
  /** Defaults to the production OBS manifest URL. */
  manifestUrl?: string;
  /** Read the persisted user channel; anything invalid falls back to release. */
  channel: () => UpdateChannel;
  /** Read installed resources/version.json. Should return {} when unreadable. */
  readIdentity: () => LocalReleaseIdentity;
  /** app.getVersion(), used only when version.json has no appVersion. */
  appVersion: () => string;
  platform?: NodeJS.Platform;
  arch?: string;
  userDataDir: string;
  log: (line: string) => void;
  /** Electron main passes net.fetch; tests pass a fake. */
  fetch?: typeof fetch;
  now?: () => Date;
  quitApp: () => void;
  /** process.execPath; injectable for tests. */
  execPath?: string;
  /** macOS: clear the in-flight install marker once the bundle swap succeeded. */
  clearInstallMarker?: () => boolean;
  /** Injection point for macOS/Windows installer tests. */
  install?: (context: InstallContext) => void;
}

export interface ReleaseUpdaterLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } }>;
  downloadUpdate(): Promise<void>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  onCheckStep?: (step: CheckStep) => void;
}

/** Read the installed payload manifest without throwing; missing fields are undefined. */
export function parseVersionJson(text: string | null | undefined): LocalReleaseIdentity {
  if (typeof text !== "string" || text.trim() === "") return {};
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    return {
      ...(typeof raw.appVersion === "string" ? { appVersion: raw.appVersion } : {}),
      ...(typeof raw.repoCommit === "string" ? { repoCommit: raw.repoCommit } : {}),
      ...(typeof raw.builtAt === "string" ? { builtAt: raw.builtAt } : {}),
      ...(typeof raw.platform === "string" ? { platform: raw.platform } : {}),
    };
  } catch {
    return {};
  }
}

export function updateCachePath(userDataDir: string, fileName: string): string {
  const safeName = basename(fileName);
  if (safeName !== fileName || safeName === "" || safeName === "." || safeName === "..") {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `unsafe update file name '${fileName}'`);
  }
  return join(userDataDir, "updates", safeName);
}

function fetchFailure(error: unknown, what: string): ReleaseUpdateError {
  if (error instanceof ReleaseUpdateError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new ReleaseUpdateError(UPDATE_ERROR_CODES.timeout, `${what} timed out`);
  }
  return new ReleaseUpdateError(UPDATE_ERROR_CODES.network, `${what} failed: ${error instanceof Error ? error.message : String(error)}`);
}

function httpFailure(status: number, what: string): ReleaseUpdateError {
  if (status === 404 || status === 403) {
    return new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestNotFound, `${what} answered HTTP ${status}`);
  }
  if (status >= 500) {
    return new ReleaseUpdateError(UPDATE_ERROR_CODES.network, `${what} answered HTTP ${status}`);
  }
  return new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestNotFound, `${what} answered HTTP ${status}`);
}

export function createReleaseUpdater(options: ReleaseUpdaterOptions): ReleaseUpdaterLike {
  const manifestUrl = options.manifestUrl ?? DEFAULT_RELEASE_MANIFEST_URL;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const execPath = options.execPath ?? process.execPath;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let pending: ReleaseUpdateInfo | null = null;
  let downloadedPath: string | null = null;

  const updater: ReleaseUpdaterLike = {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(listener);
      return updater;
    },
    async checkForUpdates() {
      const channel = options.channel();
      emit("check-step", "fetch-manifest");
      updater.onCheckStep?.("fetch-manifest");
      let response: Response;
      try {
        response = await fetchImpl(manifestUrl, {
          headers: { Accept: "application/yaml, text/yaml, text/plain", "Cache-Control": "no-cache", Pragma: "no-cache" },
          signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw fetchFailure(error, "update manifest request");
      }
      if (!response.ok) throw httpFailure(response.status, "update manifest request");
      let manifest: ReleaseManifest;
      try {
        manifest = parseReleaseManifest(await response.text());
      } catch (error) {
        if (error instanceof ReleaseUpdateError) throw error;
        throw new ReleaseUpdateError(UPDATE_ERROR_CODES.manifestInvalid, `update manifest could not be parsed: ${String(error)}`);
      }
      const identity = options.readIdentity();
      const selection = selectReleaseUpdate(manifest, {
        channel: isUpdateChannel(channel) ? channel : DEFAULT_UPDATE_CHANNEL,
        platform,
        arch,
        local: identity,
        manifestUrl,
        appVersionFallback: options.appVersion(),
      });
      pending = selection.available ? selection : null;
      downloadedPath = null;
      options.log(`update check (${selection.channel}): remote ${selection.version}; ${selection.available ? "update available" : "up to date"}`);
      if (selection.available) {
        emit("update-available", { version: selection.version, channel: selection.channel });
      } else {
        emit("update-not-available", { version: selection.version, channel: selection.channel });
      }
      return { isUpdateAvailable: selection.available, updateInfo: { version: selection.version } };
    },
    async downloadUpdate() {
      if (pending === null) {
        throw new ReleaseUpdateError(UPDATE_ERROR_CODES.packageMissing, "no update is currently offered");
      }
      const target = pending;
      const finalPath = updateCachePath(options.userDataDir, target.package.file);
      const cacheDir = dirname(finalPath);
      mkdirSync(cacheDir, { recursive: true });
      const partialPath = `${finalPath}.part-${process.pid}-${Date.now()}`;
      let response: Response;
      try {
        response = await fetchImpl(target.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      } catch (error) {
        throw fetchFailure(error, "update download");
      }
      if (!response.ok) {
        if (response.status === 404 || response.status === 403) {
          throw new ReleaseUpdateError(UPDATE_ERROR_CODES.packageMissing, `update package answered HTTP ${response.status}`);
        }
        throw new ReleaseUpdateError(UPDATE_ERROR_CODES.network, `update package answered HTTP ${response.status}`);
      }
      if (response.body === null) {
        throw new ReleaseUpdateError(UPDATE_ERROR_CODES.network, "update package response had no body");
      }
      const total = Number(response.headers.get("content-length"));
      const totalBytes = Number.isFinite(total) && total > 0 ? total : null;
      const hash = createHash("sha256");
      let received = 0;
      let lastProgress = 0;
      let lastEmitAt = 0;
      const progress = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          hash.update(chunk);
          received += chunk.length;
          const percent = totalBytes === null ? null : Math.min(100, (received / totalBytes) * 100);
          const now = Date.now();
          if ((percent === null || percent - lastProgress >= 1 || now - lastEmitAt >= 500) && (now - lastEmitAt >= 200 || percent === 100)) {
            if (percent !== null) lastProgress = percent;
            lastEmitAt = now;
            emit("download-progress", { percent, transferred: received, total: totalBytes });
          }
          callback(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(response.body as never), progress, createWriteStream(partialPath));
      } catch (error) {
        rmSync(partialPath, { force: true });
        throw fetchFailure(error, "update download");
      }
      const actual = hash.digest("hex");
      if (actual !== target.package.sha256) {
        rmSync(partialPath, { force: true });
        throw new ReleaseUpdateError(UPDATE_ERROR_CODES.checksumMismatch, `update package sha256 mismatch: expected ${target.package.sha256}, got ${actual}`);
      }
      rmSync(finalPath, { force: true });
      renameSync(partialPath, finalPath);
      downloadedPath = finalPath;
      emit("download-progress", { percent: 100, transferred: received, total: totalBytes ?? received });
      emit("update-downloaded", { version: target.version, channel: target.channel, path: finalPath });
    },
    quitAndInstall() {
      if (pending === null || downloadedPath === null || !existsSync(downloadedPath)) {
        throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, "no downloaded update to install");
      }
      const context: InstallContext = {
        downloadedPath,
        update: pending,
        platform,
        execPath,
        log: options.log,
        quitApp: options.quitApp,
        clearInstallMarker: options.clearInstallMarker,
      };
      if (options.install) { options.install(context); return; }
      installDownloadedUpdate(context);
    },
  };

  function emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      try { listener(...args); } catch (error) { options.log(`update listener error (${event}): ${String(error)}`); }
    }
  }

  return updater;
}

/** Install the verified package for the current OS. Throws on failure; sync on purpose. */
export function installDownloadedUpdate(context: InstallContext): void {
  if (context.platform === "win32") { installWindows(context); return; }
  if (context.platform === "darwin") { installMac(context); return; }
  throw new ReleaseUpdateError(UPDATE_ERROR_CODES.platformUnsupported, `no in-app installer for platform ${context.platform}; use the platform updater`);
}

function installWindows(context: InstallContext): void {
  if (!existsSync(context.downloadedPath)) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, "downloaded installer is missing");
  }
  // Same flags electron-updater passes: skip the wizard pages, keep the
  // existing install root, and launch the app again after installing. The
  // NSIS patch in build/installer.nsh implements --updated/--force-run.
  context.log(`update: launching installer ${context.downloadedPath} --updated --force-run`);
  const child = spawn(context.downloadedPath, ["--updated", "--force-run"], { detached: true, stdio: "ignore" });
  child.on("error", (error) => context.log(`update: installer spawn failed: ${String(error)}`));
  child.unref();
  context.quitApp();
}

function runOrThrow(command: string, args: string[], what: string): void {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error !== undefined) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `${what} could not run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ""}`.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "";
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `${what} failed${detail ? `: ${detail}` : ` (exit ${result.status})`}`);
  }
}

/**
 * The .app bundle that owns a macOS shell executable.
 *
 * A packaged Electron executable lives at `<Name>.app/Contents/MacOS/<exe>`;
 * resolving two levels above its directory yields `<Name>.app`. Three levels
 * would resolve to the Applications directory itself, which is not an .app
 * and made every macOS update fail at the bundle check.
 */
export function macAppBundlePath(execPath: string): string {
  return resolve(dirname(execPath), "../..");
}

/**
 * Names beside the running app that an earlier macOS swap left behind:
 * `<Name>.app.old-<pid>` (moved old bundle) and `<Name>.app.update-<pid>`
 * (staged new bundle). Pure so the startup sweep is testable without Electron.
 */
export function staleMacUpdateBundleNames(appName: string, entries: readonly string[]): string[] {
  const prefix = `${appName}.`;
  return entries.filter((name) => name.startsWith(prefix) && /^(old|update)-\d+$/.test(name.slice(prefix.length)));
}

/**
 * On macOS startup, sweep old/new bundles a crashed or aborted swap left in
 * the Applications directory. Best-effort: a cleanup failure is logged and
 * never blocks startup. Uses original-fs via removeAppBundleTree because the
 * leftovers still contain app.asar, which patched fs.rmSync cannot remove.
 * Returns the number of stale bundles removed.
 */
export async function cleanupStaleMacUpdateBundles(execPath: string, log: (line: string) => void): Promise<number> {
  const targetApp = macAppBundlePath(execPath);
  if (!targetApp.endsWith(".app")) return 0;
  const parent = dirname(targetApp);
  const appName = basename(targetApp);
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch (error) {
    log(`update: startup cleanup could not list ${parent}: ${String(error)}`);
    return 0;
  }
  let removed = 0;
  for (const name of staleMacUpdateBundleNames(appName, entries)) {
    const stalePath = join(parent, name);
    if (await removeAppBundleTreeAsync(stalePath, log)) {
      removed += 1;
      log(`update: removed stale update bundle ${stalePath}`);
    }
  }
  return removed;
}

function installMac(context: InstallContext): void {
  const targetApp = macAppBundlePath(context.execPath);
  if (!targetApp.endsWith(".app")) {
    throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `running executable is not inside an .app bundle: ${context.execPath}`);
  }
  const mountDir = mkdtempSync(join(tmpdir(), "sd-update-mount-"));
  const stageApp = `${targetApp}.update-${process.pid}`;
  const backupApp = `${targetApp}.old-${process.pid}`;
  let mounted = false;
  try {
    runOrThrow("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountDir, context.downloadedPath], "mount update DMG");
    mounted = true;
    const candidates = readdirSync(mountDir).filter((name) => name.endsWith(".app"));
    if (candidates.length !== 1) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `update DMG must contain one .app bundle, found ${candidates.length}`);
    }
    const sourceApp = join(mountDir, candidates[0]!);
    // ditto merges into an existing destination. If the stale staging bundle
    // cannot be cleared, abort before ditto instead of risk mixing old files
    // into the bundle that will replace the running app.
    if (!removeAppBundleTree(stageApp, context.log)) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `could not clear stale staging bundle ${stageApp}; refusing to stage over it`);
    }
    runOrThrow("ditto", [sourceApp, stageApp], "stage update app");
    // Same reasoning before moving the running app: a stale backup that cannot
    // be cleared would break the swap, so fail clearly before touching targetApp.
    if (!removeAppBundleTree(backupApp, context.log)) {
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `could not clear stale backup bundle ${backupApp}; refusing to replace the running app`);
    }
    try {
      renameSync(targetApp, backupApp);
      renameSync(stageApp, targetApp);
    } catch (error) {
      if (existsSync(backupApp) && !existsSync(targetApp)) {
        try { renameSync(backupApp, targetApp); } catch { /* keep the original error */ }
      }
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `could not replace ${targetApp}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Both renames succeeded: the new bundle is in place. Clear the in-flight
    // marker before relaunching so a same-version rebuild (daily) or even a
    // reinstall of the identical build does not look like an unfinished swap
    // to the new process. Best-effort: app/build identity checks remain the
    // fallback on the next launch if clearing fails.
    if (context.clearInstallMarker) {
      let cleared = false;
      let clearError: unknown = null;
      try {
        cleared = context.clearInstallMarker() === true;
      } catch (error) {
        clearError = error;
      }
      if (cleared) {
        context.log("update: install marker cleared after swap (completed)");
      } else {
        context.log(clearError !== null
          ? `update: install marker clear after swap failed: ${String(clearError)}`
          : "update: install marker clear after swap failed; next launch falls back to build identity");
      }
    } else {
      context.log("update: install marker clear skipped after swap (no marker hook)");
    }
    // The swap is complete. Removing the old bundle is best-effort cleanup:
    // a leftover .old-<pid> must not stop the new app from relaunching (the
    // startup sweep retries it next launch). Previously this rmSync ran
    // through Electron's asar-patched fs, treated app.asar as a directory and
    // threw ENOTDIR after the swap, leaving the app running without a relaunch.
    if (!removeAppBundleTree(backupApp, context.log)) {
      context.log(`update: old app backup left at ${backupApp}; startup cleanup will retry`);
    }
    context.log(`update: replaced ${targetApp} and relaunching`);
    runOrThrow("open", ["-n", targetApp], "relaunch updated app");
    context.quitApp();
  } finally {
    if (mounted) {
      const detach = spawnSync("hdiutil", ["detach", mountDir, "-quiet"], { encoding: "utf8" });
      if (detach.status !== 0) context.log(`update: hdiutil detach warning: ${(detach.stderr ?? "").trim()}`);
    }
    // Never let cleanup in finally mask the original install error.
    removeAppBundleTree(mountDir, context.log);
    if (!removeAppBundleTree(stageApp, context.log)) {
      context.log(`update: staging bundle left at ${stageApp}; startup cleanup will retry`);
    }
  }
}

export { DEFAULT_RELEASE_MANIFEST_URL };
