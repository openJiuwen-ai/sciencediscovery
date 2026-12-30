// sd-shell main process — window / stack lifecycle / menu+tray / port epochs
// + system proxy mirroring / first-run wizard (data dir → model config →
// self-check gate). Behaviour decisions: wizard steps (the model key is
// submitted once through the backend API and never persisted by the shell),
// token invisible to the user (401 → token-entry fallback page), and close
// hides to tray (real quit via tray menu — the full running-task
// confirmation drain is out of scope for this feature).
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, safeStorage, screen, session, shell as electronShell, Tray } from "electron";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, isAbsolute, join, basename, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { bootstrapPackaged, buildIdentity, needsUnpack, packagedEnv, packagedPaths, readBuildManifest, type PackagedPaths } from "./bootstrap.ts";
import { healthUrl, resolveDataDir, resolveRepoRoot, tokenFilePath, uiUrl, usesJiuwenAdapter } from "./config.ts";
import { startupFailureLogLines, startupFailureText } from "./startup-failure.ts";
import { AttemptGuard, DeadlineExceededError, StartupDeadline } from "./startup-deadline.ts";
import {
  darwinRoleMenu, IS_DARWIN, shellLogDirFor, shouldInstallRoleMenu, shouldQuitOnAllWindowsClosed, wantsTray,
} from "./shell-platform.ts";
import { resolveMacosGuiPath } from "./shell-path.ts";
import { FIRST_CHAT_WARMUP_PATH, runFirstChatWarmup } from "./first-chat-warmup.ts";
import { acceptLoadingStage, createLoadingStageGate, lineToLoadingStage, loadingCopy, resetLoadingStageGate, STAGE_TEXTS, stageProgress } from "./loading-stage.ts";
import {
  epochFromEnv, firstFreeEpoch, healthUrlForPorts, MAX_PORT_EPOCH,
  portsForEpoch, probeHealthyEpoch, stackEnvForPorts, uiUrlForPorts, type StackPorts,
} from "./ports.ts";
import { parseRegDword, parseRegQueryValue, parseScutilProxy, proxyEnvFromSystem, type SystemProxySettings as SystemProxySettingsT } from "./proxy.ts";
import { uninstallFootprints, type DataFootprint } from "./uninstall-data.ts";
import { COLD_BACKEND_TIMEOUT_MS, killStackTree, spawnStack, startupBudgetMs, stopExternalStack, summarizeStackFailure, waitHealthy, waitHealthyOrExited, type StackHandle } from "./stack.ts";
import { shouldRetryUiLoad, UI_LOAD_RETRY_LIMIT, uiLoadRetryDelayMs, waitForUiOrigin } from "./ui-retry.ts";
import { installShellNavigation, openExternalUrl } from "./navigation-guard.ts";
import { parseHttpUrl } from "./navigation-policy.ts";
import { loadWindowState, saveWindowState, visibleWindowBounds, type WindowBounds } from "./window-state.ts";
import { loadExportState, saveExportState } from "./export-state.ts";
import { ExportSinks, requireExportBytes } from "./export-sink.ts";
import { ExportDestinations } from "./export-tokens.ts";
import { ExportHistoryStore } from "./export-history.ts";
import {
  effectiveDataDir, loadWizardState, needsWizard, pidAlive, saveWizardState, type WizardState,
} from "./wizard-state.ts";
import { defaultDataDir, ensureWritableDir, probeDataDir } from "./wizard-data-dir.ts";
import { createLocalContextService, type LocalContextService } from "./local-context.ts";
import {
  runSelfCheck,
} from "./wizard-api.ts";
import { runSeatbeltProbe, type SeatbeltVerdict } from "./sandbox-probe.ts";
import { readDirectExecution, writeDirectExecution } from "./direct-execution.ts";
import { startSignInCallbackServer, type SignInCallbackServer } from "./signin-callback.ts";
import { SignInFlowController } from "./signin-flow.ts";
import { classifyInstallMarker, drainBlockedDialog, fileInstallMarkerStore, INSTALL_MARKER_TTL_MS, setupAutoUpdate, updateEnabled, fileChannelStore, fileDismissStore, type CheckResult, type CheckStep, type UpdateCardModel } from "./updater.ts";
import { parseUpdateChannel, type LocalReleaseIdentity, type UpdateChannel } from "./release-manifest.ts";
import { cleanupStaleMacUpdateBundles, createReleaseUpdater, parseVersionJson } from "./release-updater.ts";
import { type AgentInfo } from "./agent-ready.ts";
// Option A: the updater reads the OBS release.yaml manifest (fixed URL in
// release-manifest.ts) instead of electron-updater's semver-only feed.

// Bundled as CJS by esbuild: the app path is the shell root in dev (`electron .`).
const shellDir = app.getAppPath();
const distDir = join(shellDir, "dist");
// Packaged layout: <install>\resources\{backend,python,envs-template,...}.
const packagedRoot = app.isPackaged ? process.resourcesPath : null;
const packaged: PackagedPaths | null = packagedRoot ? packagedPaths(packagedRoot) : null;
const packagedBackend = packagedRoot
  ? readBuildManifest(packagedRoot)?.agentBackend ?? "jiuwenswarm"
  : undefined;
const sourceEnvPath = join(resolveRepoRoot(process.env, shellDir, packagedRoot), ".env");
const sourceExecutor = !packagedRoot && process.env.SCIENCE_AGENT_EXECUTOR === undefined && existsSync(sourceEnvPath)
  ? parseEnv(readFileSync(sourceEnvPath, "utf8")).SCIENCE_AGENT_EXECUTOR
  : process.env.SCIENCE_AGENT_EXECUTOR;
const useJiuwenAdapter = usesJiuwenAdapter({ SCIENCE_AGENT_EXECUTOR: sourceExecutor }, packagedBackend);
const log = (line: string): void => {
  console.log(`[sd-shell] ${line}`);
  logToDisk(line);
};

// Account service the local API verifies account tokens against. The shell and
// the UI bundle have to agree on it, so a packaged install with nothing set in
// the user's environment still signs in: fall back to the public service that
// docker-compose.yml and .env.example ship as their default. An explicit empty
// value is preserved, which keeps sign-in disabled on purpose.
const DEFAULT_ACCOUNTS_URL = "https://sciencediscovery.openjiuwen.com/accounts";
const accountsEnv = (): NodeJS.ProcessEnv => ({
  SCIENCE_AGENT_ACCOUNTS_URL: (process.env.SCIENCE_AGENT_ACCOUNTS_URL ?? DEFAULT_ACCOUNTS_URL).trim(),
});
// Skill hub the local API reads the Skill marketplace from. Same arrangement
// as the account service: a packaged install gets the public hub without any
// setup, and an explicit empty value keeps the marketplace out of the UI.
const DEFAULT_SKILL_HUB_URL = "https://agentichub.sciencediscoveryai.com";
const skillHubEnv = (): NodeJS.ProcessEnv => ({
  SCIENCE_AGENT_SKILL_HUB_URL: (process.env.SCIENCE_AGENT_SKILL_HUB_URL ?? DEFAULT_SKILL_HUB_URL).trim(),
});
// [SD-PERF instrumentation] 壳侧统一毫秒打点：`[perf]` 前缀沿用既有行格式，
// 事件名对齐 start-stack/jiuwenswarm 侧的 [SD-PERF] 命名（shell-/jw-/stack-
// 三域时间线靠 ISO 时间戳对齐）。移除打点时 git checkout 本文件即可。
const SD_PERF = (event: string, extra = ""): void => {
  log(`[perf] ${event} elapsed=${Date.now() - sdPerfT0}ms${extra ? ` ${extra}` : ""}`);
};
// 模块加载即取 T0 —— 比 appStartAt（whenReady 前一行）更早，覆盖 Electron
// 引导 + 模块 import + 单实例锁的全部耗时。
const sdPerfT0 = Date.now();
SD_PERF("module-load");
/** Fresh-machine provisioning (uv venvs + micromamba) can dwarf the 120s startup budget. */
const WIZARD_BACKEND_TIMEOUT_MS = 1_200_000;
/** Wait for JiuwenSwarm to be reachable through the adapter before loading the
 * main UI; otherwise the user can enter the app and chat fails immediately. */
const AGENT_READY_TIMEOUT_MS = 180_000;

// --- shell log file ------------------------------------------------------------
// GUI processes have no visible console — a colleague's first-run timeout was
// undiagnosable without a log. Every line through log() (incl. start-stack
// output) lands in shell.log; rotation keeps one 5MB backup.
//
// Packaged builds keep shell.log in <install>\logs — the same folder NSIS
// writes install-diagnostics.log into (build/installer.nsh), so one folder
// answers "where are the logs". Dev runs stay on userData (writing into the
// electron dist cache makes no sense). The five backend services keep their
// logs under <dataDir>\logs: those paths are baked into the payload services
// and are not redirected without touching the upstream baseline tree.

const SHELL_LOG_MAX_BYTES = 5 * 1024 * 1024;
let shellLogFile: string | null = null;

function shellLogDir(): string {
  // Platform decision lives in shell-platform.ts (D-mac-01: notarized .app
  // bundles must not write inside the bundle — logs go to ~/Library/Logs).
  return shellLogDirFor(IS_DARWIN ? "darwin" : "win32", app.isPackaged, {
    exe: app.getPath("exe"),
    userData: app.getPath("userData"),
    logs: app.getPath("logs"),
  });
}

/**
 * The install root the data-dir wizard must keep the user's data clear of, or
 * null in dev (where the shell lives in the repo and there is no install dir).
 *
 * This is the directory NSIS's uninstall tail deletes UNCONDITIONALLY
 * (build/installer.nsh customUnInstall → DeleteFastThenHelper "$INSTDIR"), even
 * with "also delete user data" left unticked. The packaged shell exe sits
 * directly in $INSTDIR, so its dirname is that directory — the same reasoning
 * shellLogDir() above already uses for <install>\logs.
 *
 * Without this the two DEFAULTS colliding (problems W16: the old
 * $LOCALAPPDATA\ScienceDiscovery install root was literally defaultDataDir())
 * would only be fixed by the rename, and a user typing the install dir into the
 * wizard would reproduce the same silent data loss.
 */
function installRootForWizard(): string | null {
  return app.isPackaged ? dirname(app.getPath("exe")) : null;
}

function ensureShellLog(): string | null {
  if (shellLogFile) return shellLogFile;
  try {
    const dir = shellLogDir();
    mkdirSync(dir, { recursive: true });
    shellLogFile = join(dir, "shell.log");
    if (existsSync(shellLogFile) && statSync(shellLogFile).size > SHELL_LOG_MAX_BYTES) {
      renameSync(shellLogFile, join(dir, "shell.log.1"));
    }
  } catch {
    shellLogFile = null; // logging must never break the app
  }
  return shellLogFile;
}

