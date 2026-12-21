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
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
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

export interface InstallContext {
  downloadedPath: string;
  update: ReleaseUpdateInfo;
  platform: NodeJS.Platform;
  execPath: string;
  log: (line: string) => void;
  quitApp: () => void;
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
    rmSync(stageApp, { recursive: true, force: true });
    runOrThrow("ditto", [sourceApp, stageApp], "stage update app");
    rmSync(backupApp, { recursive: true, force: true });
    try {
      renameSync(targetApp, backupApp);
      renameSync(stageApp, targetApp);
    } catch (error) {
      if (existsSync(backupApp) && !existsSync(targetApp)) {
        try { renameSync(backupApp, targetApp); } catch { /* keep the original error */ }
      }
      throw new ReleaseUpdateError(UPDATE_ERROR_CODES.installFailed, `could not replace ${targetApp}: ${error instanceof Error ? error.message : String(error)}`);
    }
    rmSync(backupApp, { recursive: true, force: true });
    context.log(`update: replaced ${targetApp} and relaunching`);
    runOrThrow("open", ["-n", targetApp], "relaunch updated app");
    context.quitApp();
  } finally {
    if (mounted) {
      const detach = spawnSync("hdiutil", ["detach", mountDir, "-quiet"], { encoding: "utf8" });
      if (detach.status !== 0) context.log(`update: hdiutil detach warning: ${(detach.stderr ?? "").trim()}`);
    }
    rmSync(mountDir, { recursive: true, force: true });
    rmSync(stageApp, { recursive: true, force: true });
  }
}

export { DEFAULT_RELEASE_MANIFEST_URL };