function logToDisk(line: string): void {
  try {
    const file = ensureShellLog();
    if (file) appendFileSync(file, `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch { /* console already got it */ }
}

// --- test/automation userData isolation ----------------------------------------
// Electron resolves ~ via getpwuid on macOS and ignores $HOME, so automated
// packaged-client E2E runs pass SD_SHELL_USER_DATA_DIR to isolate userData
// (and therefore the single-instance lock, wizard state, window state and
// export history) without touching a developer's real profile.
const explicitUserDataDir = process.env.SD_SHELL_USER_DATA_DIR?.trim();
if (explicitUserDataDir) {
  mkdirSync(explicitUserDataDir, { recursive: true });
  app.setPath("userData", explicitUserDataDir);
}

// --- single-instance lock -------------------------------------------------------
// Two shells are not two apps: the port-epoch logic would happily shift the
// second stack onto new ports, and both stacks then contend for the
// JiuwenSwarm gateway instance lock, the runner ledger and the same data dir —
// the user ends up with two windows that are quietly different sessions.
// Standard Electron lock: the second launch exits immediately after asking
// the first instance to surface its window.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  log("second instance: single-instance lock not acquired; exiting so the first instance stays the only one");
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      openMainWindow(); // window was closed to tray → recreate with current content
      return;
    }
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let stack: StackHandle | null = null;
let stackOwnedByShell = false;
/** Data dir the owned stack was spawned with (dir change → stop + respawn). */
let stackDir: string | null = null;
let quitConfirmed = false;
/** Stop() in flight (stack draining) — feeds the updater drain gate. */
let stackStopInFlight = false;
/** F9: a healthy backend this shell did NOT spawn (previous session's
 *  survivor, reused via ensureBackend). The drain gate must treat it as
 *  running; stopping it goes through the stack's own stop path, not a
 *  handle we hold. Cleared when the reuse probe stops finding it. */
let externalStackAlive = false;
// [F26] True when this session ADOPTED an already-running backend instead of
// spawning one (ensureBackend's health-probe hit). The settings row renders
// sandbox mode from this shell's own inputs; for an adopted stack those
// inputs are an inference, not the surviving process's actual env — the
// payload then carries modeKnown:false so the row can hedge instead of
// asserting (review round 14).
let stackAdoptedThisSession = false;
/** F8: the updater's drain-retry hook (re-enter stopStack → visible
 *  install for a gate-blocked update), captured so the drain-blocked
 *  dialog's "stop and install" button can call it. */
let drainRetryInstall: (() => void) | null = null;
/** F15: the updater's drain-dismiss hook — drops the pending install so
 * the periodic checks resume after the user picks 「暂不安装」. */
let drainDropPending: (() => void) | null = null;
/** [W41] The update card's action hook (click 「开始更新」 / 「重启并安装」).
 *  The renderer's overlay in preload.ts calls it over IPC; the updater
 *  branches on its own phase (start the transfer vs. gate + install). */
let updateCardAction: (() => void) | null = null;
/** [W41] The card's close button — drops the current offer so the next
 *  periodic check re-offers it instead of the card reappearing at once. */
let updateCardDismiss: (() => void) | null = null;
/** [W41] Repaint hook — re-emits the current card model after a locale
 *  switch (see sd-shell:report-locale). */
let updateCardRepaint: (() => void) | null = null;
/** [W42] The settings page's「检查更新」trigger. Null in dev builds (no
 *  updater) — the page then says so instead of offering a dead button. */
let updateCheckNow: (() => void) | null = null;
/** Option A: persisted 正式版/开发版 channel and the setter hook owned by the
 *  updater closure. Both live in main so the About page can read/write the
 *  choice over IPC and the same store feeds the updater's manifest check. */
const updateChannelStore = fileChannelStore(app.getPath("userData"));
let updateChannelSet: ((channel: UpdateChannel) => { ok: boolean; channel: UpdateChannel; reason?: "busy" }) | null = null;
/** [W42] Last manual-check outcome, pulled by the settings page after it
 *  clicks. Kept in the main process because the check resolves there. */
let lastCheckResult: CheckResult | null = null;
/** [W45] Step of a manual check in progress, pulled by the settings row while
 *  it narrates. Nulled when the verdict lands, so "still running" and "has a
 *  step to show" are the same fact rather than two that can drift. */
let lastCheckStep: CheckStep | null = null;
/** [W41] Last card model pushed to the renderer. Kept because the very
 *  first push races the renderer's listener registration (the overlay only
 *  subscribes once its document exists) — the page's did-finish-load
 *  re-sends this, same pattern as lastJiuwenState. */
let lastUpdateCard: UpdateCardModel | null = null;
/** Endpoints of the current run; the save-token IPC handler reloads the UI. */
let currentEndpoints: Endpoints | null = null;
// --- wizard state ---
let wizardMode = false;
/** Wizard state as loaded at startup (used by token paths after the wizard). */
let persistedWizard: WizardState | null = null;
let wizardData: WizardState = { step: "data-dir" };

interface WizardBackendStatus {
  status: "idle" | "starting" | "healthy" | "failed";
  epoch: number | null;
  message?: string;
}
let wizardBackend: WizardBackendStatus = { status: "idle", epoch: null };
/** Data dir the current/last wizard ensure run targets. */
let wizardBackendDir: string | null = null;
/** Monotonic token so a superseded ensure run cannot clobber newer status. */
let wizardEnsureRun = 0;

/** Resolved connection targets for this run (epoch-shiftable). */
interface Endpoints {
  ui: string;
  health: string;
  /** Port epoch the endpoints belong to; null = explicit env URLs. */
  epoch: number | null;
}

function epochEndpoints(epoch: number): Endpoints {
  const p = portsForEpoch(epoch);
  return { ui: uiUrlForPorts(p), health: healthUrlForPorts(p, useJiuwenAdapter), epoch };
}

function readTokenForDir(dir: string): string | null {
  const explicit = process.env.SD_SHELL_TOKEN?.trim();
  if (explicit) return explicit;
  try {
    const token = readFileSync(tokenFilePath(dir), "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

function readToken(dataDir?: string | null): string | null {
  const explicit = process.env.SD_SHELL_TOKEN?.trim();
  if (explicit) return explicit;
  const dir = dataDir ?? resolveDataDir(process.env);
  return readTokenForDir(dir);
}

function persistToken(token: string, dataDir?: string | null): boolean {
  const dir = dataDir ?? resolveDataDir(process.env);
  try {
    const file = tokenFilePath(dir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, token, "utf8");
    return true;
  } catch {
    return false;
  }
}

/** [F25-followup] History: this mirror was built for the retired fail-closed
 *  error page (review F13 — a file:// page that could not read the SPA's
 *  http origin localStorage, so the shell persisted the locale and passed
 *  it via query). That page is gone; nothing in this process reads the
 *  mirror back any more. The IPC handler (sd-shell:report-locale) still
 *  accepts the renderer's report and writes it here best-effort, kept so
 *  the bridge contract stays stable for any shell-owned surface that
 *  wants the stored choice later. [Round-14 cleanup] The write-only module
 *  variable went with its reader — this is now a pure best-effort write. */
function writeShellLocale(locale: "zh-CN" | "en"): void {
  try {
    writeFileSync(join(app.getPath("userData"), "locale"), locale, "utf8");
  } catch {
    // Best-effort mirror: nothing reads it today; a miss is harmless.
  }
}

/** [W41] Read back the locale the SPA reported. The update card is painted
 *  by the shell overlay (preload.ts), which — unlike the SPA — has no i18n
 *  runtime of its own, so the main process bakes the copy into the model.
 *  Defaults to zh-CN: the mirror is only written once the SPA has actually
 *  reported, and a fresh install has no SPA yet when the first check runs. */
function readShellLocale(): "zh-CN" | "en" {
  try {
    const stored = readFileSync(join(app.getPath("userData"), "locale"), "utf8").trim();
    return stored === "en" ? "en" : "zh-CN";
  } catch {
    return "zh-CN";
  }
}

// --- [issue #2610] install-window handling (macOS) -----------------------------
// On macOS an in-app update quits the app and hands the bundle swap to
// Squirrel's ShipIt, which shows no window for roughly a minute. Reopening
// the app during that gap starts the old bundle again and ShipIt aborts the
// install ("App Still Running Error"). These helpers make the gap visible
// (notification + card note) and guard the next launch with a marker file.

/** Localised body for the 「正在安装更新，请稍候…」 notification — both the
 *  handoff notification (fired just before quitAndInstall) and the early
 *  relaunch notice use the same wording. */
function installHandoffBody(): string {
  return readShellLocale() === "en"
    ? "Installing the update, please wait…"
    : "正在安装更新，请稍候…";
}

/** Post the install-in-progress system notification, best-effort. */
function notifyInstallInProgress(): void {
  if (!Notification.isSupported()) return;
  new Notification({ title: "ScienceDiscovery", body: installHandoffBody() }).show();
}

/** Issue #2610: true when the early startup gate found a stale install
 *  marker on the current version — the previous install never finished.
 *  setupAutoUpdate turns it into the 「上次更新未完成，请重试」 note. */
let installAbortedThisSession = false;

/** Read the installed resources/version.json; {} when unreadable. */
function readInstalledIdentity(): LocalReleaseIdentity {
  try {
    return parseVersionJson(readFileSync(join(process.resourcesPath, "version.json"), "utf8"));
  } catch {
    return {};
  }
}

/** Issue #2610 (A): the early-startup install-marker gate. Runs at the very
 *  top of whenReady, before any window, backend or wizard exists — a launch
 *  that races ShipIt's swap has to leave immediately.
 *
 *  - fresh marker for this same version AND build identity → the swap is in
 *    flight: notify and return "exiting" (the caller calls app.exit(0) without creating a
 *    window or spawning the stack — that is what lets ShipIt finish);
 *  - stale marker for this same version → the install never completed: clear
 *    it, remember installAbortedThisSession, and continue a normal start
 *    (setupAutoUpdate then shows the "last update did not finish" note);
 *  - a different version OR a different build identity of the same appVersion
 *    (daily rebuild) → the install succeeded: clear it.
 *  Packaged macOS only; dev builds and Windows/Linux never read a marker. */
function checkInstallMarkerEarly(): "continue" | "exiting" {
  if (!IS_DARWIN || !updateEnabled(app.isPackaged)) return "continue";
  const store = fileInstallMarkerStore(app.getPath("userData"));
  const marker = store.read();
  if (!marker) return "continue";
  // Same appVersion can be a different build (daily rebuild): compare the
  // recorded build identity too so a completed same-version upgrade does not
  // look like an in-flight swap and exit before a window exists.
  const installed = readInstalledIdentity();
  const verdict = classifyInstallMarker(marker, app.getVersion(), Date.now(), INSTALL_MARKER_TTL_MS, {
    repoCommit: installed.repoCommit,
    builtAt: installed.builtAt,
  });
  if (verdict === "installing") {
    log(`update: install in flight (from ${marker.fromVersion}) — exiting early so the swap is not cancelled`);
    notifyInstallInProgress();
    return "exiting";
  }
  store.clear();
  if (verdict === "aborted") {
    log("update: previous install did not finish — marker cleared, the ready card will say so");
    installAbortedThisSession = true;
  } else if (verdict === "completed" || verdict === "stale") {
    log(`update: install marker cleared (${verdict})`);
  }
  return "continue";
}

/** [W41] Push the update card's state to the renderer overlay.
 *  Fire-and-forget: a card that cannot be painted (window gone, page still
 *  loading) is re-sent from did-finish-load via lastUpdateCard. */
function pushUpdateCard(model: UpdateCardModel): void {
  lastUpdateCard = model;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("sd-shell:update-card", model);
}

// --- [mac-direct] installation-level opt-in -----------------------------------
//
// The env pair every stack spawn carries when the darwin installation opted
// into direct candidate execution. SCIENCE_AGENT_SANDBOX_PROVIDER=none puts
// the runner itself in direct mode (start-stack whitelists "none" and the
// runner's own provider whitelist accepts it), and SCIENCE_AGENT_EVOLVE_
// UNISOLATED=1 answers the evolve API's opt-in question the same way the
// Windows shell always does. The pair injects in two darwin cases: the
// installation-level opt-in, AND a session whose Seatbelt probe FAILED —
// [U5c, owner decision 2026-11-23] a probe failure must not keep the user
// out and must not surface anywhere in the boot flow; the stack runs direct
// and 设置 › 连接 › 沙箱网络's sandbox status row is the one place that says so. Both
// stay absent on an install whose probe passed — Seatbelt answers there,
// untouched. Read per spawn (not cached): the settings row can flip while a
// stack is running, and the next spawn — not this one — is what the row's
// "applies on restart" copy promises.
let seatbeltProbeFailedThisSession = false;
// [U5c] The full verdict of this session's one probe (null before it ran),
// kept for the settings row's status IPC. Not the gate it once was — the
// failure detail is display payload only.
let seatbeltVerdictThisSession: SeatbeltVerdict | null = null;
async function probeSeatbeltOnce(): Promise<void> {
  seatbeltVerdictThisSession = await runSeatbeltProbe(process.platform, (cmd, args) => spawn(cmd, args));
  seatbeltProbeFailedThisSession = seatbeltVerdictThisSession.kind === "failed";
  if (seatbeltVerdictThisSession.kind === "failed") {
    log(`[U5c] Seatbelt probe FAILED: ${seatbeltVerdictThisSession.reason} — continuing unsandboxed (status row in 设置 › 连接 › 沙箱网络); per-run confirmation stays armed.`);
  }
}
// [F18] The mode the running stack was actually spawned with — set at the
// spawn env construction, before any SPA loads. The settings status row
// renders THIS (not the persisted switch) so a mid-session toggle cannot
// make the row claim a mode the live stack has not entered: the switch
// shows the desired state and its hint says a restart applies it; the row
// states what is running now.
let directActiveThisSession = false;
/** [F20/F21] The session's direct-mode truth, from the two inputs the
 *  spawn env pair itself uses: the shared opt-in file + this session's
 *  probe verdict. Called at every darwin spawn AND at the attach-to-
 *  external-stack path (ensureBackend's early return), so the flag
 *  always reflects the newest known mode — a later sandboxed spawn
 *  clears it instead of leaving a stale "direct" claim on the row. */
function sessionRunsDirect(): boolean {
  return IS_DARWIN && (readDirectExecution(app.getPath("userData")) || seatbeltProbeFailedThisSession);
}
function darwinDirectEnv(): NodeJS.ProcessEnv {
  if (!IS_DARWIN) return {};
  // [F20] Assign on EVERY call — this is the mode THIS spawn enters, not a
  // one-way latch (a retry/restart that runs sandboxed must clear it).
  directActiveThisSession = sessionRunsDirect();
  if (!directActiveThisSession) return {};
  return {
    SCIENCE_AGENT_SANDBOX_PROVIDER: "none",
    SCIENCE_AGENT_EVOLVE_UNISOLATED: "1",
  };
}

let uiLoadRetries = 0;
let uiLoadRetryTimer: ReturnType<typeof setTimeout> | undefined;

function resetUiLoadRetries(): void {
  clearTimeout(uiLoadRetryTimer);
  uiLoadRetryTimer = undefined;
  uiLoadRetries = 0;
}

function navigateUi(window: BrowserWindow, target: string): void {
  // A failed Chromium navigation can also finish loading its error page.
  // Only the successful loadURL promise resets the retry budget.
  void window.loadURL(target).then(() => {
    if (window === mainWindow) resetUiLoadRetries();
  }, () => { /* did-fail-load handles connection refusals */ });
}

async function loadUi(endpoints: Endpoints, token: string | null): Promise<void> {
  if (!mainWindow) return;
  // healthy ≠ loadable — the control API's health gate
  // can pass while the ui origin (4310 adapter) has not bound its listener
  // yet, and loading in that gap showed a blank/error page for a few seconds.
  // Probe the ui origin itself first: the local loading page stays on screen
  // until the SPA is actually loadable, so the wizard → loading → model flow
  // has no dead frame between steps. A timeout still loads — the
  // did-fail-load retry remains the backstop.
  const reachable = await waitForUiOrigin(endpoints.ui, 30_000, fetch, (ms) => new Promise((r) => setTimeout(r, ms)), Date.now);
  if (!reachable) log(`loadUi: ui origin not answering within 30s; loading anyway (did-fail-load retry is the backstop)`);
  if (!mainWindow || quitConfirmed) return;
  // [perf base fix] elapsed used appStartAt (module-load clock), so a wizard
  // session parked on the data-dir step for hours inflated "loadUi" into a
  // meaningless number (34216661ms observed) and made fresh installs look
  // "slow" by the user-wait seconds the wizard itself added. The startup
  // clock starts when the user CONFIRMS the data dir (startupFlow entry) —
  // that is the moment the machine starts working. appStartAt stays as the
  // session-wide anchor for non-loadUi lines.
  const perfBase = startupFlowEnteredAt ?? appStartAt;
  log(`[perf] loadUi elapsed=${Date.now() - perfBase}ms${startupFlowEnteredAt ? " base=startupFlow" : ""}`);
  SD_PERF("loadUi-loadURL", `ui=${endpoints.ui}`);
  attachAuthFallback(endpoints);
  // Preload consumes the fragment before page JS runs.
  const target = token ? `${endpoints.ui}/#token=${encodeURIComponent(token)}` : endpoints.ui;
  resetUiLoadRetries();
  navigateUi(mainWindow, target);
}

// --- JiuwenSwarm readiness watch after the UI loads --------------------------

let agentWatchTimer: ReturnType<typeof setInterval> | null = null;

// Cache the last pushed state so the renderer can pull it via invoke. The
// very first webContents.send races the renderer's
// ipcRenderer.on registration (preload registers the listener only after the
// page JS runs), so that first "ready:false" can be lost; the renderer now
// calls getJiuwenState once on mount to close the gap.
let lastJiuwenState: JiuwenState | null = null;

function clearAgentWatch(): void {
  if (agentWatchTimer) {
    clearTimeout(agentWatchTimer);
    agentWatchTimer = null;
  }
}

interface JiuwenState {
  ready: boolean;
  elapsed?: number;
  attempt?: number;
  message?: string;
}

/** Direct executors are ready once the control API is up. JiuwenSwarm also needs its adapter check. */
function watchAgentReady(endpoints: Endpoints, dataDir: string | null): void {
  clearAgentWatch();
  const url = `${new URL(endpoints.ui).origin}/agent/info`;
  const token = readToken(dataDir);
  let attempt = 0;
  const start = Date.now();
  const send = (state: JiuwenState) => {
    lastJiuwenState = state;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("sd-shell:jiuwenswarm-state", state);
  };

  const ready = () => {
    SD_PERF("AGENT-READY", `watchAttempts=${attempt}`);
    // [first-message-latency] fire-and-forget MCP catalog warmup: the
    // catalog load (stdio spawn + tools/list) overlaps the ready screen
    // instead of the first chat run. Best-effort, off the critical path;
    // failures are logged only and never surface to the user.
    const warmupStartedAt = Date.now();
    // Record the attempt even if the perf smoke stops before the response.
    logToDisk(`[warmup] first-chat ${FIRST_CHAT_WARMUP_PATH} start`);
    void runFirstChatWarmup(endpoints.ui, token).then(
      (status) => logToDisk(`[warmup] first-chat ${FIRST_CHAT_WARMUP_PATH} -> ${status} elapsed=${Date.now() - warmupStartedAt}ms`),
      (err: unknown) => logToDisk(`[warmup] first-chat ${FIRST_CHAT_WARMUP_PATH} failed after ${Date.now() - warmupStartedAt}ms: ${String(err)}`),
    );
    send({ ready: true });
    clearAgentWatch();
  };

  if (!useJiuwenAdapter) {
    ready();
    return;
  }

  send({ ready: false, elapsed: 0, attempt: 0, message: "智能体集群正在启动中…" });

  // A fixed 3s interval kept even a long-ready cluster showing "starting"
  // for 3s+. Two-phase cadence instead: 250ms while the
  // cluster is expected to become ready any moment (covers the common
  // "UI loaded, JiuwenSwarm already up" case in well under a second), then relax to
  // 1s for cold-start tails so we do not hammer the adapter — each probe is
  // a real gateway RPC (models.list), not a cached flag.
  const poll = async () => {
    if (quitConfirmed || !mainWindow || mainWindow.isDestroyed()) {
      clearAgentWatch();
      return;
    }
    try {
      const res = await fetch(url, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const body = (await res.json()) as AgentInfo;
        if (body.jiuwenswarm?.reachable) {
          ready();
          return;
        }
      }
    } catch {
      // Adapter or JiuwenSwarm still booting; keep polling.
    }
    attempt += 1;
    const elapsed = Math.round((Date.now() - start) / 1000);
    send({ ready: false, elapsed, attempt, message: "智能体集群正在启动中…" });
    agentWatchTimer = setTimeout(poll, Date.now() - start < 10_000 ? 250 : 1000);
  };
  // [W39-L1'②] Do not race the UI-origin probe. On a fresh first boot both
  // this watch and loadUi's waitForUiOrigin fire at HEALTH against the SAME
  // ui origin; each /agent/info then waits ~2s on a dead-gateway RPC while the
  // adapter's port is only just bound, and the interleaved probes starved the
  // GET / behind them (r21 field account: first UI-origin answer came 4.6s
  // after bind, exactly one agent-info RPC behind). The gateway cannot become
  // reachable before the adapter answers HTTP at all, so probing early buys
  // nothing: gate the first poll on the ui origin answering once. The
  // renderer already holds the initial "starting" state pushed above, so the
  // UI message is unchanged. Timeout: probe anyway after 30s (waitForUiOrigin's
  // own budget) so a dead adapter still surfaces reachable=false errors.
  void waitForUiOrigin(endpoints.ui, 30_000, fetch, (ms) => new Promise((r) => setTimeout(r, ms)), Date.now)
    .then(() => { void poll(); })
    .catch(() => { void poll(); });
}

function showFallback(): void {
  if (!mainWindow) return;
  resetUiLoadRetries();
  void mainWindow.loadFile(join(distDir, "fallback.html"));
}

// --- loading page ---------------------------------------------------------------

/** Show the local loading page (replaces the blank window during stack start). */
function showLoading(uiUnavailable = false): Promise<void> {
  if (!mainWindow) return Promise.resolve();
  resetUiLoadRetries();
  // Each loading page is a fresh progress session — reset the monotonic
  // stage gate and its terminal-error latch (see pushStage).
  resetLoadingStageGate(loadingStageGate);
  return mainWindow.loadFile(join(distDir, "loading.html"), uiUnavailable ? { query: { uiUnavailable: "1" } } : undefined);
}

/** True while this run is provisioning (unpack + precompile) — widens the step total. */
let provisioningThisRun = false;

/** True when this run spawns the stack in the lazy launch mode
 *  (SCIENCE_AGENT_LAZY_JIUWEN=1, win32 only — never on darwin, where bundle
 *  writes would break the codesign seal). The loading page's countdown and
 *  copy depend on it: in the non-lazy mode the adapter — the ui origin loadUi
 *  waits for — is only started after the agent cluster is up, so jiuwenswarm
 *  is genuinely on the blocking path there.
 *
 *  Seeded from the env the spawn sites would produce, so the very first page
 *  render is already correct, then kept in sync at each spawn. */
let lazyJiuwenThisRun = !IS_DARWIN;

/** The copy the loading page should render (issue #2335). Built from the same
 *  pure function the tests assert against, so the markup and the app cannot
 *  drift apart. */
function loadingCopyThisRun() {
  return loadingCopy(provisioningThisRun, process.platform, lazyJiuwenThisRun);
}

/** start-stack's jiuwenswarm sub-step lines (workspace init, patch verify…)
 * can arrive AFTER the api/agent lines when the workspace is slow, bouncing
 * the loading page from 10/10 back to 7/10. Within one loading session
 * stages only move forward; an error stage is terminal until the next
 * showLoading() resets the gate. */
const loadingStageGate = createLoadingStageGate();

/** Last stderr lines from the stack this shell spawned. start-stack's
 * fail() prints its reason to stderr, so this tail is what turns a dead
 * stack into a specific failure message instead of a silent 1200s wait.
 * Cleared right before every spawnStack call. */
const stackErrTail: string[] = [];
const STACK_ERR_TAIL_MAX = 12;

/** Push a startup stage to the loading page (no-op once the UI took over).
 * `text` overrides the default stage text (live provisioning sub-progress). */
function pushStage(stage: string, text?: string): void {
  // Numbered/provisioning stages only move forward; an error stage is terminal
  // until showLoading() resets the gate, so a late progress line cannot clear
  // the visible error state/Retry. "slow" stays interruptible for the
  // background watch.
  if (!acceptLoadingStage(loadingStageGate, stage)) return;
  const { current, total, estimateSec } = stageProgress(stage, provisioningThisRun, lazyJiuwenThisRun);
  mainWindow?.webContents.send("sd-shell:loading-stage", {
    stage, text: text ?? STAGE_TEXTS[stage] ?? stage,
    current, total, estimate: estimateText(estimateSec),
    // Raw seconds so the loading page can run a live countdown between
    // pushes (the formatted string above stays for logging/compat).
    estimateSec,
  });
}

/** Format the remaining-seconds estimate for the "step N/M" line. */
function estimateText(sec: number): string {
  if (sec <= 0) return "";
  if (sec < 90) return `约还需 ${sec} 秒`;
  return `约还需 ${Math.round(sec / 60)} 分钟`;
}

/** One surfaced failure per startup attempt — the retry handler clears it. */
let startupFailureSurfaced = false;

/**
 * [2506] Any startup rejection ends up here: log it, then put the reason on
 * the loading page with its retry/log affordances.
 *
 * The order matters and is copied from surfaceBackendDead: showLoading starts
 * an async loadFile, so a stage pushed before it is delivered to the outgoing
 * document and dropped — the exact symptom the field report shows (timer
 * running, no text, no buttons).
 */
async function surfaceStartupFailure(err: unknown): Promise<void> {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  log(`startup failed: ${detail}`);
  for (const line of startupFailureLogLines(err)) log(line);
  if (startupFailureSurfaced) return;
  startupFailureSurfaced = true;
  try {
    await showLoading();
  } catch {
    // The loading page itself failed to load; pushing the stage is then a
    // no-op, and the shell.log line above is all that is left to report.
  }
  pushStage("error", startupFailureText(err));
  // A fail-closed payload gate means this launch can never reach the backend;
  // release the lock so the reinstall → relaunch sequence the banner asks for
  // is not answered with "second instance". Transient startup errors keep the
  // lock: their retry path runs in THIS process.
  const problems = (err as { problems?: unknown } | null | undefined)?.problems;
  if (Array.isArray(problems) && problems.length > 0) app.releaseSingleInstanceLock();
}

/**
 * startupFlow + a catch + the attempt generation guard. Every call site used
 * `void startupFlow(...).finally` with no `.catch`, so a bootstrap throw
 * (integrity gate, unpack failure) became an unhandled rejection: nothing
 * logged, no stage pushed, the page waited forever (#2506). [3175] The wrapper
 * also owns the in-flight guard so a timed-out/stale attempt cannot clear a
 * newer retry or surface a late error over it.
 */
function runStartupFlow(proxyEnv: NodeJS.ProcessEnv | null): Promise<void> {
  const attempt = startupAttempts.begin();
  return startupFlow(proxyEnv, attempt)
    .then(() => {
      startupAttempts.finish(attempt);
    })
    .catch(async (err) => {
      // A late rejection from an attempt retired by its deadline or superseded
      // by a user retry must not surface over the newer attempt.
      if (!startupAttempts.isCurrent(attempt)) return;
      startupAttempts.expire(attempt);
      try {
        await surfaceStartupFailure(err);
      } finally {
        startupAttempts.finish(attempt);
      }
    });
}

/** Forward one log line's parsed loading stage (if any). */
function forwardStageLine(line: string): void {
  // Provisioning sub-progress wins over stackLineToStage's
  // "first run: precompiled bytecode" catch-all (encapsulated in the parser).
  const next = lineToLoadingStage(line);
  // next.text enables live sub-progress; for static stack lines it is the
  // same STAGE_TEXTS[next.stage] pushStage defaults to.
  if (next) pushStage(next.stage, next.text);
}

/**
 * Wrap a log sink so stack/bootstrap output lines both log (console) and drive
 * the loading page's stage text. Pure parsing lives in loading-stage.ts.
 */
function stageAwareLog(line: string): void {
  log(line);
  // Collect the stack's stderr tail for fast-failure messages.
  if (line.startsWith("[stack:err] ")) {
    const msg = line.slice("[stack:err] ".length).slice(0, 200); // cap runaway tracebacks in the UI
    stackErrTail.push(msg);
    if (stackErrTail.length > STACK_ERR_TAIL_MAX) stackErrTail.shift();
  }
  forwardStageLine(line);
}

/**
 * [3175] A bootstrap log sink that always writes shell.log but stops pushing
 * loading stages once its attempt is no longer current or its deadline has
 * expired. The losing promise of a timed-out bootstrapPackaged keeps running;
 * its late provisioning progress lines must not overwrite the error/Retry
 * stage that surfaceStartupFailure already rendered.
 */
function guardedStageLog(isActive: () => boolean): (line: string) => void {
  return (line: string): void => {
    log(line);
    if (!isActive()) return;
    forwardStageLine(line);
  };
}

// --- thin IO (decisions live in ports.ts / proxy.ts) -------------------------

function isPortFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const sock = createConnection({ host: "127.0.0.1", port, timeout: 500 });
    sock.once("connect", () => { sock.destroy(); resolve(false); });
    sock.once("timeout", () => { sock.destroy(); resolve(true); });
    sock.once("error", () => resolve(true));
  });
}

/**
 * Bind-semantics port probe for epoch selection. The old connect probe
 * above misjudged two real-world states as "free": a TIME_WAIT leftover
 * (no listener → connect refused, yet bind fails with EADDRINUSE) and a
 * busy machine where connect hit its 500ms timeout — so the shell picked
 * epoch 0 and start-stack's own bind-based fail-fast rejected it seconds
 * later ("adapter 127.0.0.1:4310 occupied by another process", no occupant
 * name because portOccupant only finds LISTENING rows). This mirrors
 * start-stack's portAvailability exactly (scripts/lib/stack-platform.mjs):
 * a port counts as free only when we can actually listen on it, so the
 * epoch auto-shift covers TIME_WAIT leftovers, Windows reserved ranges
 * (EACCES) and live listeners alike. The wizard's crashed-spawn liveness
 * check (anyBound) still uses the connect probe on purpose: there a
 * TIME_WAIT port must NOT read as "the old spawn is alive", or recovery
 * would wait on a ghost.
 */
function isPortBindFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen({ host: "127.0.0.1", port, exclusive: true });
  });
}

/** Read the system proxy (win32: HKCU registry; darwin: scutil --proxy).
 * Best-effort: any failure → null. */
async function readSystemProxy(): Promise<SystemProxySettingsT | null> {
  if (IS_DARWIN) {
    try {
      const out = await new Promise<string>((resolve, reject) => {
        execFile("scutil", ["--proxy"], { timeout: 5_000 }, (err, stdout) => {
          if (err) reject(err); else resolve(stdout);
        });
      });
      return parseScutilProxy(out);
    } catch {
      return null;
    }
  }
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  try {
    const out = await new Promise<string>((resolve, reject) => {
      execFile("reg", ["query", key], { windowsHide: true, timeout: 5_000 }, (err, stdout) => {
        if (err) reject(err); else resolve(stdout);
      });
    });
    const server = parseRegQueryValue(out, "ProxyServer");
    if (!server) return null;
    return { enabled: parseRegDword(parseRegQueryValue(out, "ProxyEnable")), server };
  } catch {
    return null;
  }
}

/** True when a healthy epoch's API accepts this token (⇒ same data dir). */
async function stackMatchesToken(epoch: number, token: string): Promise<boolean> {
  const apiBase = new URL(healthUrlForPorts(portsForEpoch(epoch), useJiuwenAdapter)).origin;
  try {
    const res = await fetch(`${apiBase}/api/settings`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Find a running stack bound to our data dir (auth-verified), epoch or null. */
async function findOurStack(token: string | null): Promise<number | null> {
  if (!token) return null;
  for (let epoch = 0; epoch <= MAX_PORT_EPOCH; epoch++) {
    try {
      // The API bounds its health answer, but a degraded stack (e.g. wedged
      // runner) still needs ~2s to answer; an 800ms probe skipped it,
      // forcing a pointless respawn onto occupied ports.
      const res = await fetch(healthUrlForPorts(portsForEpoch(epoch), useJiuwenAdapter), {
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) continue;
    } catch {
      continue; // not listening on this epoch
    }
    if (await stackMatchesToken(epoch, token)) return epoch;
    log(`epoch ${epoch} healthy but not this data dir; skipping`);
  }
  return null;
}

/**
 * One bounded /api/health probe for diagnostics. Returns a short state line
 * ("HTTP 503 {…}", "HTTP 200 {…}", "unreachable (…)") — used by the wizard
 * timeout path so field logs name the failing stage.
 */
async function probeHealthSnapshot(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    const body = await res.json().catch(() => null);
    return `HTTP ${res.status} ${JSON.stringify(body)?.slice(0, 160)}`;
  } catch (error) {
    return `unreachable (${(error as Error).name})`;
  }
}

/**
 * Endpoints for a normal (post-wizard) launch: explicit env URLs win; a
 * pinned SD_SHELL_PORT_EPOCH next; then reuse a running stack — only one
 * verified to run on OUR data dir (a stale dev stack on another dir must
 * not capture the shell). Otherwise the first fully-free epoch.
 */
async function startupEndpoints(dataDir: string | null): Promise<Endpoints> {
  if (process.env.SD_SHELL_UI_URL || process.env.SD_SHELL_HEALTH_URL) {
    return { ui: uiUrl(process.env), health: healthUrl(process.env, useJiuwenAdapter), epoch: null };
  }
  const pinned = epochFromEnv(process.env);
  if (pinned !== null) return epochEndpoints(pinned);
  if (dataDir) {
    const ours = await findOurStack(readTokenForDir(dataDir));
    if (ours !== null) {
      log(`reusing verified running stack on port epoch ${ours}`);
      return epochEndpoints(ours);
    }
  } else {
    // Legacy dev path (no wizard state): reuse any healthy stack.
    const running = await probeHealthyEpoch(fetch, undefined, undefined, useJiuwenAdapter);
    if (running !== null) {
      log(`reusing already-running stack on port epoch ${running}`);
      return epochEndpoints(running);
    }
  }
  // Bind semantics — see isPortBindFree. A TIME_WAIT port must read as busy
  // here or the shell hands start-stack a port the stack's own bind-based
  // fail-fast will reject.
  const free = await firstFreeEpoch(isPortBindFree, MAX_PORT_EPOCH, useJiuwenAdapter);
  if (free === null) {
    log(`no free port epoch in 0..${MAX_PORT_EPOCH}; defaulting to epoch 0 and letting the stack report the conflict`);
    return epochEndpoints(0);
  }
  if (free > 0) log(`default port epoch busy; shell will start the stack on epoch ${free}`);
  return epochEndpoints(free);
}

// --- stray-console sweep (belt and suspenders) ---------------------------------
// Win11's default-terminal host gave the packaged first-run a VISIBLE console
// window for the jiuwenswarm entry python (non-deterministic — the
// byte-identical spawn stayed clean in four replications). Prevention is
// primary (spawnDetached no longer passes detached on Windows); this sweep
// is the guaranteed backstop: once the backend flow runs, any visible
// console window whose title points at one of OUR bundled pythons is
// HIDDEN (ShowWindow SW_HIDE — the process keeps running; nothing is killed).
// Packaged builds only — a developer's own terminal is never touched.
const CONSOLE_SWEEP_PS = [
  "Add-Type 'using System;using System.Runtime.InteropServices;using System.Text;",
  "public class W{public delegate bool CB(IntPtr h,IntPtr l);",
  "[DllImport(\"user32.dll\")]public static extern bool EnumWindows(CB c,IntPtr p);",
  "[DllImport(\"user32.dll\")]public static extern bool IsWindowVisible(IntPtr h);",
  "[DllImport(\"user32.dll\")]public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);",
  "[DllImport(\"user32.dll\")]public static extern bool GetClassName(IntPtr h,StringBuilder s,int n);",
  "[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int c);}'",
  "$script:n=0",
  "[void][W]::EnumWindows({param($h,$l)",
  "if([W]::IsWindowVisible($h)){",
  "$t=New-Object System.Text.StringBuilder 512;[void][W]::GetWindowText($h,$t,512);",
  "$c=New-Object System.Text.StringBuilder 256;[void][W]::GetClassName($h,$c,256);",
  "$s=$t.ToString();$k=$c.ToString();",
  "if(($k -eq 'ConsoleWindowClass' -or $k -like 'CASCADIA*') -and $s -match 'python\\.exe' -and ($s -match 'ScienceDiscovery' -or $s -match '\\\\envs\\\\' -or $s -match 'jiuwenswarm')){[void][W]::ShowWindow($h,0);$script:n++}}",
  "$true},[IntPtr]::Zero)",
  "Write-Output $script:n",
].join("\n");

let consoleSweepTimer: NodeJS.Timeout | null = null;
let consoleSweepRounds = 0;

function sweepConsoleWindows(): void {
  if (!packaged || process.platform !== "win32") return;
  execFile(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", CONSOLE_SWEEP_PS],
    { windowsHide: true, timeout: 15_000 },
    (err, stdout) => {
      // Best-effort: a failed sweep is logged and retried by the interval.
      if (err) { log(`console sweep error: ${err.message}`); return; }
      // Parse the LAST non-empty line — the delegate may emit stray pipeline
      // output before the final Write-Output.
      const lines = (stdout ?? "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const hidden = parseInt(lines[lines.length - 1] ?? "", 10) || 0;
      if (hidden > 0) log(`console sweep: hid ${hidden} stray console window(s)`);
    },
  );
}

function startConsoleSweep(): void {
  if (!packaged || process.platform !== "win32" || consoleSweepTimer) return;
  sweepConsoleWindows();
  consoleSweepRounds = 45; // ~6 min at 8s cadence, then self-stop
  consoleSweepTimer = setInterval(() => {
    sweepConsoleWindows();
    consoleSweepRounds -= 1;
    if (consoleSweepRounds <= 0) stopConsoleSweep();
  }, 8_000);
  consoleSweepTimer.unref();
}

function stopConsoleSweep(): void {
  if (consoleSweepTimer) {
    clearInterval(consoleSweepTimer);
    consoleSweepTimer = null;
  }
}

async function ensureBackend(
  endpoints: Endpoints, proxyEnv: NodeJS.ProcessEnv | null, dataDir: string | null,
  attempt: number, deadline: StartupDeadline,
): Promise<boolean> {
  // 250ms first probe — a live loopback backend answers /api/health in
  // single-digit ms; a dead port fails with ECONNREFUSED instantly. The old
  // 1s budget only ever burned time on the "not up yet" path (W31-③: the
  // comment's "ECONNREFUSED returns instantly" was true per fetch, but the
  // poll loop then idled out the whole budget — measured 1.05s on every
  // cold start before the stack was even spawned).
  SD_PERF("ensureBackend-enter");
  if (await deadline.run("ensureBackend-precheck", waitHealthy(endpoints.health, 250, fetch))) {
    if (!startupAttempts.isCurrent(attempt)) return false;
    log("backend already healthy; reusing running stack");
    SD_PERF("backend-reused-healthy");
    // F9: a reused stack is a LIVE backend this shell did not spawn, but
    // it is exactly what the drain gate exists for — installing an update
    // over a healthy python tree is the corruption case. Record it so
    // stackFacts reports running (the gate blocks) and stopStack can ask
    // the shared stack to stop by pid instead of "no handle → gate open".
    // [F21] darwinDirectEnv never runs on the attach path, so the row's
    // spawn-time flag would stay false while the session it presents may
    // be direct (probe failed / opt-in on). Derive it from the same inputs
    // the env pair itself uses — the shared opt-in file + this session's
    // probe verdict. [F26] An adopted stack's ACTUAL mode is not knowable
    // from this shell — the payload marks modeKnown:false so the row says
    // "attached, mode not verified" instead of asserting (review round 14);
    // the inference still rides along for diagnostics.
    externalStackAlive = true;
    stackAdoptedThisSession = true;
    if (IS_DARWIN) directActiveThisSession = sessionRunsDirect();
    return true;
  }
  if (!startupAttempts.isCurrent(attempt)) return false;
  const repoRoot = resolveRepoRoot(process.env, shellDir, packagedRoot);
  if (!existsSync(join(repoRoot, "scripts", "start-stack.mjs"))) {
    log(`backend entry not found under ${repoRoot}`);
    // An installation problem is fatal and non-recoverable — surface it on
    // the loading page with a retry, never on the auth fallback (that page
    // is reserved for real 401s and its copy would mislead here).
    pushStage("error", `未找到后端程序（${repoRoot}）。请重新安装 ScienceDiscovery 后重试。`);
    return false;
  }
  // If our earlier spawn from this session is still booting (a previous
  // wait gave up), wait on it again instead of stacking a second stack onto
  // the same ports.
  const prior = stack !== null && stack.running() ? stack : null;
  let handle: StackHandle;
  if (!prior) {
    const ports: StackPorts = portsForEpoch(endpoints.epoch ?? 0);
    // Proxy: mirror the system proxy for the stack's outbound
    // traffic (plugin downloads, model connectivity); NO_PROXY keeps loopback
    // direct. If the shell itself inherited proxy vars but no system proxy is
    // configured, still pin the loopback bypass.
    const loopbackGuard: NodeJS.ProcessEnv = proxyEnv ? {} : {
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: "localhost,127.0.0.1",
    };
    // Default to in-place venvs and lazy JiuwenSwarm so first/cold start
    // reaches the main UI in ~10-20s instead of minutes. Set on the current
    // process too: bootstrapPackaged reads process.env to decide the unpack
    // path, while the stack child inherits them through extraEnv.
    // [mac-desktop] W22: darwin NEVER sets IN_PLACE — any write inside the
    // .app bundle (pyvenv.cfg/.pth/__pycache__ fixes, import-time .pyc)
    // breaks the codesign seal, and the NEXT launch dies before main.cjs
    // (amfid rejects the binary, zero output). win32 keeps in-place: the
    // NSIS install dir has no seal to break.
    const inplaceEnv: NodeJS.ProcessEnv = IS_DARWIN ? {} : {
      SCIENCE_AGENT_IN_PLACE_ENVS: "1",
      SCIENCE_AGENT_LAZY_JIUWEN: "1",
    };
    Object.assign(process.env, inplaceEnv);
    // Record the mode the stack is actually spawned with — the loading page's
    // countdown and copy depend on whether jiuwenswarm blocks the window.
    lazyJiuwenThisRun = inplaceEnv.SCIENCE_AGENT_LAZY_JIUWEN === "1";
    const macosGuiPath = IS_DARWIN ? await resolveMacosGuiPath(process.env) : undefined;
    if (macosGuiPath) process.env.PATH = macosGuiPath;
    const extraEnv: NodeJS.ProcessEnv = {
      ...(dataDir ? { SCIENCE_DISCOVERY_DATA_DIR: dataDir } : {}),
      ...(macosGuiPath ? { PATH: macosGuiPath } : {}),
      ...stackEnvForPorts(ports, process.env.SCIENCE_AGENT_RUNNER_HOST),
      ...loopbackGuard,
      ...(proxyEnv ?? {}),
      ...inplaceEnv,
      ...accountsEnv(),
      ...skillHubEnv(),
      // [mac-direct] A darwin installation that opted in runs candidates with
      // direct execution: the runner provider goes "none" and the evolve API
      // reads the same opt-in through its own env flag. Every run still needs
      // the per-run confirmation (pre-flight), so this env pair only ever
      // opens the door the user must still knock on per run.
      ...darwinDirectEnv(),
    };
    if (packaged && dataDir) {
      provisioningThisRun = needsUnpack(dataDir, packaged.resourcesPath);
      SD_PERF("bootstrapPackaged-enter", `provisioning=${provisioningThisRun}`);
      // [3175] The in-place venv repair and unpack have no internal timeout;
      // bound them by the attempt's overall deadline so a hung fs await falls
      // into the visible error/retry state instead of freezing "connecting".
      // The guarded logger keeps shell.log complete while stopping late
      // provisioning progress from overwriting the surfaced error/Retry.
      const bootstrapLog = guardedStageLog(
        () => startupAttempts.isCurrent(attempt) && !deadline.expired(),
      );
      await deadline.run("bootstrapPackaged", bootstrapPackaged(packaged, dataDir, bootstrapLog));
      // A timeout or newer retry retired this attempt: do not spawn a stack
      // from the late continuation.
      if (!startupAttempts.isCurrent(attempt)) return false;
      SD_PERF("bootstrapPackaged-done");
      Object.assign(extraEnv, packagedEnv(packaged, dataDir));
    }
    pushStage("stack");
    stackErrTail.length = 0; // per-spawn failure tail
    stack = spawnStack(process.execPath, repoRoot, extraEnv, stageAwareLog);
    SD_PERF("stack-spawned", `pid=${stack.pid ?? "?"}`);
    startConsoleSweep(); // hide any stray console window (see sweep docs)
    stackOwnedByShell = true;
    stackDir = dataDir;
    handle = stack;
    // [F26-followup] This spawn makes the stack's mode KNOWN again (this
    // shell chose its env pair) — clear the adopted latch, or a session
    // that adopted, lost the backend and respawned would hedge forever.
    stackAdoptedThisSession = false;
  } else {
    log("previous stack spawn is still running; waiting on it again");
    handle = prior;
  }
  // Staged budget. Cold start measured 2:23 (jiuwenswarm alone 101s) vs the
  // old flat 120s that misrouted to the auth fallback; provisioning keeps the
  // wizard's 1200s. SD_SHELL_STARTUP_TIMEOUT_MS overrides for testing. The
  // health wait gets whatever remains of the attempt's overall deadline.
  const totalBudgetMs = startupBudgetMs(provisioningThisRun);
  const budgetMs = deadline.remainingMs();
  const enterSlowBackground = (): boolean => {
    // Budget exhausted but the stack is still booting. Do NOT open the auth
    // fallback (reserved for real 401s, its copy misleads — the token is
    // fine). Keep the stack running, tell the loading page we are still
    // waiting with a retry affordance, and keep watching in the background —
    // the UI loads itself the moment the stack turns healthy.
    const waitedSec = Math.round(totalBudgetMs / 1000);
    log(`backend not healthy after ${waitedSec}s; keeping it running and watching in the background`);
    pushStage("slow", `后端启动较慢（已等 ${waitedSec} 秒），仍在等待；就绪后将自动进入主界面。`);
    watchBackendInBackground(endpoints, dataDir);
    return false;
  };
  if (budgetMs <= 0) return enterSlowBackground();
  // Race the health wait against the process exiting — a dead start-stack
  // never binds the health port, so a pure poll would burn the whole budget
  // before the fallback page shows anything. The deadline wrapper also bounds
  // a fetch that ignores its abort signal; once the stack is spawned an
  // exhausted budget keeps the existing slow+background-watch behavior.
  const up = await deadline.run("waitHealthyOrExited", waitHealthyOrExited(handle, endpoints.health, budgetMs, fetch))
    .catch((err) => {
      if (err instanceof DeadlineExceededError) return null;
      throw err;
    });
  if (up === null) return enterSlowBackground();
  if (!startupAttempts.isCurrent(attempt)) return false;
  if (up.kind === "healthy") {
    // The health 200 moment = "backend ready" (the shell.log anchor the
    // measurement protocol keys on). waitedMs vs spawn: derived by the
    // report from the stack-spawned mark, kept here as a single anchor.
    SD_PERF("HEALTH-200", `url=${endpoints.health}`);
    return true;
  }
  if (up.kind === "exited") {
    const summary = summarizeStackFailure(up.code, stackErrTail);
    log(`backend stack exited early: ${summary}`);
    pushStage("error", `${summary} 可点击「重试」重新启动。`);
    return false;
  }
  return enterSlowBackground();
}

// --- background backend watch --------------------------------------------------

let backendWatchSeq = 0;

/**
 * After a startup timeout the stack keeps booting in the background (never
 * kill it). Watch it and load the UI the moment it turns healthy — zero
 * user action. Any later watch or a manual retry supersedes earlier ones
 * (monotonic guard, same pattern as wizardEnsureRun).
 */
function watchBackendInBackground(endpoints: Endpoints, dataDir: string | null): void {
  const seq = ++backendWatchSeq;
  const watched = stack;
  void (async () => {
    const up = watched
      ? await waitHealthyOrExited(watched, endpoints.health, COLD_BACKEND_TIMEOUT_MS, fetch)
      : { kind: "timeout" as const };
    if (seq !== backendWatchSeq || quitConfirmed) return;
    if (up.kind === "healthy") {
      log("background watch: backend became healthy; loading UI");
      void loadUi(endpoints, readToken(dataDir));
      watchAgentReady(endpoints, dataDir);
      // This path reaches a healthy stack without going through startupFlow's
      // healthy branch, so arm the post-startup liveness watch here as well —
      // otherwise a later backend death still leaves the white window holding
      // the single-instance lock (#1085).
      armStackStableTimer();
      watchStackLiveness();
      return;
    }
    if (up.kind === "exited") {
      const summary = summarizeStackFailure(up.code, stackErrTail);
      log(`background watch: backend exited early: ${summary}`);
      pushStage("error", `${summary} 可点击「重试」重新启动。`);
      return;
    }
    log("background watch: backend still not healthy; showing error with retry");
    pushStage("error", "后端长时间未能就绪。可点击「重试」重新连接；若持续失败请查看日志。");
  })();
}

// --- post-startup stack liveness -------------------------------------------------
// The startup-timeout watch above only runs while the stack is still booting.
// Once the UI is up and the stack is healthy, nothing re-checked the child, so
// an API that later died (heap exhaustion, a service error) left the window on
// a dead origin while the shell still held the single-instance lock — a white
// window whose every relaunch exits as "second instance" (#1085). Watch the
// owned stack's exit and recover: one automatic restart, then surface the
// failure and release the lock so a fresh launch can take over.

let stackDeathWatchSeq = 0;
let stackRestartAttempts = 0;
const STACK_RESTART_LIMIT = 1;
/** A stack that stayed healthy this long earns a fresh restart budget — a crash
 *  long after startup is a new incident, not the auto-restart still failing. */
const STACK_STABILITY_MS = 60_000;
let stackStableTimer: ReturnType<typeof setTimeout> | null = null;

function clearStackStableTimer(): void {
  if (stackStableTimer) { clearTimeout(stackStableTimer); stackStableTimer = null; }
}

function armStackStableTimer(): void {
  clearStackStableTimer();
  stackStableTimer = setTimeout(() => { stackStableTimer = null; stackRestartAttempts = 0; }, STACK_STABILITY_MS);
}

function watchStackLiveness(): void {
  const handle = stack;
  if (!handle || !stackOwnedByShell) return;
  const seq = ++stackDeathWatchSeq;
  void handle.exited.then((code) => {
    if (seq !== stackDeathWatchSeq || quitConfirmed || stack !== handle) return;
    // F1 (review): the updater's stopStack now keeps the handle until its
    // stop resolved, so the exit it causes arrives while stackStopInFlight is
    // still true. That exit is a deliberate stop, not a crash — restarting
    // the backend here would revive it right before the installer swaps the
    // app. (If the stop fails, the flag drops and the handle stays live, so
    // a later unexpected exit still recovers.)
    if (stackStopInFlight) return;
    log(`stack exited unexpectedly while the window was open (exit ${code ?? "unknown"}); recovering`);
    void recoverStackAfterDeath(code);
  });
}

async function recoverStackAfterDeath(code: number | null): Promise<void> {
  clearStackStableTimer();
  if (stackRestartAttempts >= STACK_RESTART_LIMIT || quitConfirmed) {
    await surfaceBackendDead(code);
    return;
  }
  stackRestartAttempts += 1;
  log(`auto-restarting the backend (attempt ${stackRestartAttempts}/${STACK_RESTART_LIMIT})`);
  if (startupAttempts.inFlight) return;
  backendWatchSeq += 1;    // supersede any startup-timeout watch
  stackDeathWatchSeq += 1; // the restart arms its own fresh watch
  // [3175] startupFlow carries an overall deadline, so this recovery await is
  // bounded. A timeout surfaces through runStartupFlow (visible error + retry)
  // and the no-live-stack check below funnels recovery into surfaceBackendDead,
  // which releases the single-instance lock.
  await runStartupFlow(startupProxyEnv);
  // A restart that left no live stack means the crash reproduces on boot — do
  // not loop. Surface it and release the lock for a fresh launch instead.
  if (!quitConfirmed && !(stack && stackOwnedByShell && stack.running())) await surfaceBackendDead(code);
}

async function surfaceBackendDead(code: number | null): Promise<void> {
  // A specific startup failure (integrity gate, unpack error) was already
  // shown for this attempt: keep that message — the generic "backend stopped"
  // copy would overwrite the reason and the reinstall instruction (#2506).
  if (startupFailureSurfaced) {
    log("backend dead after a startup failure was already surfaced; keeping that message");
    app.releaseSingleInstanceLock();
    return;
  }
  log("backend recovery failed; surfacing the error and releasing the single-instance lock");
  const summary = summarizeStackFailure(code, stackErrTail);
  // showLoading starts an async loadFile; wait for the fresh loading page to
  // register its listener before pushing the error, or the stage is sent to
  // the outgoing document and dropped — leaving no failure reason or retry.
  try {
    await showLoading();
  } catch {
    // loadFile rejects if the loading page itself fails to load; still push
    // the stage and release the lock below.
  }
  pushStage("error", `后端服务已停止，自动重启未能恢复。${summary} 请关闭本窗口后重新启动 ScienceDiscovery，或打开日志查看原因。`);
  // The window is stuck on a dead origin; let a fresh launch acquire the lock
  // instead of being told it is a second instance.
  app.releaseSingleInstanceLock();
}

// --- daily startup flow (extracted so the loading page's retry reruns it) ------

let startupProxyEnv: NodeJS.ProcessEnv | null = null;
/** [3175] Generation guard for the single in-flight startup/recovery attempt. */
const startupAttempts = new AttemptGuard();
// [perf base fix] the wall-clock moment the user confirmed the data dir (or
// the non-wizard boot reached startupFlow). loadUi reports against this when
// set so wizard think-time never counts as "startup time" (see loadUi).
let startupFlowEnteredAt: number | null = null;

async function startupFlow(proxyEnv: NodeJS.ProcessEnv | null, attempt: number): Promise<void> {
  // [perf base fix] stamp the moment the startup work actually begins; the
  // wizard park-time before this moment is user think-time, not startup.
  startupFlowEnteredAt ??= Date.now();
  SD_PERF("startupFlow-enter");
  // [2506] A retry gets its own chance to surface a failure.
  startupFailureSurfaced = false;
  // [issue #2335] Resolve the data dir and the first-run flag BEFORE the
  // loading page loads. The page reads the flag synchronously while parsing
  // (preload.firstRun), so deciding it after showLoading() would render the
  // daily copy on a real first run — the exact reverse of the bug being fixed.
  // The page's own "connect" stage reporting also needs the step total, which
  // depends on the same flag.
  const dataDir = effectiveDataDir(process.env, persistedWizard);
  provisioningThisRun = !!(packaged && dataDir && needsUnpack(dataDir, packaged.resourcesPath));
  // [3175] One overall deadline covers every await during bootstrap/startup.
  // The old flow only bounded the post-spawn health wait; a hung pre-health
  // await (e.g. bootstrap in-place repair) froze the loading page forever.
  const deadline = new StartupDeadline("startup", startupBudgetMs(provisioningThisRun));
  // The window shows the local loading page while we probe and (if needed)
  // cold-start the stack; loadUi replaces it once healthy.
  void showLoading();
  // [U5c] The Seatbelt probe no longer runs here — it moved to app.whenReady
  // (probeSeatbeltOnce, before the wizard/startup fork) so the first-run
  // wizard path probes too. A failure blocks nothing in either flow: the
  // session flag above already carries it into darwinDirectEnv, and the
  // settings row is where the user reads it. The per-run confirmation door
  // stays armed regardless.
  SD_PERF("seatbelt-probe-prewired");
  pushStage("connect");
  const endpoints = await deadline.run("startupEndpoints", startupEndpoints(dataDir));
  if (!startupAttempts.isCurrent(attempt)) return;
  SD_PERF("startupEndpoints-done", `epoch=${endpoints.epoch ?? "env"} ui=${endpoints.ui}`);
  currentEndpoints = endpoints;
  const healthy = await ensureBackend(endpoints, proxyEnv, dataDir, attempt, deadline);
  if (!startupAttempts.isCurrent(attempt)) return;
  SD_PERF("ensureBackend-done", `healthy=${healthy}`);
  if (healthy && !quitConfirmed) {
    void loadUi(endpoints, readToken(dataDir));
    watchAgentReady(endpoints, dataDir);
    armStackStableTimer();
    watchStackLiveness();
    if (Notification.isSupported()) {
      new Notification({ title: "ScienceDiscovery", body: "后端已就绪" }).show();
    }
  }
  // An unhealthy backend no longer opens the auth fallback. That page is
  // reserved for real 401s (attachAuthFallback). The failure modes are
  // already surfaced on the loading page by ensureBackend: "slow" keeps
  // watching in the background and "error" offers a retry.
}

/** [About] The packaged build's identity, for the SPA's 设置 › 关于 page.
 *  The manifest wins; a dev checkout (no packaged resources) still answers
 *  `app.getVersion()` and the host platform, which are real values rather
 *  than a placeholder. */
ipcMain.handle("sd-shell:build-identity", () => buildIdentity(
  packaged?.resourcesPath ?? null,
  { appVersion: app.getVersion(), platform: process.platform },
));

ipcMain.on("sd-shell:first-run", (event) => {
  // Synchronous by design: the loading page reads this while parsing, before
  // its onLoadingStage listener exists (see preload.firstRun). Answering from
  // the memoised flags keeps it off the loadFile critical path.
  //
  // Returns the copy alongside the flag so the page has ONE source for its
  // strings (loadingCopy) instead of duplicating them in the markup — the
  // duplication is what makes the two halves drift apart.
  event.returnValue = { firstRun: provisioningThisRun, copy: loadingCopyThisRun() };
});

// One-click access to the shell log (first-run failures were undiagnosable
// without it). Opens <install>\logs in packaged builds — shell.log and
// install-diagnostics.log live there together. Service logs stay under
// <dataDir>\logs.
//
// [2506] Registered at MODULE scope, not inside registerWizardIpc(): the
// loading page shows this button on every "error" stage (preload.ts exposes
// wizard.openLogs on every page), and the daily branch never calls
// registerWizardIpc — so the integrity banner's "打开日志" was an inert
// channel on exactly the failing start it was written for.
ipcMain.handle("sd-shell:wizard-open-logs", async () => {
  const dir = shellLogDir();
  mkdirSync(dir, { recursive: true });
  // openPath failures are silent (returns an error string instead of
  // throwing), which once left a tester with zero feedback after clicking
  // the open-logs button. Surface them: the message names the folder so
  // the tester can still reach it by hand.
  const err = await electronShell.openPath(dir);
  if (err) {
    log(`open logs folder FAILED: ${dir} (${err})`);
    dialog.showErrorBox(
      "打开日志失败",
      `无法打开日志目录：\n${dir}\n\n${err}\n\n可手动打开上述路径查看 shell.log 与 install-diagnostics.log。`,
    );
    return dir;
  }
  logToDisk(`logs folder opened: ${dir} (service logs: ${join(effectiveDataDir(process.env, wizardData) ?? "?", "logs")})`);
  return dir;
});

ipcMain.handle("sd-shell:retry-backend", () => {
  if (startupAttempts.inFlight || wizardMode) return;
  backendWatchSeq += 1; // a manual retry supersedes any background watch
  stackRestartAttempts = 0; // a manual retry is a fresh recovery budget
  clearStackStableTimer();
  log("retry requested from the loading page");
  void runStartupFlow(startupProxyEnv);
});

// The renderer pulls the current JiuwenSwarm state once on mount because
// the first webContents.send races its listener registration.
ipcMain.handle("sd-shell:jiuwenswarm-get-state", () => lastJiuwenState);

// --- wizard backend orchestration ----------------------------------------------

/**
 * Ensure a stack bound to `dataDir` is running for the wizard's model step.
 * Resolution order: explicit dev URLs (assume provided) → reuse a healthy
 * stack whose API accepts this data dir's token (crash resume) → wait for a
 * recorded spawn that is still alive → spawn fresh on the first free epoch.
 */
async function startWizardBackend(dataDir: string, proxyEnv: NodeJS.ProcessEnv | null): Promise<void> {
  if (wizardBackendDir === dataDir
    && (wizardBackend.status === "starting" || wizardBackend.status === "healthy")) return;

  if (process.env.SD_SHELL_UI_URL || process.env.SD_SHELL_HEALTH_URL) {
    currentEndpoints = { ui: uiUrl(process.env), health: healthUrl(process.env, useJiuwenAdapter), epoch: null };
    wizardBackendDir = dataDir;
    wizardBackend = { status: "healthy", epoch: null };
    return;
  }

  const run = ++wizardEnsureRun;
  wizardBackendDir = dataDir;
  wizardBackend = { status: "starting", epoch: null };
  const settle = (status: WizardBackendStatus["status"], epoch: number | null, message?: string): void => {
    if (run !== wizardEnsureRun) return; // superseded by a newer ensure run
    wizardBackend = { status, epoch, ...(message ? { message } : {}) };
  };

  try {
    // 1. A healthy stack on our data dir (token-verified) → reuse.
    const token = readTokenForDir(dataDir);
    const ours = await findOurStack(token);
    if (ours !== null) {
      currentEndpoints = epochEndpoints(ours);
      settle("healthy", ours);
      log(`wizard: reusing running stack on epoch ${ours} (verified same data dir)`);
      return;
    }

    // 2. Previous spawn still alive (shell crashed mid-provision): wait for it
    //    instead of double-spawning onto the same data dir. Bound the wait by
    //    checking the epoch's ports are actually bound (guards against pid reuse).
    if (pidAlive(wizardData.stackPid) && wizardData.epoch !== undefined) {
      const p = portsForEpoch(wizardData.epoch);
      // The full port set (memory-graph/evolve included) makes the liveness
      // signal stronger against pid reuse.
      const anyBound = !(await isPortFree(p.publicPort))
        || !(await isPortFree(p.runnerPort))
        || (useJiuwenAdapter && !(await isPortFree(p.legacyPort)))
        || !(await isPortFree(p.memoryGraphPort))
        || !(await isPortFree(p.evolvePort));
      if (anyBound) {
        currentEndpoints = epochEndpoints(wizardData.epoch);
        log(`wizard: waiting for recorded spawn (pid ${wizardData.stackPid}, epoch ${wizardData.epoch})`);
        if (await waitHealthy(healthUrlForPorts(p, useJiuwenAdapter), WIZARD_BACKEND_TIMEOUT_MS, fetch)) {
          settle("healthy", wizardData.epoch);
          return;
        }
        log("wizard: recorded spawn never became healthy; respawning");
        // Reap the spawn we gave up on — it runs on OUR data dir (recorded
        // by a previous run of this app), so leaving it alive leaks its
        // epoch ports and data-dir locks into every later session.
        const stalePid = wizardData.stackPid;
        if (stalePid) await killStackTree(stalePid, log);
      }
    }

    // 3. Stop a stack we own (failed leftover, or the dir changed via the wizard's back button).
    if (stack && stackOwnedByShell) {
      const old = stack;
      stack = null;
      stackOwnedByShell = false;
      stackDir = null;
      log("wizard: stopping previously owned stack before ensuring a fresh one");
      void old.stop();
    }

    // 4. Spawn fresh.
    const repoRoot = resolveRepoRoot(process.env, shellDir, packagedRoot);
    if (!existsSync(join(repoRoot, "scripts", "start-stack.mjs"))) {
      settle("failed", null, `未找到后端入口：${join(repoRoot, "scripts", "start-stack.mjs")}`);
      return;
    }
    // Bind semantics (isPortBindFree) — same reasoning as startupEndpoints;
    // the wizard's fresh spawn must not get a TIME_WAIT port.
    const free = await firstFreeEpoch(isPortBindFree, MAX_PORT_EPOCH, useJiuwenAdapter);
    const epoch = free ?? 0;
    const ports = portsForEpoch(epoch);
    const loopbackGuard: NodeJS.ProcessEnv = proxyEnv ? {} : {
      NO_PROXY: "localhost,127.0.0.1",
      no_proxy: "localhost,127.0.0.1",
    };
    // Default to in-place venvs and lazy JiuwenSwarm so first/cold start
    // reaches the main UI in ~10-20s instead of minutes. Set on the current
    // process too: bootstrapPackaged reads process.env to decide the unpack
    // path, while the stack child inherits them through extraEnv.
    // [mac-desktop] W22: darwin NEVER sets IN_PLACE (bundle writes break the
    // codesign seal — see the comment at the other spawn site above).
    const inplaceEnv: NodeJS.ProcessEnv = IS_DARWIN ? {} : {
      SCIENCE_AGENT_IN_PLACE_ENVS: "1",
      SCIENCE_AGENT_LAZY_JIUWEN: "1",
    };
    Object.assign(process.env, inplaceEnv);
    // Record the mode the stack is actually spawned with — the loading page's
    // countdown and copy depend on whether jiuwenswarm blocks the window.
    lazyJiuwenThisRun = inplaceEnv.SCIENCE_AGENT_LAZY_JIUWEN === "1";
    const macosGuiPath = IS_DARWIN ? await resolveMacosGuiPath(process.env) : undefined;
    if (macosGuiPath) process.env.PATH = macosGuiPath;
    const extraEnv: NodeJS.ProcessEnv = {
      SCIENCE_DISCOVERY_DATA_DIR: dataDir,
      ...(macosGuiPath ? { PATH: macosGuiPath } : {}),
      ...stackEnvForPorts(ports, process.env.SCIENCE_AGENT_RUNNER_HOST),
      ...loopbackGuard,
      ...(proxyEnv ?? {}),
      ...inplaceEnv,
      ...accountsEnv(),
      ...skillHubEnv(),
      // [mac-direct] same pair as the daily-start spawn site above.
      ...darwinDirectEnv(),
    };
    if (packaged) {
      provisioningThisRun = needsUnpack(dataDir, packaged.resourcesPath);
      // [3175] The wizard bootstrap has the same unbounded fs awaits as the
      // shared startup path; a deadline timeout rejects into the catch below
      // and settles the wizard's visible failed/retry state instead of hanging.
      // Its guarded logger keeps shell.log complete while stopping late
      // progress from a timed-out/superseded ensure run from updating stages.
      const bootstrapDeadline = new StartupDeadline("wizard", startupBudgetMs(provisioningThisRun));
      const bootstrapLog = guardedStageLog(
        () => run === wizardEnsureRun && !bootstrapDeadline.expired(),
      );
      await bootstrapDeadline.run("bootstrapPackaged", bootstrapPackaged(packaged, dataDir, bootstrapLog));
      if (run !== wizardEnsureRun) return; // superseded while bootstrapping
      Object.assign(extraEnv, packagedEnv(packaged, dataDir));
    }
    stackErrTail.length = 0; // per-spawn failure tail
    const handle = spawnStack(process.execPath, repoRoot, extraEnv, stageAwareLog);
    startConsoleSweep(); // hide any stray console window (see sweep docs)
    stack = handle;
    stackOwnedByShell = true;
    stackDir = dataDir;
    wizardData = { ...wizardData, epoch, stackPid: handle.pid ?? undefined };
    saveWizardState(app.getPath("userData"), wizardData);
    currentEndpoints = epochEndpoints(epoch);
    // Fail fast when the stack process dies. Previously the wizard polled
    // the health port for the full 1200s budget while start-stack had
    // already fail-fasted (observed: 654s frozen on "step 8" with zero
    // feedback). The stderr tail names the failing step.
    const up = await waitHealthyOrExited(handle, healthUrlForPorts(ports, useJiuwenAdapter), WIZARD_BACKEND_TIMEOUT_MS, fetch);
    if (up.kind === "healthy") {
      settle("healthy", epoch);
      log(`wizard: backend healthy on epoch ${epoch}`);
      return;
    }
    if (up.kind === "exited") {
      log("wizard: stack process exited before becoming healthy; failing fast");
      settle(
        "failed",
        epoch,
        `${summarizeStackFailure(up.code, stackErrTail)}。可点「重试」；若反复失败请打开日志查看卡在哪个服务。`,
      );
      return;
    }
    // Do NOT stop the stack on timeout — on slow disks first-run provisioning
    // legitimately outgrows the budget, and killing it forces a full redo.
    // Leave it running: the retry button adopts it via findOurStack
    // (token-verified) the moment it turns healthy; step 3 below still
    // replaces it if it is genuinely wedged.
    log("wizard: backend did not become healthy in time; leaving it running for the retry to adopt");
    // The API answers /api/health fast even while degraded (bounded
    // component checks), so one final snapshot names the state for field
    // debugging — "starting" vs "unreachable" vs a component-level answer,
    // no data-dir api.log needed.
    const snapshot = await probeHealthSnapshot(healthUrlForPorts(ports, useJiuwenAdapter));
    log(`wizard: final health probe: ${snapshot}`);
    settle(
      "failed",
      epoch,
      "后端未在预期时间内就绪——首次环境准备在慢速磁盘上可能需要 15-20 分钟，它仍在后台继续准备。"
      + "请稍候几分钟再点\"重试\"（会自动接管已准备好的环境）；若反复失败请打开日志查看卡在哪个服务。"
      + (snapshot ? `最后探测：${snapshot}` : ""),
    );
  } catch (err) {
    settle("failed", null, String((err as Error)?.message ?? err));
  }
}

/** API base for wizard calls: the UI origin (adapter forwards /api/* to the
 * control API — works in both stack modes; the browser does the same). */
function wizardApiBase(): string | null {
  if (!currentEndpoints) return null;
  return new URL(currentEndpoints.ui).origin;
}

/** Runner health base for the self-check; null when unknown (explicit URLs). */
function wizardRunnerBase(): string | null {
  if (!currentEndpoints) return null;
  if (currentEndpoints.epoch !== null) {
    return `http://127.0.0.1:${4311 + currentEndpoints.epoch}`;
  }
  return process.env.SD_SHELL_RUNNER_URL ?? null;
}

function wizardToken(): string {
  return readToken(wizardData.dataDir ?? null) ?? "";
}

function registerWizardIpc(proxyEnv: NodeJS.ProcessEnv | null): void {
  const userData = app.getPath("userData");

  ipcMain.handle("sd-shell:wizard-get-state", () => ({
    step: wizardData.step,
    dataDir: wizardData.dataDir ?? null,
    defaultDataDir: defaultDataDir(process.env),
  }));

  ipcMain.handle("sd-shell:wizard-browse-dir", async () => {
    if (!mainWindow) return null;
    const picked = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory", "createDirectory"] });
    return picked.canceled ? null : picked.filePaths[0] ?? null;
  });

  ipcMain.handle("sd-shell:wizard-check-dir",
    (_event, path: unknown) => probeDataDir(String(path ?? ""), installRootForWizard()));

  ipcMain.handle("sd-shell:wizard-confirm-dir", async (_event, path: unknown) => {
    // #2913 re-entry guard: a second confirmation arriving while the first
    // one's startup flow is still in flight must be a no-op. Everything below
    // up to `startupFlowInFlight = true` is synchronous, so the flag is
    // already set when a same-tick concurrent call gets here. `!wizardMode`
    // also covers a late confirm after the wizard handed off (or a second
    // window): it must not rewrite the persisted state or start a third flow.
    // The guard mirrors `sd-shell:retry-backend`'s `startupFlowInFlight ||
    // wizardMode` pattern, inverted to the same no-op result.
    if (startupFlowInFlight || !wizardMode) return { ok: true, takeover: true };
    const clean = String(path ?? "").trim();
    if (!clean) return { ok: false, message: "路径不能为空。" };
    // [SD-PERF-③] The START of the no-user-data cold start. The owner hand-
    // times this span from the click on 「下一步」 to 「自定义模型配置」 appearing
    // (18 s on the 2026-12-14 install), and neither end existed as an event:
    // `wizard-mode-enter` fires when the wizard OPENS (before the user reads
    // or types anything) and `UI-PAINTED` fires at the far end, so subtracting
    // the two folded in however long a person sat on the wizard page.
    //
    // Stamped here, at the top of the handler, because this is the moment the
    // click has actually reached the main process — the renderer's own click
    // handler runs before the IPC round trip and would date the line earlier
    // than the work it measures.
    //
    // The path is NOT interpolated verbatim: it is renderer-supplied text, and
    // a value carrying a newline would let the renderer forge a second `[perf]`
    // line in shell.log — the exact shape the `screen` whitelist on
    // `sd-shell:ui-painted` refuses. Newlines become spaces and the value is
    // length-capped, which keeps the line greppable and single.
    SD_PERF("wizard-next-click", `dataDir=${clean.replace(/[\r\n]+/g, " ").slice(0, 260)}`);
    const check = probeDataDir(clean, installRootForWizard());
    if (!check.ok) return { ok: false, message: check.reason ?? "目录不可用。" };
    // Confirm-time creation: the input probe is deliberately mkdir-free
    // (probeWritableWithoutMkdir — it runs on half-typed values every 400ms),
    // so THIS is where the chosen dir first comes to exist on disk. Matches
    // the page copy "确认后将在选定的目录准备运行环境". ensureWritableDir
    // re-probes writability on the real dir (a file squatting on the target
    // was invisible to the read-only probe and fails here with a truthful
    // message instead of after the wizard state was already saved).
    if (!ensureWritableDir(clean)) {
      return { ok: false, message: "目录创建失败（请检查权限或杀毒软件）。" };
    }
    // Wizard half-takeover: confirming the data dir is all the shell wizard
    // still owns — the SPA takes over model config and boot waiting from
    // here. Mark the wizard done and hand the window to the normal startup
    // flow (loading page → ensureBackend → loadUi + watchAgentReady);
    // ensureBackend spawns the stack for this fresh data dir itself, so no
    // startWizardBackend here (that would race the flow's own spawn into a
    // double stack).
    wizardData = { step: "done", dataDir: clean, completedAt: new Date().toISOString() };
    saveWizardState(userData, wizardData);
    // Without this sync, startupFlow read the stale in-memory persistedWizard
    // (null on first run) → effectiveDataDir=null → the stack spawned on the
    // install-tree default dir while loadUi injected a token read from yet
    // another dir → every API call 401'd into the token fallback page on the
    // FIRST run of a fresh install (fine after a restart, which re-loaded the
    // persisted state). wizard-finish/skip-model already had this sync;
    // confirm-dir took over the "done" transition later and missed it.
    persistedWizard = wizardData;
    wizardMode = false;
    startupProxyEnv = proxyEnv;
    void runStartupFlow(proxyEnv);
    return { ok: true, takeover: true };
  });

  ipcMain.handle("sd-shell:wizard-backend-status", () => wizardBackend);

  ipcMain.handle("sd-shell:wizard-backend-retry", (_event, path: unknown) => {
    const dir = String(path ?? wizardData.dataDir ?? "").trim();
    if (!dir) return { ok: false };
    if (wizardBackend.status === "starting") return { ok: true }; // already ensuring
    void startWizardBackend(dir, proxyEnv);
    return { ok: true };
  });

  // [U5c] The wizard's self-check no longer carries the Seatbelt verdict:
  // the check's one job now is the backend stack (api/runner/model), and
  // sandbox health lives in 设置 › 连接 › 沙箱网络's status row alone (owner decision
  // 2026-11-23: 初始化不拦截不提示，沙箱监测只在设置). The probe itself moved
  // to app.whenReady (probeSeatbeltOnce), so both the wizard flow and the
  // daily flow share the session's single answer.
  ipcMain.handle("sd-shell:wizard-self-check", async () => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    return runSelfCheck(base, wizardToken(), wizardRunnerBase(), fetch);
  });

  // Optional model configuration after backend self-check passes.
  // The wizard page presents a simplified model-connect form and saves the
  // configured provider/model through the same backend endpoints the main
  // UI uses, so the setting is immediately available in the main app.
  ipcMain.handle("sd-shell:wizard-list-provider-presets", async () => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    const res = await fetch(`${base}/api/providers`, {
      headers: { authorization: `Bearer ${wizardToken()}` },
    });
    if (!res.ok) throw new Error("无法获取模型提供商列表");
    return res.json();
  });

  ipcMain.handle("sd-shell:wizard-preview-provider-models", async (_event, body: unknown) => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    const res = await fetch(`${base}/api/providers/preview-models`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${wizardToken()}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`获取模型列表失败：${text || res.statusText}`);
    }
    return res.json();
  });

  ipcMain.handle("sd-shell:wizard-create-provider", async (_event, body: unknown) => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    const res = await fetch(`${base}/api/providers`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${wizardToken()}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`创建模型提供商失败：${text || res.statusText}`);
    }
    return res.json();
  });

  ipcMain.handle("sd-shell:wizard-update-provider", async (_event, providerId: unknown, body: unknown) => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    const id = String(providerId ?? "");
    const res = await fetch(`${base}/api/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${wizardToken()}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`更新模型提供商失败：${text || res.statusText}`);
    }
    return res.json();
  });

  ipcMain.handle("sd-shell:wizard-add-provider-model", async (_event, providerId: unknown, body: unknown) => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    const id = String(providerId ?? "");
    const res = await fetch(`${base}/api/providers/${encodeURIComponent(id)}/models`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${wizardToken()}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`添加模型失败：${text || res.statusText}`);
    }
    return res.json();
  });

  ipcMain.handle("sd-shell:wizard-test-model", async (_event, modelId: unknown) => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    const id = String(modelId ?? "");
    const res = await fetch(`${base}/api/models/${encodeURIComponent(id)}/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${wizardToken()}` },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`测试模型失败：${text || res.statusText}`);
    }
    return res.json();
  });

  ipcMain.handle("sd-shell:wizard-set-default-model", async (_event, modelId: unknown) => {
    const base = wizardApiBase();
    if (!base) throw new Error("后端尚未就绪，请稍候重试。");
    const id = String(modelId ?? "");
    const getRes = await fetch(`${base}/api/settings`, { headers: { authorization: `Bearer ${wizardToken()}` } });
    let overrides: Record<string, unknown> = {};
    if (getRes.ok) {
      const settings = await getRes.json() as { overrides?: Record<string, unknown> };
      overrides = settings.overrides ?? {};
    }
    const res = await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${wizardToken()}` },
      body: JSON.stringify({ ...overrides, modelId: id }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`设置默认模型失败：${text || res.statusText}`);
    }
    return res.json();
  });

  /** Skip model configuration and complete the wizard. */
  ipcMain.handle("sd-shell:wizard-skip-model", () => {
    wizardData = { step: "done", dataDir: wizardData.dataDir, completedAt: new Date().toISOString() };
    saveWizardState(userData, wizardData);
    persistedWizard = wizardData;
    wizardMode = false;
    if (currentEndpoints) {
      void loadUi(currentEndpoints, readToken(wizardData.dataDir ?? null));
      // The wizard paths loaded the UI without ever starting the
      // JiuwenSwarm readiness watch, so the renderer never received a state
      // and the composer stayed disabled forever (the "starting" card never
      // cleared).
      watchAgentReady(currentEndpoints, wizardData.dataDir ?? null);
    }
  });

  ipcMain.handle("sd-shell:wizard-finish", () => {
    wizardData = { step: "done", dataDir: wizardData.dataDir, completedAt: new Date().toISOString() };
    saveWizardState(userData, wizardData);
    persistedWizard = wizardData;
    wizardMode = false;
    if (currentEndpoints) {
      void loadUi(currentEndpoints, readToken(wizardData.dataDir ?? null));
      // See wizard-skip-model above.
      watchAgentReady(currentEndpoints, wizardData.dataDir ?? null);
    }
  });
}

// --- window / menu / tray --------------------------------------------------------

/** Saved bounds made reachable on the displays attached right now (#3058). */
function placeBoundsOnAttachedDisplays(bounds: WindowBounds): WindowBounds {
  return visibleWindowBounds(
    bounds,
    screen.getAllDisplays().map((display) => ({ workArea: display.workArea })),
    screen.getPrimaryDisplay().workArea,
  );
}

/** Pull an existing main window back when it no longer sits on any display. */
function keepMainWindowOnScreen(): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
  const bounds = mainWindow.getBounds();
  const placed = placeBoundsOnAttachedDisplays(bounds);
  if (placed.x !== undefined && placed.y !== undefined && (placed.x !== bounds.x || placed.y !== bounds.y)) {
    mainWindow.setPosition(placed.x, placed.y);
  }
}

function createWindow(): void {
  const restored = loadWindowState(app.getPath("userData"));
  // A window last closed on a monitor that has since been disconnected would
  // be created off-screen and unreachable (#3058): clamp x/y back onto the
  // primary display's work area and persist the corrected position.
  const state = placeBoundsOnAttachedDisplays(restored);
  if (state.x !== restored.x || state.y !== restored.y) {
    log(`window-state: restored position (${restored.x ?? "auto"},${restored.y ?? "auto"}) is off-screen; placing at (${state.x},${state.y})`);
    saveWindowState(app.getPath("userData"), state);
  }
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 640,
    title: "ScienceDiscovery",
    backgroundColor: "#f5f6f8",
    webPreferences: {
      preload: join(distDir, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // The sandboxed preload keeps full access to contextBridge/ipcRenderer
      // and the DOM storage it needs; it imports nothing else, so the
      // renderer runs with zero Node reach of any kind.
      sandbox: true,
    },
  });
  // Every http(s) link outside the app leaves for the system browser; the
  // app's own origin and the shell pages keep navigating in this window.
  // Installed before the first load so no entry point can be missed.
  installShellNavigation(mainWindow.webContents, {
    distDir,
    uiUrl: () => currentEndpoints?.ui ?? null,
    openExternal: (url) => electronShell.openExternal(url),
    log: logToDisk,
  });
  // Renderer console errors → shell.log. An e2e run caught a renderer crash
  // (null deref in enterStep2 froze the wizard) while every backend log
  // looked healthy — off the dev machine that failure mode is invisible in
  // the three-file diagnostic kit. Capture console warnings/errors,
  // renderer crashes, and load failures.
  mainWindow.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    if (level >= 2) { // 0 verbose, 1 info, 2 warning, 3 error
      logToDisk(`[renderer:${level === 3 ? "error" : "warn"}] ${message} (${sourceId}:${line})`);
    }
  });
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    logToDisk(`[renderer:gone] reason=${details.reason} exitCode=${details.exitCode ?? ""}`);
    // The renderer will never send its own streamAbort: close every open export and
    // delete the partial archive (#1216 F5).
    exportStreams.abortAll();
  });
  mainWindow.webContents.on("destroyed", () => { exportStreams.abortAll(); });
  // [W27] window.open from the SPA: MCP OAuth (McpServers.tsx opens a sized
  // popup and navigates it to the provider) and the feedback dialog
  // (about:blank tab, then location.replace) both depend on the call returning
  // a real window — a blanket deny would break them. Allow the popup but
  // confine it to a plain browser window (no node integration), and send
  // everything that is not the popup-placeholder itself to the system
  // browser. Note the main window's own full-page navigations are
  // deliberately NOT guarded: the HUAWEI sign-in flow navigates the main
  // window to the accounts service and back via returnUrl — that is the
  // product design, and the W27 reload loop (a mis-built bundle navigating
  // to a same-origin path the SPA fallback swallowed) is caught one layer
  // up, by the App's /v1 misroute guard + the assemble-time bundle check.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url === "about:blank") {
      const options: Electron.BrowserWindowConstructorOptions = { webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } };
      return { action: "allow", overrideBrowserWindowOptions: options };
    }
    log(`[nav-guard] refusing window.open to ${url}; opening externally`);
    void electronShell.openExternal(url).catch(() => undefined);
    return { action: "deny" };
  });
  // First-run race: the health gate watches the control API (4410), but the
  // ui origin (4310 adapter) binds several seconds later on cold machines —
  // the first loadURL died with ERR_CONNECTION_REFUSED and the window sat
  // on the dead error page until a manual reload. Retry the same URL (token
  // fragment included) until the adapter binds or the budget runs out; then
  // fall back to the loading page, which offers a manual retry.
  const window = mainWindow;
  window.webContents.on("did-finish-load", () => {
    // [W41] Re-send the card: the updater's first push fires before this
    // page (and therefore the overlay's listener) exists. Also covers a
    // reload — the phase lives in the main process, so the card comes back
    // exactly as it was, without re-checking the feed. A window that has
    // been replaced no longer speaks for the UI, so it stays out.
    if (window === mainWindow && lastUpdateCard) {
      window.webContents.send("sd-shell:update-card", lastUpdateCard);
    }
  });
  window.webContents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    logToDisk(`[renderer:load-fail] ${code} ${desc} ${url}`);
    if (window !== mainWindow || !currentEndpoints || !shouldRetryUiLoad(code, url, isMainFrame === true, currentEndpoints.ui)) return;
    if (uiLoadRetries >= UI_LOAD_RETRY_LIMIT) {
      logToDisk(`[renderer:load-fail] ui origin still refusing after ${uiLoadRetries} retries; back to loading page`);
      // Pass the initial error with the navigation so it survives an aborted
      // Chromium error-page load and is rendered without waiting for IPC.
      void showLoading(true).catch(() => { /* the window may have closed during navigation */ });
      return;
    }
    if (uiLoadRetryTimer) return;
    uiLoadRetries += 1;
    const waitMs = uiLoadRetryDelayMs(uiLoadRetries);
    logToDisk(`[renderer:load-fail] ui origin not up yet; retry #${uiLoadRetries} in ${waitMs}ms`);
    uiLoadRetryTimer = setTimeout(() => {
      uiLoadRetryTimer = undefined;
      if (window !== mainWindow || quitConfirmed) return;
      navigateUi(window, url);
    }, waitMs);
  });
  if (state.maximized) mainWindow.maximize();

  mainWindow.on("close", event => {
    if (!quitConfirmed && tray) {
      // Hide to tray; full running-task confirmation is out of scope here.
      event.preventDefault();
      mainWindow?.hide();
      return;
    }
    const [width, height] = mainWindow?.getSize() ?? [state.width, state.height];
    const [x, y] = mainWindow?.getPosition() ?? [state.x, state.y];
    saveWindowState(app.getPath("userData"), {
      width, height, x, y, maximized: mainWindow?.isMaximized() === true,
    });
  });
  mainWindow.on("closed", () => { resetUiLoadRetries(); mainWindow = null; });
}

/**
 * Auth fallback: a 401 from the API means the token is wrong/expired. The
 * web app calls /api/* on ITS OWN origin (relative fetch, auth.ts:56) — the
 * UI origin — so watch both it and the control-API origin (watching only
 * the health origin missed renderer-origin 401s).
 */
function attachAuthFallback(endpoints: Endpoints): void {
  if (!mainWindow) return;
  const origins = [new URL(endpoints.ui).origin, new URL(endpoints.health).origin];
  const urls = origins.map(origin => `${origin}/*`);
  mainWindow.webContents.session.webRequest.onHeadersReceived({ urls }, (details, callback) => {
    if (details.statusCode === 401 && !details.url.includes("/health")) {
      log(`401 from ${details.url}; switching to token fallback page`);
      showFallback();
    }
    callback({ responseHeaders: details.responseHeaders });
  });
}

function buildTray(): void {
  // darwin: no system-tray culture (top-level v1 decision) — quitting and
  // window management live in the Dock + application menu. Guard INSIDE the
  // builder so no future call site can resurrect the tray on darwin.
  if (!wantsTray(IS_DARWIN ? "darwin" : "win32")) return;
  // Real icon from the bundled dist/icon.png (build.mjs copies
  // build/icon-256.png there; electron-builder packs dist/ into the asar).
  // Windows auto-scales for the tray; the old inline 16x16 blue square was
  // invisible on dark taskbars ("no icon when minimized").
  const img = nativeImage.createFromPath(join(distDir, "icon.png"));
  if (!img.isEmpty()) {
    tray = new Tray(img);
  } else {
    // Defensive fallback (icon missing from an unexpected layout): the
    // former placeholder so the tray still works at all.
    tray = new Tray(nativeImage.createFromDataURL(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAOklEQVR4nGNgGAWDHjAyMDAw/P//nxGXAkZGxv+45BhwaUZXhE0jIz5T8LmMEZ8p+ACG5v///zPCTAYAAP//j7oD8F2L0jgAAAAASUVORK5CYII=",
    ));
  }
  tray.setToolTip("ScienceDiscovery");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开 ScienceDiscovery", click: () => openMainWindow() },
    { type: "separator" },
    { label: "退出（并停止后端）", click: () => { quitConfirmed = true; app.quit(); } },
  ]));
  tray.on("click", () => openMainWindow());
}

/** Show (or recreate) the main window with the current content. */
function openMainWindow(): void {
  if (BrowserWindow.getAllWindows().length > 0) {
    keepMainWindowOnScreen();
    mainWindow?.show();
    mainWindow?.focus();
    return;
  }
  createWindow();
  if (wizardMode) {
    void mainWindow?.loadFile(join(distDir, "wizard.html"));
  } else if (currentEndpoints) {
    const dataDir = effectiveDataDir(process.env, persistedWizard);
    void loadUi(currentEndpoints, readToken(dataDir));
    // See wizard-skip-model; window recreation went through loadUi without
    // the readiness watch too.
    watchAgentReady(currentEndpoints, dataDir);
  } else {
    // No endpoints yet (window closed during startup): the whenReady flow is
    // still working — show the loading page until it loads the UI or fallback.
    void showLoading();
  }
}

ipcMain.handle("sd-shell:save-token", async (_event, token: string) => {
  const clean = String(token ?? "").trim();
  if (!clean) return false;
  const dataDir = effectiveDataDir(process.env, persistedWizard);
  persistToken(clean, dataDir);
  if (currentEndpoints) {
    void loadUi(currentEndpoints, clean);
    // See wizard-skip-model; the fallback reconnect path also loaded the UI
    // without the readiness watch.
    watchAgentReady(currentEndpoints, dataDir);
  }
  return true;
});

// F13: the SPA reports its locale choice so shell-owned surfaces could
// follow it (the original consumer — the fail-closed page — is retired;
// the handler keeps the bridge contract stable and mirrors best-effort).
ipcMain.handle("sd-shell:report-locale", (_event, locale: unknown) => {
  if (locale === "zh-CN" || locale === "en") {
    writeShellLocale(locale);
    // [W41] A language switch repaints the visible update card with the new
    // copy — the update surface is shell-owned, so the SPA's choice has to
    // reach it explicitly. No-op while nothing is offered.
    updateCardRepaint?.();
  }
  return true;
});

// [W41] The card overlay's two buttons, from the shell overlay (preload.ts).
// Both are fire-and-forget: the updater owns the phase machine and pushes
// the new model back, so the renderer never holds update state of its own.
ipcMain.handle("sd-shell:update-card-action", () => {
  updateCardAction?.();
  return true;
});
ipcMain.handle("sd-shell:update-card-dismiss", () => {
  updateCardDismiss?.();
  return true;
});
/** Pull once on mount — the overlay subscribes after the first push. */
ipcMain.handle("sd-shell:update-card-get", () => lastUpdateCard);

// [W42] 设置 › 通用 ›「检查更新」. The click records "checking" immediately so
// the page can paint a pending state, then the updater's onCheckResult
// overwrites it. Both halves live here because the probe resolves in the
// main process; the renderer only asks and then polls once.
ipcMain.handle("sd-shell:update-check-now", () => {
  if (updateCheckNow === null) {
    // Dev build / updater not armed: answer honestly rather than pretending.
    return { kind: "error", reason: "inactive" } satisfies CheckResult;
  }
  lastCheckResult = null;
  lastCheckStep = null;
  updateCheckNow();
  return null;
});
ipcMain.handle("sd-shell:update-check-result", () => lastCheckResult);
// [W45] Step of the running check, for the settings row's narration. Null
// once the verdict landed, so the renderer stops narrating on its own without
// a second piece of state to keep in sync.
ipcMain.handle("sd-shell:update-check-progress", () => lastCheckStep);
// Option A: 设置 › 关于 › 更新渠道. The setter is registered by
// setupAutoUpdate; dev builds (updater not armed) still persist the choice.
ipcMain.handle("sd-shell:update-channel-get", () => updateChannelStore.read());
ipcMain.handle("sd-shell:update-channel-set", (_event, value: unknown) => {
  const channel = parseUpdateChannel(value);
  if (channel === null) throw new Error(`invalid update channel: ${String(value)}`);
  if (updateChannelSet !== null) return updateChannelSet(channel);
  updateChannelStore.write(channel);
  return { ok: true, channel };
});

// [SD-PERF] The renderer says "the loading page is gone, the first real
// screen is drawn" — the moment a user would call "the app is open". This is
// the only event that marks it: `loadUi-loadURL` is stamped BEFORE navigateUi
// and therefore marks the moment the UI ADDRESS started loading, after which
// the frontend still fetches its bundle plus /api/models, /api/settings and
// /api/providers. `AGENT-READY` is the other end of the same launch but means
// "the agent cluster is reachable" — a different question, answered by an
// independent poll (watchAgentReady) that runs in parallel with loadUi.
//
// The pair is deliberately shell-domain and same-origin as module-load, so
// `ui-ready` subtracts offsets exactly (no wall-clock crossing). Once per
// launch: a window reload re-renders the SPA and the renderer reports again,
// so only the FIRST report in this process is stamped — the second belongs to
// a reload, and `real-install-report.mjs` already cuts reload tails at the
// second `loadUi`. Reporting twice would put a second UI-PAINTED after the
// first launch's pair and let the reader misread it.
let uiPaintedReported = false;
ipcMain.handle("sd-shell:ui-painted", (_event, screen?: unknown) => {
  if (uiPaintedReported) return true;
  uiPaintedReported = true;
  // WHICH screen was painted rides along, because the two usable boot states
  // answer two different measurements. A machine with NO user data lands on
  // 「自定义模型配置」 (`setup`) and a warm start lands on the workspace
  // (`ready`); the owner's two hand-timed cold starts stop at those two
  // different screens (18 s to the model-config page, 15.04 s to the chat UI).
  // Without the label a single `UI-PAINTED` cannot tell them apart, and a
  // no-data run's number would be read as a warm-start number.
  //
  // `screen` is untrusted renderer input, so it is whitelisted rather than
  // interpolated: a renderer that sent a newline could otherwise forge a line
  // in shell.log.
  const which = screen === "setup" || screen === "ready" ? screen : "unknown";
  SD_PERF("UI-PAINTED", `screen=${which}`);
  return true;
});

// --- account session: OS-keychain-backed storage -----------------------------
// The renderer's `localStorage` would hold the 30-day refresh token in clear
// text, where any renderer script could read it. The session therefore lives in
// one file under userData, encrypted with Electron's safeStorage (DPAPI /
// Keychain / libsecret), and only the preload can ask for it.
const ACCOUNT_SESSION_FILE = "account-session.bin";
const ACCOUNT_SESSION_MAX_VALUE = 64 * 1024;
const ACCOUNT_SESSION_MAX_KEY = 128;

function accountSessionPath(): string {
  return join(app.getPath("userData"), ACCOUNT_SESSION_FILE);
}

function readAccountSessionStore(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(accountSessionPath(), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const store: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") store[key] = value;
    }
    return store;
  } catch {
    // A missing, corrupt or unreadable file reads as "signed out".
    return {};
  }
}

function writeAccountSessionStore(store: Record<string, string>): void {
  const path = accountSessionPath();
  mkdirSync(dirname(path), { recursive: true });
  // 0600: only this OS user may read the ciphertext, matching the secrets file.
  writeFileSync(path, JSON.stringify(store), { encoding: "utf8", mode: 0o600 });
}

function accountSessionKey(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= ACCOUNT_SESSION_MAX_KEY ? value : null;
}

ipcMain.on("sd-shell:account-session-read", (event, key: unknown) => {
  const name = accountSessionKey(key);
  if (!name || !safeStorage.isEncryptionAvailable()) {
    event.returnValue = null;
    return;
  }
  const sealed = readAccountSessionStore()[name];
  if (!sealed) {
    event.returnValue = null;
    return;
  }
  try {
    event.returnValue = safeStorage.decryptString(Buffer.from(sealed, "base64"));
  } catch {
    event.returnValue = null;
  }
});

ipcMain.on("sd-shell:account-session-write", (event, key: unknown, value: unknown) => {
  event.returnValue = false;
  const name = accountSessionKey(key);
  if (!name || typeof value !== "string" || value.length > ACCOUNT_SESSION_MAX_VALUE) return;
  if (!safeStorage.isEncryptionAvailable()) return;
  try {
    const store = readAccountSessionStore();
    store[name] = safeStorage.encryptString(value).toString("base64");
    writeAccountSessionStore(store);
    event.returnValue = true;
  } catch {
    event.returnValue = false;
  }
});

ipcMain.on("sd-shell:account-session-remove", (event, key: unknown) => {
  event.returnValue = false;
  const name = accountSessionKey(key);
  if (!name) return;
  try {
    const store = readAccountSessionStore();
    if (name in store) {
      delete store[name];
      writeAccountSessionStore(store);
    }
    event.returnValue = true;
  } catch {
    event.returnValue = false;
  }
});

// --- HUAWEI sign-in in the system browser ------------------------------------
// The renderer asks for a callback URL, builds the account-service sign-in URL
// with it as `returnUrl`, and has the shell open that URL in the system
// browser. The account service only redirects to an allowed http(s) origin; the
// deployed service allows `http://127.0.0.1:*`, so the shell receives the
// single-use ticket on its own one-shot server and forwards it to the renderer.
const signInFlows = new SignInFlowController();

function stopSignInCallback(flowId?: string): void {
  signInFlows.cancel(flowId);
}

async function beginSignInCallback(): Promise<{ flowId: string; callbackUrl: string }> {
  const attempt = signInFlows.beginAttempt();
  let server: SignInCallbackServer;
  try {
    server = await startSignInCallbackServer({
      log,
      onResult: (result) => {
        // Only the active flow may clear the handle or reach the renderer; a
        // late result from an older flow must leave the newer flow untouched.
        if (!signInFlows.take(result.flowId)) return;
        try {
          mainWindow?.webContents.send("sd-shell:account-signin-result", result);
        } catch {
          // The window closed while the browser was still signing in; the next
          // launch reads the stored session instead.
        }
      },
    });
  } catch (error) {
    if (!signInFlows.isCurrentAttempt(attempt)) {
      throw new Error("account sign-in flow was superseded");
    }
    throw error;
  }
  if (!signInFlows.activate(attempt, server)) {
    throw new Error("account sign-in flow was superseded");
  }
  return { flowId: server.flowId, callbackUrl: server.callbackUrl };
}

/** The renderer bridge's only opener: parse, re-stringify, and hand the OS
 *  http(s) only. Returns false when the URL is rejected or the OS refuses,
 *  so the caller can keep its copyable-URL fallback. */
function openExternalHttp(value: unknown): Promise<boolean> {
  return openExternalUrl(value, (url) => electronShell.openExternal(url), log);
}

ipcMain.handle("sd-shell:open-external", (_event, url: unknown) => openExternalHttp(url));

ipcMain.handle("sd-shell:account-signin-begin", () => beginSignInCallback());
ipcMain.handle("sd-shell:account-signin-open", async (_event, url: unknown) => {
  const target = parseHttpUrl(url);
  if (!target) throw new Error("account sign-in URL must be http or https");
  await electronShell.openExternal(target.toString());
});
ipcMain.handle("sd-shell:account-signin-cancel", (_event, flowId: unknown) => {
  if (flowId === undefined) stopSignInCallback();
  else if (typeof flowId === "string") stopSignInCallback(flowId);
});

// --- [mac-direct] installation-level opt-in for direct execution ---------------
// The 设置 › 连接 › 沙箱网络 switch on darwin. Windows never reads or writes it (its
// shell always sets the env flag — see packagedEnv), so the IPC pair stays
// darwin-gated: a plain-browser SPA has no bridge anyway, and a win32 shell
// answering "false" for a flag it hard-sets would only confuse the row out
// of existence. The reply is the RE-READ persisted value, so a failed write
// surfaces as "the toggle bounced back" instead of a silent stale switch.
ipcMain.handle("sd-shell:direct-execution-get", () => ({
  available: IS_DARWIN,
  enabled: IS_DARWIN ? readDirectExecution(app.getPath("userData")) : false,
}));
ipcMain.handle("sd-shell:direct-execution-set", (_event, on: unknown) => {
  if (!IS_DARWIN) return { available: false, enabled: false };
  const enabled = writeDirectExecution(app.getPath("userData"), on === true);
  log(`[mac-direct] opt-in ${enabled ? "enabled" : "disabled"} (applies on the next stack start)`);
  return { available: true, enabled };
});

// [U5] The U4 error-page opt-in handler (sd-shell:seatbelt-opt-in-continue)
// is retired with the gate: a failed probe no longer loads the error page
// (the boot continues unsandboxed, owner decision 2026-11-23), so the page's
// authorization action has no caller. The settings switch remains the one
// installation-level entrance, and the per-run confirmation stays armed.

// [U5c] The session's sandbox verdict for the settings row's status line —
// the ONE surface where sandbox health is shown (owner decision 2026-11-23:
// 初始化不拦截不提示，沙箱监测只在设置). Answers a normalized shape the
// renderer can pin: { kind: "ok" | "failed", platform, detail } — "failed"
// also carries reason/diagnostics. Non-darwin verdicts are normalized to
// null (the row is darwin-only; review F14). Registered at top level: the
// SPA reads it whenever 设置 opens, long after whenReady's single probe.
ipcMain.handle("sd-shell:seatbelt-status-get", () => {
  // [U5c] The settings row is the status IPC's only consumer, and the row's
  // group only renders behind direct.available — a darwin-only answer. A
  // non-darwin verdict can therefore never be displayed; answering it
  // anyway would ship a payload state no UI can reach. Normalized here so
  // the bridge type stays two-state (ok | failed) and the desktop copy
  // carries no dead branch (review F14). [F18] directActive is the mode
  // the running stack was spawned with (set inside darwinDirectEnv), so
  // the row describes the live stack, not a mid-session switch toggle.
  if (seatbeltVerdictThisSession?.kind === "failed") {
    return {
      kind: "failed" as const,
      platform: seatbeltVerdictThisSession.platform,
      reason: seatbeltVerdictThisSession.reason,
      diagnostics: seatbeltVerdictThisSession.diagnostics,
      detail: seatbeltVerdictThisSession.detail,
      directActive: directActiveThisSession,
      // [F26] A failed verdict is this session's OWN probe — the fact the
      // row exists to show — so the amber state asserts as before even on
      // an adopted stack (the probe's failure is true regardless of whose
      // process runs).
      modeKnown: true,
    };
  }
  return seatbeltVerdictThisSession?.kind === "ok"
    ? {
        ...seatbeltVerdictThisSession,
        directActive: directActiveThisSession,
        // [F26] The ok/optedOut sentences assert the stack's mode; on an
        // adopted stack that mode is an inference from this shell's inputs,
        // not the survivor's actual env — the row hedges (renders the
        // attached/unverified state) instead of asserting. A stack this
        // shell spawned knows its own env, so modeKnown stays true there.
        modeKnown: !stackAdoptedThisSession,
      }
    : null;
});

// --- study-package export: native save dialog + destination-bound save --------
// The renderer never learns a filesystem path: the dialog issues an opaque
// token, the main process keeps the path, and every write/reveal resolves that
// token. A renderer that sends a path of its own choosing is rejected, so the
// sandbox/contextIsolation of the window is not bypassed. The dialog remembers
// the last chosen directory across restarts via export-state.json.
let lastExportDir: string | null = null;
let lastExportDirLoaded = false;
const exportDestinations = new ExportDestinations();
/** Open streaming writers, keyed by the same destination token. */
const exportStreams = new ExportSinks();
/** The durable list of finished exports. Read lazily: a corrupt or unreadable
 *  history must not stop the shell from starting, and `loadExportHistory`
 *  already reads a broken file as empty. */
let exportHistoryStore: ExportHistoryStore | null = null;

function exportHistory(): ExportHistoryStore {
  if (!exportHistoryStore) exportHistoryStore = new ExportHistoryStore(app.getPath("userData"));
  return exportHistoryStore;
}

function exportFileExists(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/** Async so a package on a slow network share cannot block the main process —
 *  which supervises the whole stack — while the list is read. */
async function exportFileExistsAsync(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

/** The list the renderer gets: no filesystem path it could hand back to a write,
 *  only the folder name for display plus whether the file is still there. */
async function exportHistoryRows() {
  return Promise.all(exportHistory().list().map(async (row) => ({
    bytes: row.bytes,
    directory: dirname(row.path),
    exists: await exportFileExistsAsync(row.path),
    filename: row.filename,
    id: row.id,
    ...(row.level ? { level: row.level } : {}),
    ...(row.projectId ? { projectId: row.projectId } : {}),
    savedAt: row.savedAt,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(row.sessionTitle ? { sessionTitle: row.sessionTitle } : {}),
    token: row.token,
  })));
}

function defaultExportDir(): string {
  if (!lastExportDirLoaded) {
    lastExportDirLoaded = true;
    lastExportDir = loadExportState(app.getPath("userData"))?.lastExportDir ?? null;
  }
  if (lastExportDir) return lastExportDir;
  try { return app.getPath("downloads"); } catch { return app.getPath("home"); }
}

ipcMain.handle("sd-shell:export-save-dialog", async (_event, args: unknown) => {
  const { options, suggestedName } = (args ?? {}) as {
    options?: {
      buttonLabel?: unknown;
      filters?: unknown;
      title?: unknown;
    };
    suggestedName?: unknown;
  };
  const name = typeof suggestedName === "string" && suggestedName.trim()
    ? suggestedName.trim()
    : "research.sdresearch";
  // A caller may name its own file kind (a Skill export saves a ZIP beside a
  // research package's .sdresearch); without one the research defaults stay.
  const title = typeof options?.title === "string" && options.title.trim()
    ? options.title.trim()
    : "导出研究包";
  const buttonLabel = typeof options?.buttonLabel === "string" && options.buttonLabel.trim()
    ? options.buttonLabel.trim()
    : "保存";
  const filters = Array.isArray(options?.filters)
    ? (options.filters as unknown[]).flatMap((filter: unknown) => {
      if (!filter || typeof filter !== "object") return [];
      const value = filter as { extensions?: unknown; name?: unknown };
      const extensions = Array.isArray(value.extensions)
        ? value.extensions.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        : [];
      if (extensions.length === 0) return [];
      return [{
        name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : extensions[0]!,
        extensions,
      }];
    })
    : [];
  if (!mainWindow) return { canceled: true, token: null };
  const result = await dialog.showSaveDialog(mainWindow, {
    title,
    defaultPath: join(defaultExportDir(), name),
    buttonLabel,
    filters: filters.length > 0
      ? filters
      : [{ name: "ScienceDiscovery 研究包", extensions: ["sdresearch"] }],
    properties: ["showOverwriteConfirmation", "createDirectory"],
  });
  if (result.canceled || !result.filePath) return { canceled: true, token: null };
  lastExportDir = dirname(result.filePath);
  saveExportState(app.getPath("userData"), { lastExportDir });
  const token = exportDestinations.issue(randomUUID(), result.filePath);
  return { canceled: false, token };
});

/** Record a finished export in the durable history. The package is already on
 *  disk by then: a row that cannot be persisted must not turn a successful save
 *  into 保存失败, so this only logs. */
function recordExportRow(token: string, path: string, written: number, meta: unknown): void {
  // Recorded only after the write succeeded: a canceled or failed save leaves
  // no row, and a re-save of the same task keeps the same row (its id).
  const details = (meta ?? {}) as {
    level?: unknown; projectId?: unknown; recordId?: unknown;
    sessionId?: unknown; sessionTitle?: unknown;
  };
  const recordId = typeof details.recordId === "string" && details.recordId.trim()
    ? details.recordId.trim()
    : token;
  const level = details.level === "necessary" || details.level === "complete" ? details.level : undefined;
  try {
    exportHistory().record({
      bytes: written,
      filename: basename(path),
      id: recordId,
      ...(level ? { level } : {}),
      path,
      ...(typeof details.projectId === "string" ? { projectId: details.projectId } : {}),
      savedAt: new Date().toISOString(),
      ...(typeof details.sessionId === "string" ? { sessionId: details.sessionId } : {}),
      ...(typeof details.sessionTitle === "string" ? { sessionTitle: details.sessionTitle } : {}),
      token,
    });
  } catch (error) {
    // The package is already on disk: a history row that cannot be persisted
    // must not turn a successful save into 保存失败. The row is simply absent,
    // and the shell log says why.
    log(`[export] history row not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

ipcMain.handle("sd-shell:export-write", async (_event, args: unknown) => {
  const { token, data, meta } = (args ?? {}) as { token?: unknown; data?: unknown; meta?: unknown };
  const destination = typeof token === "string" ? exportDestinations.resolve(token) : undefined;
  // No token, or one this process never issued → refuse. There is no code path
  // where the renderer supplies a path.
  if (!destination) throw new Error("保存位置无效，请重新选择。");
  const bytes = requireExportBytes(data);
  writeFileSync(destination.path, bytes);
  exportDestinations.markWritten(token as string);
  recordExportRow(token as string, destination.path, bytes.byteLength, meta);
  return { ok: true };
});

// Streaming save: the renderer forwards the archive body chunk by chunk, so
// neither side ever holds the whole package. The path still only comes from the
// token this process issued with the native dialog.
ipcMain.handle("sd-shell:export-stream-begin", async (_event, token: unknown) => {
  const destination = typeof token === "string" ? exportDestinations.resolve(token) : undefined;
  if (!destination) throw new Error("保存位置无效，请重新选择。");
  exportStreams.begin(token as string, destination.path);
  return { ok: true };
});

ipcMain.handle("sd-shell:export-stream-chunk", async (_event, args: unknown) => {
  const { token, data } = (args ?? {}) as { token?: unknown; data?: unknown };
  if (typeof token !== "string" || !exportDestinations.resolve(token)) throw new Error("保存位置无效，请重新选择。");
  let bytes: Uint8Array | null = null;
  if (data instanceof Uint8Array) bytes = data;
  else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  if (!bytes || bytes.byteLength === 0) return { ok: true };
  exportStreams.write(token, bytes);
  return { ok: true };
});

ipcMain.handle("sd-shell:export-stream-end", async (_event, args: unknown) => {
  const { token, meta } = (args ?? {}) as { token?: unknown; meta?: unknown };
  const destination = typeof token === "string" ? exportDestinations.resolve(token) : undefined;
  if (!destination) throw new Error("保存位置无效，请重新选择。");
  const written = exportStreams.end(token as string);
  // `end` refuses an empty stream itself; a zero here means the sink is gone (its
  // token was aborted), and neither case may be filed as a completed export.
  if (written === 0) throw new Error("导出数据为空，未保存。");
  exportDestinations.markWritten(token as string);
  recordExportRow(token as string, destination.path, written, meta);
  return { ok: true };
});

ipcMain.handle("sd-shell:export-stream-abort", async (_event, token: unknown) => {
  if (typeof token !== "string") return { ok: false };
  exportStreams.abort(token);
  return { ok: true };
});

ipcMain.handle("sd-shell:export-show-in-folder", async (_event, token: unknown) => {
  const destination = typeof token === "string" ? exportDestinations.resolve(token) : undefined;
  if (!destination) return { ok: false };
  electronShell.showItemInFolder(destination.path);
  return { ok: true };
});

ipcMain.handle("sd-shell:export-downloads-dir", () => {
  try { return app.getPath("downloads"); } catch { return app.getPath("home"); }
});

// --- durable export history (issue #1154): the list survives a restart --------
// A finished export is remembered with its token, so 打开文件位置 still works
// after the app restarts and a package cannot be lost with the dialog that made
// it. Only a stat is taken on read; the file itself is never moved or copied.
ipcMain.handle("sd-shell:export-history-list", () => exportHistoryRows());

ipcMain.handle("sd-shell:export-history-reveal", async (_event, token: unknown) => {
  if (typeof token !== "string") return { missing: true, ok: false };
  // Resolved from the persisted row, so a token from a previous run works; the
  // per-run map stays the fallback for a row that was written this session.
  const row = exportHistory().byToken(token);
  const destination = row?.path ?? exportDestinations.resolve(token)?.path;
  if (!destination) return { missing: true, ok: false };
  // A moved or deleted file must be reported rather than revealed as a no-op.
  if (!exportFileExists(destination)) return { missing: true, ok: false };
  electronShell.showItemInFolder(destination);
  return { missing: false, ok: true };
});

ipcMain.handle("sd-shell:export-history-forget", async (_event, id: unknown) => {
  if (typeof id !== "string" || !id.trim()) return { ok: false };
  const row = exportHistory().list().find((entry) => entry.id === id);
  if (!row) return { ok: false };
  exportDestinations.forget(row.token);
  return { ok: exportHistory().forget(id) };
});

// --- external Project folders (issue #2142) -----------------------------------
// The renderer never supplies a path of its own choosing to open: it may ask
// for a native folder picker, and it may open a folder this process handed out
// earlier (or one inside the current data dir). The server still validates the
// folder before a Project uses it; this list only keeps "open in file manager"
// from becoming an arbitrary-path primitive.
interface RegisteredExternalRoots { roots: string[] }
function registeredExternalRootsPath(): string {
  return join(app.getPath("userData"), "external-workspaces.json");
}
function readRegisteredExternalRoots(): Set<string> {
  try {
    const parsed = JSON.parse(readFileSync(registeredExternalRootsPath(), "utf8")) as Partial<RegisteredExternalRoots>;
    return new Set((Array.isArray(parsed.roots) ? parsed.roots : []).filter((root): root is string => typeof root === "string" && isAbsolute(root)));
  } catch {
    return new Set();
  }
}
const registeredExternalRoots = readRegisteredExternalRoots();
function saveRegisteredExternalRoots(): void {
  try {
    writeFileSync(registeredExternalRootsPath(), JSON.stringify({ roots: [...registeredExternalRoots] }, null, 2), "utf8");
  } catch (error) {
    log(`external folder registry could not be saved: ${String(error)}`);
  }
}
function pathIsInside(path: string, parent: string): boolean {
  const candidate = relative(parent, path);
  return candidate === ""
    || (candidate !== ".." && !candidate.startsWith(`..${sep}`) && !isAbsolute(candidate));
}
function registerExternalRoot(real: string): void {
  if (registeredExternalRoots.has(real)) return;
  registeredExternalRoots.add(real);
  saveRegisteredExternalRoots();
}

ipcMain.handle("sd-shell:workspace-pick", async () => {
  if (!mainWindow) return null;
  const picked = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory", "createDirectory"] });
  const chosen = picked.canceled ? undefined : picked.filePaths[0];
  if (!chosen) return null;
  try {
    const real = await realpath(chosen);
    registerExternalRoot(real);
    return { path: real };
  } catch {
    return null;
  }
});

ipcMain.handle("sd-shell:storage-open", async (_event, target: unknown) => {
  if (typeof target !== "string" || !target.trim()) return { ok: false, reason: "invalid" };
  let real: string;
  try {
    real = await realpath(target);
  } catch {
    return { ok: false, reason: "missing" };
  }
  const dataDir = effectiveDataDir(process.env, wizardData);
  const allowed = (dataDir !== null && pathIsInside(real, resolve(dataDir)))
    || [...registeredExternalRoots].some((root) => pathIsInside(real, root));
  if (!allowed) return { ok: false, reason: "not-authorized" };
  const failure = await electronShell.openPath(real);
  return failure ? { ok: false, message: failure, reason: "unopenable" } : { ok: true };
});

// --- local read-only context (issue #2054) ----------------------------------
// Paths are chosen only through the native dialogs and remembered by the main
// process; the renderer gets narrowed IPC results (names, sizes, missing/bad
// path reasons) and never receives Node fs. The sandbox read-only mount chain
// remains #1767's; this handler owns selection and file-manager reveal only.
let localContextService: LocalContextService | undefined;
function localContext(): LocalContextService {
  if (!localContextService) {
    localContextService = createLocalContextService({
      dialog,
      getWindow: () => mainWindow,
      log: (line) => log(`[local-context] ${line}`),
      registryDir: app.getPath("userData"),
      shell: electronShell,
    });
  }
  return localContextService;
}
ipcMain.handle("sd-shell:local-context-pick-files", () => localContext().pickFiles());
ipcMain.handle("sd-shell:local-context-pick-folder", () => localContext().pickFolder());
ipcMain.handle("sd-shell:local-context-list-folder", (_event, target: unknown) => localContext().listFolder(target));
ipcMain.handle("sd-shell:local-context-reveal", (_event, target: unknown) => localContext().reveal(target));

const appStartAt = Date.now();
void app.whenReady().then(async () => {
  // Second instance that failed to take the lock: it called app.quit() at
  // module load; never start windows/stack in a process that is leaving.
  if (!gotSingleInstanceLock) return;
  // Issue #2610: before anything else, check whether the last quit handed
  // the bundle to Squirrel's ShipIt. A fresh marker means the swap is still
  // running: exit at once (no window, no backend) so ShipIt does not abort.
  if (checkInstallMarkerEarly() === "exiting") {
    app.exit(0);
    return;
  }
  SD_PERF("app-ready", `sinceModuleLoad=${Date.now() - sdPerfT0}ms`);
  // A suspended machine does not run the renderer's refresh timer, so the
  // access token can expire while the machine sleeps. Tell every window to
  // renew as soon as the OS reports the session is usable again; the renderer
  // owns the account session and its provider write.
  const broadcastSessionWake = () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send("sd-shell:session-wake");
    }
  };
  powerMonitor.on("resume", broadcastSessionWake);
  powerMonitor.on("unlock-screen", broadcastSessionWake);
  // A removed display can leave the window on coordinates no monitor covers;
  // pull it back as soon as the display layout changes (#3058).
  screen.on("display-removed", keepMainWindowOnScreen);
  screen.on("display-metrics-changed", keepMainWindowOnScreen);
  // Be explicit that renderer traffic follows the OS system proxy
  // (Chromium default, stated here so no one "fixes" it to direct; the
  // system source differs per platform — registry on win32, scutil on
  // darwin — but Chromium's "system" mode means the same thing).
  void session.defaultSession.setProxy({ mode: "system" }).catch(() => { /* keep default */ });

  const systemProxy = await readSystemProxy();
  const proxyEnv = proxyEnvFromSystem(systemProxy);
  if (proxyEnv) log(`system proxy active; mirroring ${proxyEnv.HTTPS_PROXY} to the stack (loopback bypassed)`);

  // Gate: unfinished (or missing) wizard state → run the wizard instead of
  // loading the UI. The wizard configures the very things the stack needs
  // (data dir), so it must not depend on the backend being up.
  let wizardState = loadWizardState(app.getPath("userData"));
  // Wizard half-takeover: a state parked at "starting"/"model" by a
  // pre-takeover build means the data dir was already chosen — the SPA owns
  // everything after that point now, so normalize straight to "done" and let
  // the normal startup flow run instead of reopening the wizard at a dead
  // step (its step-2/3 UI would poll a backend nobody starts).
  if (wizardState && (wizardState.step === "starting" || wizardState.step === "model")) {
    wizardState = {
      ...wizardState,
      step: "done",
      completedAt: wizardState.completedAt ?? new Date().toISOString(),
    };
    saveWizardState(app.getPath("userData"), wizardState);
    log("wizard: normalized pre-takeover state to done and handing off to the SPA flow");
  }
  persistedWizard = wizardState;
  wizardMode = needsWizard(wizardState);

  // --- Uninstall & data-cleanup dialog (darwin-only menu entry) ------------
  // D4 §8: mac has no uninstaller UI (drag-to-trash is the platform
  // convention), but "drag removes only the .app, data stays" deserves an
  // in-app place to be *told* — and deep-clean needed a discoverable entry
  // that does not depend on an external FAQ site. Scope matches the NSIS
  // "also delete user data" checkbox exactly (main data dir + Library
  // scatter); the dialog never deletes without TWO explicit confirmations.
  const showUninstallDialog = (): void => {
    const dataDir = effectiveDataDir(process.env, persistedWizard);
    // Review F3: pass the RUNTIME Electron paths — the packaged userData /
    // logs dirs are named after productName (ScienceDiscovery), not the
    // dev-mode package name; computing them here keeps the dialog's list
    // aligned with what actually exists on disk.
    const footprints = uninstallFootprints(
      dataDir,
      app.getPath("home"),
      IS_DARWIN ? "darwin" : "win32",
      { userDataDir: app.getPath("userData"), logsDir: app.getPath("logs") },
    );
    const lines = footprints.map(f => `• ${f.label}\n  ${f.path ?? "（未知位置——数据目录未配置）"}`);
    const detail = [
      "卸载（拖废纸篓）只会移除应用本体，以上用户数据默认保留。",
      "",
      "如需在卸载前彻底清理，可点「删除全部用户数据」——",
      "该操作不可恢复，删除后所有会话、密钥与设置将丢失。",
      "",
      "「打开数据目录」可在删除前查看这些位置的实际内容。",
    ].join("\n");
    void dialog.showMessageBox({
      type: "info",
      title: "卸载与数据清理",
      message: "卸载 ScienceDiscovery",
      detail: `${lines.join("\n\n")}\n\n${detail}`,
      buttons: ["打开数据目录", "删除全部用户数据…", "关闭"],
      defaultId: 2,
      cancelId: 2,
      noLink: true,
    }).then(({ response }) => {
      if (response === 0) {
        const target = dataDir ?? app.getPath("home");
        logToDisk(`uninstall dialog: opening data dir ${target}`);
        void electronShell.openPath(target);
        return;
      }
      if (response !== 1) return;
      // First confirmation: name the exact scope with sizes where known.
      const scopeList = footprints.map(f => `• ${f.path ?? f.label}`).join("\n");
      void dialog.showMessageBox({
        type: "warning",
        title: "删除全部用户数据",
        message: "确认删除以下全部数据？",
        detail: `${scopeList}\n\n此操作不可恢复。删除后应用将回到首次启动状态。`,
        buttons: ["取消", "仍要删除"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }).then(({ response: r2 }) => {
        if (r2 !== 1) return;
        // Second confirmation: typed-in-the-face severity framing.
        void dialog.showMessageBox({
          type: "warning",
          title: "最后确认",
          message: "真的要删除全部用户数据吗？",
          detail: "将立即删除所有会话、模型密钥、运行环境与设置。\n点击「删除并退出」后应用会退出，数据被永久移除。",
          buttons: ["取消", "删除并退出"],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        }).then(({ response: r3 }) => {
          if (r3 !== 1) return;
          logToDisk(`uninstall dialog: deep-clean confirmed, removing ${footprints.length} footprint(s)`);
          // F10: stop the backend tree FIRST — a live python worker holds
          // open files / locks inside the data dir, and on win32 a running
          // backend makes rmSync fail outright. Reuse the updater's
          // drain-gate stop semantics (owned handle OR reused external
          // stack); only after the tree is confirmed gone delete anything.
          const stopEverything = async (): Promise<void> => {
            const s = stack;
            if (s && stackOwnedByShell) {
              stack = null;
              stackStopInFlight = true;
              try { await s.stop(); } finally { stackStopInFlight = false; }
            }
            if (externalStackAlive) {
              const healthPort = parseInt(new URL(currentEndpoints?.health ?? "http://127.0.0.1:4410/api/health").port || "4410", 10);
              stackStopInFlight = true;
              try { await stopExternalStack(healthPort, log); }
              finally { stackStopInFlight = false; externalStackAlive = false; }
            }
          };
          void stopEverything().then(() => {
            const failures: string[] = [];
            for (const f of footprints) {
              if (!f.path) continue;
              try {
                if (existsSync(f.path)) rmSync(f.path, { recursive: true, force: true });
                logToDisk(`uninstall dialog: removed ${f.path}`);
              } catch (err) {
                logToDisk(`uninstall dialog: FAILED to remove ${f.path}: ${String(err)}`);
                failures.push(f.path);
              }
            }
            // F10: a failed footprint delete is NOT silent — the user asked
            // for a destructive operation and must learn it did not fully
            // happen; the app stays up so they can close whatever holds the
            // files and retry, instead of quitting and leaving them under
            // the false impression everything is gone.
            if (failures.length > 0) {
              logToDisk(`uninstall dialog: ${failures.length} footprint(s) failed — NOT quitting, showing the failure dialog`);
              const failureBox = {
                type: "error" as const,
                title: "删除未完成",
                message: `有 ${failures.length} 项数据未能删除：`,
                detail: `${failures.join("\n")}\n\n可能有程序仍在占用这些文件（例如正在运行的后端）。请关闭相关程序后重试，或手动删除。`,
                buttons: ["确定"],
                noLink: true,
              };
              void (mainWindow
                ? dialog.showMessageBox(mainWindow, failureBox)
                : dialog.showMessageBox(failureBox));
              return;
            }
            app.quit();
          });
        });
      });
    });
  };

  // win32: no app menu bar — production users need none of it (reload/
  // devtools/zoom are developer affordances; quitting stays on the tray).
  // null clears the menu bar entirely; the tray context menu below is
  // unaffected.
  // darwin: a minimal role menu is mandatory (Cmd+Q/Cmd+W bindings,
  // clipboard key equivalents, "bring all to front"); viewMenu (reload/
  // devtools) is dev-only, same developer-affordance call as win32.
  if (shouldInstallRoleMenu(IS_DARWIN ? "darwin" : "win32")) {
    const spec = darwinRoleMenu(!app.isPackaged);
    const entry = (e: { role?: string; separator?: boolean }): Electron.MenuItemConstructorOptions =>
      e.separator === true
        ? { type: "separator" }
        : e.role === "__sd_uninstall_data__"
          ? {
              label: "卸载与数据清理…",
              click: () => showUninstallDialog(),
            }
          : { role: e.role as Electron.MenuItemConstructorOptions["role"] };
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { ...spec.appMenu, submenu: spec.appMenu.submenu.map(entry) },
      { ...spec.editMenu, submenu: spec.editMenu.submenu.map(entry) },
      ...(spec.viewMenu ? [{ ...spec.viewMenu, submenu: spec.viewMenu.submenu.map(entry) }] : []),
      { ...spec.windowMenu, submenu: spec.windowMenu.submenu.map(entry) },
      ...(spec.helpMenu ? [{ label: spec.helpMenu.label, submenu: spec.helpMenu.submenu.map(entry) }] : []),
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
  buildTray();
  createWindow();
  SD_PERF("window-created");
  // macOS Option A updater recovery: a failed/interrupted swap can leave
  // `<App>.app.old-<pid>` or `.update-<pid>` beside the bundle. Sweep them
  // asynchronously through original-fs AFTER the first window exists so a
  // multi-thousand-file deletion cannot block launch/paint; best-effort and
  // logged, never fatal.
  if (IS_DARWIN && app.isPackaged) {
    void cleanupStaleMacUpdateBundles(process.execPath, log).catch((error) => {
      log(`update: startup cleanup failed: ${String(error)}`);
    });
  }

  // Auto-update (Option A): armed only in packaged builds; the check reads
  // the OBS release.yaml manifest instead of electron-updater's frozen feed.
  // The channel (正式版 / 开发版) comes from the user's About-page choice.
  // Dev builds never hit the manifest.
  if (updateEnabled(app.isPackaged)) {
    const releaseUpdater = createReleaseUpdater({
      channel: () => updateChannelStore.read(),
      readIdentity: readInstalledIdentity,
      appVersion: () => app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      userDataDir: app.getPath("userData"),
      log,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => net.fetch(input as never, init as never)) as typeof fetch,
      quitApp: () => app.quit(),
      // The swap clears the in-flight marker as soon as both renames succeed;
      // app/build identity comparison is only the fallback if clearing fails.
      clearInstallMarker: () => fileInstallMarkerStore(app.getPath("userData")).clear(),
    });
    setupAutoUpdate({
      app,
      autoUpdater: releaseUpdater,
      log,
      // [W41] The ready card replaces the old modal prompt. The main process
      // owns the model; the renderer (shell overlay in preload.ts) paints it.
      onCard: (model) => { pushUpdateCard(model); },
      locale: () => readShellLocale(),
      stackFacts: () => ({
        // F9: a reused (not spawned) backend is just as live — the drain
        // gate must block on it too, or the update swaps the .app under a
        // python tree this shell merely adopted.
        hasHandle: stack !== null || externalStackAlive,
        stopInFlight: stackStopInFlight,
      }),
      stopStack: async () => {
        const s = stack;
        if (s && stackOwnedByShell) {
          stackStopInFlight = true;
          try {
            await s.stop();
            // F1 (review): the handle goes only once the stop SUCCEEDED. If
            // stop() rejects the backend is still up — dropping the handle on
            // entry would make stackFacts().hasHandle false, and the next
            // click's drain gate would read "nothing running" and install
            // over the live tree.
            if (stack === s) stack = null;
          } finally { stackStopInFlight = false; }
          return;
        }
        if (externalStackAlive) {
          // F9: the stack survived a previous shell (crash / force-quit) and
          // this session reused it. Stop it by pid so the install cannot
          // race a live python tree. F1 (review): the flag clears only after
          // the stop succeeded; a rejected stop keeps it set, so the gate
          // still blocks a retry.
          const healthPort = parseInt(new URL(currentEndpoints?.health ?? "http://127.0.0.1:4410/api/health").port || "4410", 10);
          stackStopInFlight = true;
          try {
            await stopExternalStack(healthPort, log);
            externalStackAlive = false;
          } finally { stackStopInFlight = false; }
        }
      },
      // F8: "drain gate blocked" must not be a dead end — offer the stop-
      // and-install path. Confirmed → stopStack resolves after the tree is
      // gone → the updater's pending install fires (visible restart).
      // F15: 「暂不安装」 → dropPending so the 6h checks resume (the
      // update re-offers next check) instead of freezing the session.
      onDrainBlocked: (reason) => {
        // Issue #2546 small issue 3: the whole dialog copy (title, message,
        // detail, buttons) follows the shell language, not only the message.
        const copy = drainBlockedDialog(reason, readShellLocale(), IS_DARWIN);
        void dialog.showMessageBox(mainWindow!, {
          type: "warning",
          title: copy.title,
          message: copy.message,
          detail: copy.detail,
          buttons: copy.buttons,
          defaultId: 1,
          cancelId: 0,
          noLink: true,
        }).then(({ response }) => {
          if (response === 1) {
            log("update: user chose stop-and-install from the drain-blocked dialog");
            drainRetryInstall?.();
          } else {
            log("update: user deferred the install from the drain-blocked dialog");
            drainDropPending?.();
          }
        });
      },
      registerDrainRetry: (retry) => { drainRetryInstall = retry; },
      registerDrainDismiss: (dismiss) => { drainDropPending = dismiss; },
      // [W41] The card's two buttons, routed from the renderer over IPC.
      registerCardAction: (action) => { updateCardAction = action; },
      registerCardDismiss: (dismiss) => { updateCardDismiss = dismiss; },
      registerCardRepaint: (repaint) => { updateCardRepaint = repaint; },
      // Design D2 place 1: "the user closed this version" outlives the
      // session, so a restart does not bring a closed card back.
      dismissStore: fileDismissStore(app.getPath("userData")),
      // [W42] 设置 › 通用 ›「检查更新」. The result is stored so the page can
      // pull it right after the click returns; a manual check is silent in
      // the log-only sense the periodic one is, so this is the only channel.
      registerCheckNow: (checkNow) => { updateCheckNow = checkNow; },
      // Option A: About › 更新渠道. The setter owns channel persistence,
      // resets any old-channel offer, and immediately re-checks the new one.
      channelStore: updateChannelStore,
      registerChannelSetter: (setter) => { updateChannelSet = setter; },
      onCheckResult: (result) => {
        // Clear the step in the SAME assignment as the verdict: the renderer
        // reads both, and a verdict paired with a leftover step would keep the
        // row narrating a request that already finished.
        lastCheckStep = null;
        lastCheckResult = result;
      },
      onCheckProgress: (step) => { lastCheckStep = step; },
      // Issue #2610: macOS closes the app and swaps the bundle under ShipIt
      // with no window for about a minute — the dialog copy says so, the
      // install is recorded in a marker and announced before quitAndInstall,
      // and a stale marker turns into the 「上次更新未完成」 note.
      platform: IS_DARWIN ? "darwin" : "win32",
      onInstallHandoff: () => { notifyInstallInProgress(); },
      installMarkerStore: fileInstallMarkerStore(app.getPath("userData")),
      readBuildIdentity: () => {
        const installed = readInstalledIdentity();
        return { repoCommit: installed.repoCommit, builtAt: installed.builtAt };
      },
      initialInstallAborted: installAbortedThisSession,
    });
  }

  // [U5c] Probe Seatbelt ONCE per session, before the wizard/startup fork —
  // both flows consume the result through darwinDirectEnv (the spawn env
  // pair) and the settings row (the IPC pull below). The first-run wizard
  // path previously never probed, so a broken-sandbox machine would spawn a
  // Seatbelt stack and die mid-boot instead of running direct from the
  // first spawn. A failure blocks nothing and surfaces nowhere in the boot:
  // 设置 › 连接 › 沙箱网络 is the one place that shows it.
  await probeSeatbeltOnce();

  if (wizardMode) {
    wizardData = wizardState ?? { step: "data-dir" };
    registerWizardIpc(proxyEnv);
    void mainWindow?.loadFile(join(distDir, "wizard.html"));
    SD_PERF("wizard-mode-enter");
  } else {
    // The signed-in SPA can reopen model setup after the shell wizard is done.
    // Its Back action still runs the environment check. Read the current
    // backend here rather than the retired wizard's idle/spawn state.
    ipcMain.handle("sd-shell:wizard-backend-status", async () => {
      const endpoints = currentEndpoints;
      const healthy = endpoints ? await waitHealthy(endpoints.health, 1_000, fetch) : false;
      return { status: healthy ? "healthy" : startupAttempts.inFlight ? "starting" : "failed", epoch: endpoints?.epoch ?? null };
    });
    ipcMain.handle("sd-shell:wizard-self-check", async () => {
      const base = wizardApiBase();
      if (!base) throw new Error("后端尚未就绪，请稍候重试。");
      const token = readToken(effectiveDataDir(process.env, persistedWizard)) ?? "";
      return runSelfCheck(base, token, wizardRunnerBase(), fetch);
    });
    // The window shows the local loading page while we probe and (if needed)
    // cold-start the stack; loadUi replaces it once healthy.
    // Extracted into startupFlow so the loading page's retry button reruns
    // the exact same flow.
    startupProxyEnv = proxyEnv;
    await runStartupFlow(proxyEnv);
  }

  app.on("activate", () => openMainWindow());
}).catch((err) => surfaceStartupFailure(err));
// [2506 F2] The whole ready handler is covered, not just startupFlow: a throw
// from the tray/window setup or the wizard IPC registration used to land in
// the unhandledRejection net below with no reason surfaced. With this catch in
// place that net is a last resort rather than the primary path — and it stays
// log-only on purpose (Electron reports a main-process rejection without
// exiting; the listener only routes it to shell.log instead of the console).

app.on("window-all-closed", () => {
  // win32 convention: stay alive in tray until the user quits from the
  // tray. darwin: stay alive too — Dock icon + backend keep running; the
  // activate handler recreates the window (decision in shell-platform.ts).
  if (shouldQuitOnAllWindowsClosed(IS_DARWIN ? "darwin" : "win32", tray !== null)) app.quit();
});

if (IS_DARWIN) {
  process.on("SIGTERM", () => {
    if (quitConfirmed) return;
    quitConfirmed = true;
    app.quit();
  });
}

// [2506] Last-resort reporting: a main-process rejection with no handler of
// its own used to exist only in the console the packaged app hides. Log it —
// shell.log is what the loading page's "打开日志" opens, and what a support
// report can carry. Startup rejections are already caught by runStartupFlow;
// this net is for the rest and deliberately does not touch the loading page
// (it may be a healthy window at that point). No uncaughtException twin on
// purpose: installing one suppresses Node's crash-and-exit, leaving a broken
// main process alive.
process.on("unhandledRejection", (reason) => {
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  log(`unhandledRejection: ${detail}`);
});

app.on("will-quit", event => {
  // An export still streaming when the app quits leaves no one to finish it: drop the
  // partial archives rather than keep a truncated file (#1216 F5).
  exportStreams.abortAll();
  stopConsoleSweep();
  clearAgentWatch();
  stackDeathWatchSeq += 1; // quitting stops the owned stack on purpose, not a crash
  stopSignInCallback();
  clearStackStableTimer();
  if (stack && stackOwnedByShell) {
    event.preventDefault();
    stackStopInFlight = true;
    void stack.stop().finally(() => { stack = null; stackStopInFlight = false; app.quit(); });
  }
});
