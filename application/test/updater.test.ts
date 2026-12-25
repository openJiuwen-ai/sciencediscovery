// Tests for src/updater.ts (B4-3, D4 §5 — F11 conservative policy, W41 card).
// All pure-decision coverage; the electron-updater wiring (setupAutoUpdate)
// is exercised through a fake AutoUpdaterLike at the flow level.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_FIRST_CHECK_DELAY_MS,
  INSTALL_MARKER_FILE,
  INSTALL_MARKER_TTL_MS,
  checkStepForUrl,
  classifyCheckFailure,
  classifyInstallMarker,
  drainBlockedDialog,
  drainGateVerdict,
  fileInstallMarkerStore,
  nextCheckDelayMs,
  parseInstallMarker,
  renderInstallMarker,
  shouldPromptForUpdate,
  stackStateFrom,
  updateCardModel,
  updateEnabled,
  updatePolicy,
  setupAutoUpdate,
  type AutoUpdaterLike,
  type CheckResult,
  type DismissStore,
  type InstallMarker,
  type InstallMarkerStore,
  type UpdateCardModel,
} from "../src/updater.ts";

// --- policy constants ---------------------------------------------------------

test("policy: 6h interval, 10min first delay, and no prompt expiry", () => {
  assert.equal(UPDATE_CHECK_INTERVAL_MS, 6 * 60 * 60 * 1000);
  assert.equal(UPDATE_FIRST_CHECK_DELAY_MS, 10 * 60 * 1000);
  const p = updatePolicy();
  assert.equal(p.intervalMs, UPDATE_CHECK_INTERVAL_MS);
  assert.equal(p.firstDelayMs, UPDATE_FIRST_CHECK_DELAY_MS);
  // Design D2 place 4. The policy used to carry a "prompt ttl" of one hour
  // that nothing ever read: the card never expired, so the setting described
  // behaviour that did not exist. A card stays until the user acts on it.
  assert.equal("promptTtlMs" in p, false, "the policy carries no prompt expiry");
  assert.deepEqual(Object.keys(p).sort(), ["firstDelayMs", "intervalMs"]);
});

// --- shouldPromptForUpdate ----------------------------------------------------

test("prompt: null/undefined version never prompts", () => {
  assert.equal(shouldPromptForUpdate("0.3.0", null), false);
  assert.equal(shouldPromptForUpdate("0.3.0", undefined), false);
});

test("prompt: same version does not prompt (feed glitch guard)", () => {
  assert.equal(shouldPromptForUpdate("0.3.0", "0.3.0"), false);
});

test("prompt: newer version prompts", () => {
  assert.equal(shouldPromptForUpdate("0.3.0", "0.3.1"), true);
});

// --- drain gate ---------------------------------------------------------------

test("drain gate: no stack passes", () => {
  assert.deepEqual(drainGateVerdict("none"), { ok: true });
});

test("drain gate: running stack blocks (F19 inheritance)", () => {
  const v = drainGateVerdict("running");
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.reason, "stack-running");
});

test("drain gate: stopping stack blocks with its own reason", () => {
  const v = drainGateVerdict("stopping");
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.reason, "stack-stopping");
});

// Issue #2546 small issue 3: the "stop and install" dialog used to be a single
// English message with a hard-coded Chinese title/detail/buttons. The whole
// dialog (title, message, detail, buttons) is copy now, in both languages.
test("drain-blocked dialog: every field follows the locale (zh + en, both reasons)", () => {
  const zhRun = drainBlockedDialog("stack-running", "zh-CN");
  const zhStop = drainBlockedDialog("stack-stopping", "zh-CN");
  const enRun = drainBlockedDialog("stack-running", "en");
  const enStop = drainBlockedDialog("stack-stopping", "en");

  assert.equal(zhRun.title, "ScienceDiscovery 更新");
  assert.equal(enRun.title, "ScienceDiscovery Update");
  assert.deepEqual(zhRun.buttons, ["暂不安装", "停止并安装"]);
  assert.deepEqual(enRun.buttons, ["Not now", "Stop and install"]);
  assert.equal(zhRun.detail,
    "选择「停止并安装」将停止后端进程并立即重启安装更新；选「暂不安装」将在下次检查时再次提醒。");
  assert.equal(enRun.detail,
    "Choose “Stop and install” to stop the backend and restart to install the update now; choose “Not now” to be reminded at the next check.");

  // Both reasons have their own message, and the two differ.
  assert.notEqual(zhRun.message, zhStop.message);
  assert.notEqual(enRun.message, enStop.message);
  assert.equal(zhRun.message, "后端仍在运行，请先完成或停止正在运行的任务——后端完全停止后才会安装更新。");
  assert.equal(zhStop.message, "后端仍在停止中，等它完全停止后会继续安装更新。");
  assert.match(enRun.message, /still running/i);
  assert.match(enStop.message, /still shutting down/i);

  // Language purity: the English dialog has no CJK at all (this is the bug —
  // the title/detail/buttons used to stay Chinese on an English UI); the
  // Chinese dialog has no English sentence.
  for (const d of [enRun, enStop]) {
    const all = [d.title, d.message, d.detail, ...d.buttons].join(" | ");
    assert.ok(!/[\u4e00-\u9fff]/u.test(all), `English dialog contains CJK: ${all}`);
  }
  for (const d of [zhRun, zhStop]) {
    const all = [d.title, d.message, d.detail, ...d.buttons].join(" | ");
    assert.ok(/[\u4e00-\u9fff]/u.test(all), "Chinese dialog must be Chinese");
    assert.ok(!/ScienceDiscovery (Update|Update downloaded)/.test(all));
  }
  // Same shape for both: 2 buttons, detail non-empty.
  for (const d of [zhRun, zhStop, enRun, enStop]) {
    assert.equal(d.buttons.length, 2);
    assert.ok(d.detail.length > 0);
  }
});

// --- stackStateFrom -----------------------------------------------------------

test("stackStateFrom: facts map to none/running/stopping", () => {
  assert.equal(stackStateFrom(false, false), "none");
  assert.equal(stackStateFrom(true, false), "running");
  assert.equal(stackStateFrom(true, true), "stopping");
  // stopInFlight without a handle is a main.ts impossibility; adapter
  // normalizes it to "none" (handle gone = drained).
  assert.equal(stackStateFrom(false, true), "none");
});

// --- nextCheckDelayMs ---------------------------------------------------------

test("nextCheckDelay: first check waits out the cold-start delay, then flat interval", () => {
  const p = updatePolicy();
  assert.equal(nextCheckDelayMs(false, p), p.firstDelayMs);
  assert.equal(nextCheckDelayMs(true, p), p.intervalMs);
  // late-firing checks must not cascade lateness
  assert.equal(nextCheckDelayMs(true, p), p.intervalMs);
});

// --- updateEnabled --------------------------------------------------------------

test("updateEnabled: packaged only — dev never hits the feed", () => {
  assert.equal(updateEnabled(false), false);
  assert.equal(updateEnabled(true), true);
});

// --- [W41] updateCardModel (pure) ---------------------------------------------

test("card model: idle paints nothing", () => {
  const m = updateCardModel("idle", "", null, "zh-CN");
  assert.equal(m.visible, false);
  assert.equal(m.title, "");
  assert.equal(m.version, "");
  assert.equal(m.actionLabel, "");
  assert.equal(m.dismissLabel, "", "a hidden card has no close label to read out");
  assert.equal(m.busy, false);
  assert.equal(m.progress, null);
});

test("card model: available offers 「开始更新」 and is not busy", () => {
  const zh = updateCardModel("available", "0.4.1", null, "zh-CN");
  assert.equal(zh.visible, true);
  assert.equal(zh.title, "新版本已就绪");
  assert.equal(zh.actionLabel, "开始更新");
  assert.equal(zh.dismissLabel, "关闭");
  assert.equal(zh.version, "0.4.1");
  assert.equal(zh.busy, false);
  assert.equal(zh.progress, null, "no progress before the transfer starts");

  const en = updateCardModel("available", "0.4.1", null, "en");
  assert.equal(en.title, "New version available");
  assert.equal(en.actionLabel, "Start update");
  assert.equal(en.dismissLabel, "Close");
  // Copy is per-locale, never a mixed string.
  assert.ok(!/[\u4e00-\u9fa5]/.test(en.title + en.actionLabel + en.dismissLabel), "en copy must carry no CJK");
});

test("card model: the close label follows the locale like the visible copy", () => {
  // An English aria-label on a Chinese card reads wrong aloud, so the label
  // travels in the model with the rest of the copy.
  const phases = ["available", "downloading", "failed", "ready"] as const;
  for (const phase of phases) {
    assert.equal(updateCardModel(phase, "0.4.1", 50, "zh-CN").dismissLabel, "关闭", `${phase} zh label`);
    assert.equal(updateCardModel(phase, "0.4.1", 50, "en").dismissLabel, "Close", `${phase} en label`);
  }
});

test("card model: a failed download says so, and the button offers a retry", () => {
  // Design D7, owner's choice (candidate B, with the shorter sentence):
  // the title names the failure, one line under the version says what to do,
  // and the button is 「重试」. The version stays on the card.
  const zh = updateCardModel("failed", "0.4.1", null, "zh-CN");
  assert.equal(zh.visible, true);
  assert.equal(zh.title, "下载失败");
  assert.equal(zh.version, "0.4.1", "the version the retry is for stays on the card");
  assert.equal(zh.note, "下载失败，请重试");
  assert.equal(zh.actionLabel, "重试");
  assert.equal(zh.failed, true, "the title is painted in the failure colour");
  assert.equal(zh.busy, false, "the retry is one click away");
  assert.equal(zh.installing, false);
  assert.equal(zh.progress, null, "a failed transfer shows no bar");
  assert.equal(zh.dismissLabel, "关闭", "the card can still be closed");

  const en = updateCardModel("failed", "0.4.1", null, "en");
  assert.equal(en.title, "Download failed");
  assert.equal(en.actionLabel, "Retry");
  assert.equal(en.note, "The download did not finish. Please try again.");
  assert.ok(!/[\u4e00-\u9fa5]/.test(en.title + en.note + en.actionLabel + en.dismissLabel), "en copy must carry no CJK");
});

test("card model: only a failed download carries a note or the failure flag", () => {
  // Every other state paints exactly what it painted before D7: no line
  // under the version, and the title in its usual colour.
  for (const phase of ["idle", "available", "downloading", "ready"] as const) {
    for (const locale of ["zh-CN", "en"] as const) {
      const m = updateCardModel(phase, "0.4.1", 40, locale);
      assert.equal(m.note, "", `${phase} ${locale}: no note`);
      assert.equal(m.failed, false, `${phase} ${locale}: not a failure`);
    }
  }
});

test("card model: a failed stop keeps the ready title but adds a retry note (small issue 2)", () => {
  // Issue #2546 small issue 2: stopStack() rejected, so nothing installed.
  // The download itself is fine (title stays "更新已下载，可以安装", not the red
  // "下载失败"), the button stays 「重启并安装」, and a note explains what
  // happened so the user knows to click again.
  const zh = updateCardModel("ready", "0.4.1", 100, "zh-CN", false, true);
  assert.equal(zh.visible, true);
  assert.equal(zh.title, "更新已下载，可以安装", "the download succeeded — the title is not the failure one");
  assert.equal(zh.failed, false, "the title is not painted in the failure colour");
  assert.equal(zh.busy, false);
  assert.equal(zh.installing, false);
  assert.equal(zh.actionLabel, "重启并安装", "still the retry offer");
  assert.equal(zh.note, "停止后端失败，更新尚未安装，请重试");

  const en = updateCardModel("ready", "0.4.1", 100, "en", false, true);
  assert.equal(en.title, "Update downloaded");
  assert.equal(en.actionLabel, "Restart and install");
  assert.equal(en.failed, false);
  assert.equal(en.note, "Could not stop the backend, so the update was not installed. Please try again.");
  assert.ok(!/[\u4e00-\u9fa5]/.test(en.title + en.note + en.actionLabel + en.dismissLabel), "en copy must carry no CJK");

  // While an install is actually in progress the note is not shown.
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", true, true).note, "");
  // stopFailed only means anything on a ready card.
  for (const phase of ["idle", "available", "downloading", "failed"] as const) {
    assert.equal(updateCardModel(phase, "0.4.1", null, "zh-CN", false, true).note,
      phase === "failed" ? "下载失败，请重试" : "", `${phase}: stopFailed must not add a note`);
  }
});

test("card model: an install-stage failure gets its own note, not the stop-failure one", () => {
  // ENOTDIR while removing the old bundle happened after a successful backend
  // stop; the card must not tell the user the backend failed to stop.
  const zh = updateCardModel("ready", "0.4.1", 100, "zh-CN", false, false, true, false, true);
  assert.equal(zh.title, "更新已下载，可以安装");
  assert.equal(zh.actionLabel, "重启并安装");
  assert.equal(zh.note, "更新安装失败，更新尚未安装，请重试");
  assert.ok(!zh.note.includes("停止后端失败"), "install failure must not blame the backend stop");

  const en = updateCardModel("ready", "0.4.1", 100, "en", false, false, true, false, true);
  assert.equal(en.note, "Could not install the update, so it was not installed. Please try again.");
  assert.ok(!/[一-龥]/.test(en.title + en.note + en.actionLabel + en.dismissLabel), "en copy must carry no CJK");

  // While an install is in progress the installing note wins; a failed stop
  // and an install failure are distinct notes.
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", true, false, false, false, true).note, "");
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", false, true, false, false, true).note, "停止后端失败，更新尚未安装，请重试");
});

test("card model: downloading shows a percentage, button inert, close hidden", () => {
  const zh = updateCardModel("downloading", "0.4.1", 42.7, "zh-CN");
  assert.equal(zh.visible, true);
  assert.equal(zh.title, "正在下载 42%", "floored, not rounded");
  assert.equal(zh.busy, true);
  assert.equal(zh.progress, 42.7, "raw percent kept for the bar width");
  const en = updateCardModel("downloading", "0.4.1", 42.7, "en");
  assert.equal(en.title, "Downloading 42%");
  assert.equal(en.actionLabel, "Downloading…");
  assert.equal(en.busy, true);
});

test("card model: downloading with an unknown total drops the percentage", () => {
  const zh = updateCardModel("downloading", "0.4.1", null, "zh-CN");
  assert.equal(zh.title, "正在下载", "no dangling space or NaN");
  assert.equal(zh.progress, null);
  assert.equal(zh.busy, true);
});

test("card model: ready offers 「重启并安装」", () => {
  const zh = updateCardModel("ready", "0.4.1", 100, "zh-CN");
  assert.equal(zh.visible, true);
  assert.equal(zh.title, "更新已下载，可以安装");
  assert.equal(zh.actionLabel, "重启并安装");
  assert.equal(zh.busy, false);
  assert.equal(zh.progress, null, "a finished transfer shows no bar");
  const en = updateCardModel("ready", "0.4.1", 100, "en");
  assert.equal(en.actionLabel, "Restart and install");
});

test("card model: an install in progress is busy and says so in both languages", () => {
  // F12: the button must not keep reading as an offer once the install has
  // begun — that is what invites the second click the guard now ignores.
  const zh = updateCardModel("ready", "0.4.1", 100, "zh-CN", true);
  assert.equal(zh.visible, true);
  assert.equal(zh.busy, true, "the button is inert while installing");
  assert.equal(zh.actionLabel, "正在安装…");
  assert.equal(zh.version, "0.4.1", "the version stays on the card");
  const en = updateCardModel("ready", "0.4.1", 100, "en", true);
  assert.equal(en.busy, true);
  assert.equal(en.actionLabel, "Installing…");
  // The flag only has meaning for a ready card; elsewhere it changes nothing.
  assert.equal(updateCardModel("available", "0.4.1", null, "zh-CN", true).busy, false);
});

test("card model: an install in progress is marked, and nothing else is", () => {
  // Design D2 place 3. "Installing" has no measurable progress, so the card
  // shows a moving bar that says "working" without claiming a percentage.
  // The renderer needs to tell it apart from a download (busy with a known
  // percentage) and from a ready card (busy false), hence a flag of its own.
  const installing = updateCardModel("ready", "0.4.1", 100, "zh-CN", true);
  assert.equal(installing.installing, true, "the install state is marked");
  assert.equal(installing.progress, null, "an install claims no percentage");
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", false).installing, false);
  assert.equal(updateCardModel("available", "0.4.1", null, "zh-CN", false).installing, false);
  // The flag only has meaning for a ready card; elsewhere it changes nothing.
  assert.equal(updateCardModel("downloading", "0.4.1", 40, "zh-CN", true).installing, false);
  assert.equal(updateCardModel("downloading", "0.4.1", 40, "zh-CN", true).progress, 40);
  assert.equal(updateCardModel("idle", "", null, "zh-CN", true).installing, false);
});

// --- setupAutoUpdate flow (fake updater, injected timers) ----------------------

interface ScheduledFn { fn: () => void; delay: number }

function makeFakeUpdater(): AutoUpdaterLike & {
  events: Map<string, ((...a: unknown[]) => void)[]>;
  checks: number;
  downloads: number;
  installs: { silent?: boolean; forceRunAfter?: boolean }[];
  lastDownload: unknown;
  autoDownloadValue: boolean;
  autoInstallValue: boolean;
  setChecks(n: number): void;
  setDownloads(n: number): void;
} {
  const events = new Map<string, ((...a: unknown[]) => void)[]>();
  const state = {
    checks: 0,
    downloads: 0,
    installs: [] as { silent?: boolean; forceRunAfter?: boolean }[],
    lastDownload: undefined as unknown,
    /** The version a check reports, or null for "the updater is inactive"
     *  (a development build). Set by `reportOnCheck`. */
    available: null as null | string,
  };
  const updater = {
    autoDownload: true, // deliberately true: setup must force it false
    autoInstallOnAppQuit: true,
    // [W45] A stub HTTP layer so setupAutoUpdate has something to instrument.
    // It records what createRequest was called with, which is exactly what the
    // narration reads; the real executor is not needed to prove the wrapping.
    httpExecutor: {
      createRequest(options: unknown, _callback: unknown) { return options; },
    },
    on(event: string, listener: (...a: unknown[]) => void) {
      const list = events.get(event) ?? [];
      list.push(listener);
      events.set(event, list);
      return updater;
    },
    /** Makes the next check report this version the way the real updater
     *  does: it emits update-available BEFORE resolving. */
    reportOnCheck(version: string) { state.available = version; },
    async checkForUpdates() {
      state.checks++;
      const version = state.available;
      if (version !== null) {
        for (const l of events.get("update-available") ?? []) l({ version });
        return { isUpdateAvailable: true, updateInfo: { version } };
      }
      return null;
    },
    async downloadUpdate() { state.downloads++; return state.lastDownload; },
    quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
      state.installs.push({ silent: isSilent, forceRunAfter: isForceRunAfter });
    },
    events,
    // live views over the mutable state (spread would snapshot at 0)
    get checks() { return state.checks; },
    get downloads() { return state.downloads; },
    get installs() { return state.installs; },
    setChecks(n: number) { state.checks = n; },
    setDownloads(n: number) { state.downloads = n; },
  } as unknown as ReturnType<typeof makeFakeUpdater>;
  return updater;
}

function makeSetupHarness(opts?: {
  locale?: "zh-CN" | "en";
  stackFacts?: () => { hasHandle: boolean; stopInFlight: boolean };
  stopStack?: () => Promise<void>;
  dismissStore?: DismissStore;
  /** Issue #2610: platform passed to setupAutoUpdate (default win32). */
  platform?: "win32" | "darwin";
  /** Issue #2610: marker store (default an in-memory store). */
  installMarkerStore?: InstallMarkerStore;
  /** Issue #2610 (A): stale-marker flag from the early startup gate. */
  initialInstallAborted?: boolean;
  /** Issue #2610: clock for the marker timestamp. */
  now?: () => number;
  /** Issue #2610 (F1): extra handoff work that may throw. */
  onInstallHandoff?: () => void;
  /** Issue #2610 follow-up: build identity recorded in the install marker. */
  readBuildIdentity?: () => { repoCommit?: string; builtAt?: string };
}) {
  const updater = makeFakeUpdater();
  const timers: ScheduledFn[] = [];
  const logs: string[] = [];
  /** [W41] Every card model pushed to the renderer, in order. */
  const cards: UpdateCardModel[] = [];
  /** Issue #2546 small issue 3: onDrainBlocked now receives the REASON. */
  const drainBlockedMessages: string[] = [];
  /** [W42] Verdicts reported back to the settings page's 「检查更新」 button. */
  const checkResults: CheckResult[] = [];
  const drainDismissedEvents: number[] = [];
  /** [W45] Every progress step the manual check narrated, in order. */
  const progressSteps: string[] = [];
  /** Issue #2610: handoff notifications posted before quitAndInstall. */
  let handoffCalls = 0;
  const memoryMarkerStore: InstallMarkerStore & { marker: InstallMarker | null } = {
    marker: null,
    read() { return this.marker ? { ...this.marker } : null; },
    write(marker) { this.marker = { ...marker }; },
    clear() { this.marker = null; return true; },
  };
  const markerStore = opts?.installMarkerStore ?? memoryMarkerStore;
  let retryHook: (() => void) | null = null;
  let dismissHook: (() => void) | null = null;
  let cardAction: (() => void) | null = null;
  let cardDismiss: (() => void) | null = null;
  let cardRepaint: (() => void) | null = null;
  let checkNowHook: (() => void) | null = null;
  let locale: "zh-CN" | "en" = opts?.locale ?? "zh-CN";
  const app = {
    getVersion: () => "0.3.0",
    on: (_e: string, _l: () => void) => {},
  } as unknown as Parameters<typeof setupAutoUpdate>[0]["app"];
  let stopCalls = 0;
  const harness = {
    updater,
    timers,
    logs,
    cards,
    checkResults,
    drainBlockedMessages,
    drainDismissedEvents,
    progressSteps,
    get stopCalls() { return stopCalls; },
    get handoffCalls() { return handoffCalls; },
    markerStore: memoryMarkerStore,
    /** The card currently on screen (last push). */
    get card(): UpdateCardModel { return cards[cards.length - 1]; },
    fire(event: string, ...args: unknown[]) {
      for (const l of updater.events.get(event) ?? []) l(...args);
    },
    runTimers() { for (const t of timers.splice(0)) t.fn(); },
    /** Simulates the user clicking the card's action button (「开始更新」 /
     *  「重启并安装」) — the overlay calls this over IPC. */
    clickCard() { cardAction?.(); },
    /** Simulates the user clicking the card's × close button. */
    clickCardClose() { cardDismiss?.(); },
    /** Simulates the SPA reporting a different language (repaint hook). */
    switchLocale(next: "zh-CN" | "en") { locale = next; cardRepaint?.(); },
    /** Simulates the user clicking "stop and install" in the F8 dialog. */
    clickDrainRetry() { retryHook?.(); },
    /** Simulates the user clicking "not now" in the F15 drain dialog. */
    clickDrainDismiss() { dismissHook?.(); },
    /** Simulates the user clicking「检查更新」on the settings page, then lets
     *  the check settle. Resolves once the result has been reported. */
    async checkNow() { checkNowHook?.(); await flush(2); },
  };
  setupAutoUpdate({
    app,
    autoUpdater: updater,
    log: line => logs.push(line),
    onCard: model => cards.push(model),
    locale: () => locale,
    stackFacts: opts?.stackFacts ?? (() => ({ hasHandle: false, stopInFlight: false })),
    stopStack: opts?.stopStack ?? (async () => { stopCalls++; }),
    setTimeout: ((fn: () => void, delay: number) => {
      timers.push({ fn, delay });
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    onDrainBlocked: msg => drainBlockedMessages.push(msg),
    onDrainDismissed: () => drainDismissedEvents.push(1),
    registerDrainRetry: retry => { retryHook = retry; },
    registerDrainDismiss: dismiss => { dismissHook = dismiss; },
    registerCardAction: action => { cardAction = action; },
    registerCardDismiss: dismiss => { cardDismiss = dismiss; },
    registerCardRepaint: repaint => { cardRepaint = repaint; },
    registerCheckNow: checkNow => { checkNowHook = checkNow; },
    onCheckResult: result => checkResults.push(result),
    dismissStore: opts?.dismissStore,
    onCheckProgress: step => progressSteps.push(step),
    platform: opts?.platform,
    onInstallHandoff: () => { handoffCalls++; opts?.onInstallHandoff?.(); },
    installMarkerStore: markerStore,
    readBuildIdentity: opts?.readBuildIdentity,
    initialInstallAborted: opts?.initialInstallAborted,
    now: opts?.now,
  });
  return harness;
}

/** Let the fake updater's promises and the stopStack chains settle. */
async function flush(times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise(r => setImmediate(r));
}

/** Drive one provider request through the instrumented HTTP layer the way
 *  electron-updater's providers do. Returns what createRequest received, so a
 *  case can also prove the original was still called — instrumentation that
 *  swallowed the request it narrates would break updates entirely. */
function providerRequest(updater: ReturnType<typeof makeFakeUpdater>, url: string): unknown {
  return updater.httpExecutor!.createRequest({ protocol: "https:", hostname: "", path: url }, () => {});
}

/** A setup wired only for narration: records steps, exposes checkNow. */
function narrationHarness() {
  const updater = makeFakeUpdater();
  const steps: string[] = [];
  let hook: (() => void) | null = null;
  setupAutoUpdate({
    app: { getVersion: () => "0.4.2", on: () => {} } as unknown as Parameters<typeof setupAutoUpdate>[0]["app"],
    autoUpdater: updater,
    log: () => {},
    onCard: () => {},
    locale: () => "zh-CN",
    stackFacts: () => ({ hasHandle: false, stopInFlight: false }),
    stopStack: async () => {},
    setTimeout: (() => 0) as unknown as typeof setTimeout,
    registerCheckNow: fn => { hook = fn; },
    onCheckProgress: step => steps.push(step),
  });
  return { updater, steps, click: () => hook?.(), request: (url: string) => providerRequest(updater, url) };
}

test("checkNow: a manual check narrates the requests it actually makes", async () => {
  const h = narrationHarness();
  h.click();
  // The click opens with a placeholder because no URL is known yet. A step
  // emitted before any request went out would be a claim, not a report.
  assert.deepEqual(h.steps, ["waiting"], "the click opens with an honest placeholder");

  h.request("https://github.com/o/r/releases.atom");
  h.request("https://github.com/o/r/releases/download/v0.4.3/latest.yml");
  assert.deepEqual(h.steps, ["waiting", "resolve-release", "fetch-manifest"],
    "each real request names its step, in the order they go out");

  // The same URL must not re-emit: the row would flicker between identical
  // sentences for no reason the reader can see.
  h.request("https://github.com/o/r/releases/download/v0.4.3/latest.yml");
  assert.equal(h.steps.length, 3, "the same step twice is not news");
});

test("checkNow: narration stops when the verdict lands", async () => {
  const h = narrationHarness();
  h.click();
  h.request("https://github.com/o/r/releases.atom");
  await flush(2);
  // A later periodic check or a download reuses the same instrumented layer;
  // it must stay silent, because narration belongs to the click that asked.
  h.request("https://github.com/o/r/releases.atom");
  assert.deepEqual(h.steps, ["waiting", "resolve-release"],
    "after the verdict, further requests are not narrated");
});

test("the periodic check never narrates, though it shares the HTTP layer", async () => {
  const h = narrationHarness();
  // setupAutoUpdate schedules the first periodic check; run it.
  await flush(2);
  h.updater.setChecks(0);
  await h.updater.checkForUpdates();
  h.request("https://github.com/o/r/releases.atom");
  assert.deepEqual(h.steps, [],
    "a background probe is silent by design (F11); narrating it would be noise in a place nobody is looking");
});

test("checkNow: a check that throws before returning a promise does not leave narration on", async () => {
  // electron-updater's checkForUpdates() is declared async, so the chain in
  // the click handler has a promise to attach to. The declaration is not a
  // guarantee to build on: anything that throws on the way to the first await
  // inside it still rejects the promise, but a build where the call itself
  // throws leaves the handler with no promise at all. The flag that makes the
  // shared HTTP layer speak must not depend on which of the two happened.
  const results: string[] = [];
  const verdicts: { kind: string }[] = [];
  let clickHook: (() => void) | null = null;
  // A harness wired to record the verdict, with an updater whose check throws
  // instead of returning anything.
  const throwing = makeFakeUpdater();
  (throwing as unknown as { checkForUpdates: () => unknown }).checkForUpdates = () => {
    throw new Error("Cannot read properties of undefined (reading 'provider')");
  };
  setupAutoUpdate({
    app: { getVersion: () => "0.4.2", on: () => {} } as unknown as Parameters<typeof setupAutoUpdate>[0]["app"],
    autoUpdater: throwing,
    log: () => {},
    onCard: () => {},
    locale: () => "zh-CN",
    stackFacts: () => ({ hasHandle: false, stopInFlight: false }),
    stopStack: async () => {},
    setTimeout: (() => 0) as unknown as typeof setTimeout,
    registerCheckNow: fn => { clickHook = fn; },
    onCheckProgress: step => results.push(step),
    onCheckResult: r => { verdicts.push(r); },
  });
  await flush(2);
  assert.doesNotThrow(() => clickHook?.(),
    "the click must survive a check that throws before returning a promise");
  await flush(2);
  // The button that asked is told the check failed.
  assert.deepEqual(verdicts.map(v => v.kind), ["error"],
    "a failed check reports a failure to the click that asked for it");
  // A later background probe shares the HTTP layer; it must stay silent.
  throwing.httpExecutor!.createRequest({ protocol: "https:", hostname: "", path: "https://github.com/o/r/releases.atom" }, () => {});
  assert.deepEqual(results, ["waiting"],
    "narration ended with the failed click; the background request is not narrated");
});

test("the periodic check survives a check that throws before returning a promise", async () => {
  // The periodic probe runs from a timer callback. An exception out of it
  // would not just lose one probe: nothing would reschedule the next one, so
  // automatic checks would stop for the rest of the session.
  const updater = makeFakeUpdater();
  const logs: string[] = [];
  const timers: { fn: () => void; delay: number }[] = [];
  let calls = 0;
  (updater as unknown as { checkForUpdates: () => unknown }).checkForUpdates = () => {
    calls++;
    throw new Error("Cannot read properties of undefined (reading 'provider')");
  };
  setupAutoUpdate({
    app: { getVersion: () => "0.4.2", on: () => {} } as unknown as Parameters<typeof setupAutoUpdate>[0]["app"],
    autoUpdater: updater,
    log: line => logs.push(line),
    onCard: () => {},
    locale: () => "zh-CN",
    stackFacts: () => ({ hasHandle: false, stopInFlight: false }),
    stopStack: async () => {},
    setTimeout: ((fn: () => void, delay: number) => { timers.push({ fn, delay }); return 0; }) as unknown as typeof setTimeout,
  });
  await flush(2);
  // The fake timer only records; the first probe is fired by hand, the way
  // the real timer would.
  assert.equal(timers.length, 1, "the first periodic check is scheduled");
  assert.doesNotThrow(() => timers[0].fn(), "a failed check does not throw out of the timer callback");
  await flush(2);
  assert.equal(calls, 1, "the first periodic check ran");
  assert.ok(logs.some(line => line.startsWith("update check failed:")),
    "the failure is logged as a failed check");
  // The next scheduled probe runs too, and fails the same calm way.
  assert.equal(timers.length, 2, "a further probe was scheduled after the failure");
  assert.doesNotThrow(() => timers[1].fn());
  await flush(2);
  assert.equal(calls, 2, "the next probe still runs after a failed one");
});

test("checkStepForUrl: only the three real provider requests are named, the rest stay honest", () => {
  // URLs taken off the wire by instrumenting electron-updater@6.8.12's
  // httpExecutor; the first is the one it actually requested against v0.4.2.
  assert.equal(checkStepForUrl("https://github.com/o/r/releases.atom"), "resolve-release");
  assert.equal(checkStepForUrl("https://github.com/o/r/releases/download/v0.4.3/latest.yml"), "fetch-manifest");
  assert.equal(checkStepForUrl("https://github.com/o/r/releases/download/v0.4.3/setup.exe.blockmap"), "fetch-artifact");
  assert.equal(checkStepForUrl("https://github.com/o/r/releases/download/v0.4.3/App-0.4.3.exe"), "fetch-artifact");
  // A mirror, a self-hosted API or a future electron-updater version could ask
  // for anything; naming it wrongly is the same class of bug as blaming the
  // network for a missing file, so unknown URLs stay unnamed.
  assert.equal(checkStepForUrl("https://example.com/api/v3/repos/o/r/releases"), "waiting");
  assert.equal(checkStepForUrl(""), "waiting");
});

test("the HTTP instrumentation still calls through to the original request", () => {
  const h = narrationHarness();
  h.click();
  const passed = h.request("https://github.com/o/r/releases.atom");
  // The stub echoes its options; if the wrapper swallowed the call this would
  // be undefined and every real update would silently stop working.
  assert.deepEqual(passed, { protocol: "https:", hostname: "", path: "https://github.com/o/r/releases.atom" },
    "instrumentation must not consume the request it narrates");
});

test("flow: knobs forced off, first check scheduled after cold-start delay", () => {
  const h = makeSetupHarness();
  assert.equal(h.updater.autoDownload, false, "autoDownload must be forced off (F11)");
  assert.equal(h.updater.autoInstallOnAppQuit, false, "autoInstallOnAppQuit must be forced off");
  assert.equal(h.updater.checks, 0, "no immediate check at startup");
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].delay, UPDATE_FIRST_CHECK_DELAY_MS);
});

test("flow: timer fires checkForUpdates, then reschedules on the interval", async () => {
  const h = makeSetupHarness();
  h.runTimers();
  // The check is requested one tick after the timer fires (see runCheck), so
  // the count is read once that tick has passed.
  await flush();
  assert.equal(h.updater.checks, 1);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].delay, UPDATE_CHECK_INTERVAL_MS);
});

// --- [W41] card-driven flow --------------------------------------------------
// The card replaces the modal prompt: discovery paints the card and NOTHING
// is downloaded until the user clicks; the install waits for a second click.
// Both decisions are the user's, and neither is modal.

test("flow (W41): startup paints an invisible card (idle)", () => {
  const h = makeSetupHarness();
  assert.equal(h.cards.length, 1, "one initial paint so the renderer has state");
  assert.equal(h.card.visible, false, "nothing offered → card hidden");
});

test("flow (W41): update-available paints the card and downloads NOTHING", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  assert.equal(h.updater.downloads, 0, "discovery must never start the transfer");
  assert.equal(h.card.visible, true);
  assert.equal(h.card.title, "新版本已就绪");
  assert.equal(h.card.actionLabel, "开始更新");
  assert.equal(h.card.version, "0.3.1");
  assert.equal(h.card.busy, false);
});

test("flow (W41): clicking the card starts exactly one download", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  assert.equal(h.updater.downloads, 1);
  assert.equal(h.card.busy, true, "card flips to downloading immediately");
  assert.equal(h.card.title, "正在下载", "no percentage until the first progress tick");
  // A second click while the transfer runs must not start another one.
  h.clickCard();
  assert.equal(h.updater.downloads, 1);
});

test("flow (W41): download-progress ticks update the card percentage", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("download-progress", { percent: 12.4 });
  assert.equal(h.card.title, "正在下载 12%");
  assert.equal(h.card.progress, 12.4);
  h.fire("download-progress", { percent: 87.9 });
  assert.equal(h.card.title, "正在下载 87%");
  assert.equal(h.card.progress, 87.9);
  assert.equal(h.updater.downloads, 1, "progress ticks never re-download");
});

test("flow (W41): update-downloaded flips the card to ready and installs NOTHING", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  assert.equal(h.updater.installs.length, 0, "no install without a second click");
  assert.equal(h.stopCalls, 0, "backend untouched");
  assert.equal(h.card.title, "更新已下载，可以安装");
  assert.equal(h.card.actionLabel, "重启并安装");
  assert.equal(h.card.busy, false);
});

test("flow (W41): clicking ready runs the drain gate, stops the stack, installs visibly", async () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(2); // stopStack promise + quitAndInstall
  assert.equal(h.stopCalls, 1, "the backend is stopped before the swap");
  assert.equal(h.updater.installs.length, 1);
  assert.equal(h.updater.installs[0].silent, false, "never a silent install");
  assert.equal(h.updater.installs[0].forceRunAfter, true);
});

test("flow (W41): a second click on a ready card never jumps ahead of the stop in flight", async () => {
  // F12. The drain gate reads the stack facts at click time. The fake below
  // mirrors main.ts exactly: the stop flag is raised for the duration, and
  // (review F1) the handle is cleared only once the stop RESOLVED. A later
  // click therefore reads "stopping" — blocked, never a second stop — and
  // holds the stop open to keep that window open.
  let stack: { stop: () => Promise<void> } | null = null;
  let stopInFlight = false;
  let finishStop: () => void = () => {};
  const stopping = new Promise<void>(resolve => { finishStop = resolve; });
  stack = { stop: () => stopping };
  let stopCalls = 0;
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: stack !== null, stopInFlight }),
    stopStack: async () => {
      const s = stack;
      if (!s) return;
      stopInFlight = true;
      try {
        stopCalls++;
        await s.stop();
        if (stack === s) stack = null; // main.ts (F1): only after success
      } finally { stopInFlight = false; }
    },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  assert.equal(h.card.busy, false, "a ready card offers the install until it is clicked");
  h.clickCard(); // gate blocks: the backend is running
  assert.equal(h.drainBlockedMessages.length, 1);
  h.clickDrainRetry(); // "stop and install": the stop starts and stays in flight
  assert.equal(stopCalls, 1, "the stop starts with the retry click");
  assert.equal(h.card.busy, true, "the card is busy from the moment the stop starts");
  h.clickCard(); // reads "stopping" now — must not start a second stop
  h.clickCard();
  await flush(2);
  assert.equal(stopCalls, 1, "the backend is stopped once, not once per click");
  assert.equal(h.updater.installs.length, 0, "nothing installs while the stop is in flight");
  assert.equal(h.drainBlockedMessages.length, 3, "the clicks during the stop are turned away by the gate");
  finishStop();
  await flush(3);
  assert.equal(h.updater.installs.length, 1, "the install happens once, after the stop resolves");
  assert.equal(h.updater.installs[0].silent, false);
});

test("flow (W52): a stop that fails puts the ready card back, and the install can be retried", async () => {
  // F31. The card turns busy the moment the stop starts, so a second click
  // cannot jump ahead of it. When the stop fails nothing installs, and the
  // card has to stop being busy, or the button reads "installing" forever
  // over an install that is not happening.
  let attempts = 0;
  const h = makeSetupHarness({
    // The backend is running throughout: the gate blocks the card, and each
    // attempt to install goes through the "stop and install" dialog.
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
    stopStack: async () => {
      attempts++;
      if (attempts === 1) throw new Error("the backend would not stop");
    },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks: the backend is running
  assert.equal(h.drainBlockedMessages.length, 1);
  h.clickDrainRetry(); // "stop and install": the stop fails
  await flush(2);
  assert.equal(h.updater.installs.length, 0, "nothing installs when the stop failed");
  assert.equal(h.card.busy, false, "the card is no longer busy after a failed stop");
  assert.equal(h.card.note, "停止后端失败，更新尚未安装，请重试", "the card says why nothing installed");
  assert.equal(h.card.failed, false, "the download is still fine — no red failure title");
  assert.equal(h.card.actionLabel, "重启并安装", "the card still offers the retry");
  assert.match(h.logs.join("\n"), /update install aborted/, "the failure is written to the log");
  h.clickCard(); // the gate blocks again, since the backend is still running
  assert.equal(h.card.note, "", "clicking again clears the stale failure note");
  assert.equal(h.drainBlockedMessages.length, 2, "the card answers a click again");
  h.clickDrainRetry(); // the second attempt stops the backend and installs
  await flush(3);
  assert.equal(attempts, 2, "a click after the failure starts a new attempt");
  assert.equal(h.updater.installs.length, 1, "the retried install happens once");
});

test("flow (review F1): a failed stop keeps the handle, so the retry click is still gated", async () => {
  // The fake mirrors the fixed main.ts stopStack exactly: the stop flag is
  // raised for the duration, and the handle is cleared only once stop()
  // resolved. The first stop REJECTS, so the handle must still be there when
  // the user clicks again — the gate answers "running" again instead of
  // letting a second stop resolve at once and install over a live backend.
  let stack: { stop: () => Promise<void> } | null = {
    stop: async () => { throw new Error("the backend would not stop"); },
  };
  let stopInFlight = false;
  let attempts = 0;
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: stack !== null, stopInFlight }),
    stopStack: async () => {
      const s = stack;
      if (!s) return;
      stopInFlight = true;
      try {
        attempts++;
        await s.stop();
        if (stack === s) stack = null;
      } finally { stopInFlight = false; }
    },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks: the backend is running
  assert.equal(h.drainBlockedMessages.length, 1);
  h.clickDrainRetry(); // stop fails
  await flush(2);
  assert.equal(attempts, 1);
  assert.equal(h.updater.installs.length, 0, "nothing installs when the stop failed");
  assert.ok(stack !== null, "the handle survives a failed stop");
  assert.equal(h.card.busy, false);
  assert.equal(h.card.note, "停止后端失败，更新尚未安装，请重试");
  h.clickCard(); // gate blocks AGAIN — the handle is still there
  assert.equal(h.drainBlockedMessages.length, 2, "a retry click is turned away by the drain gate, not installed over");
  assert.equal(attempts, 1, "the gate did not start a second stop");
  // Second attempt succeeds: the handle clears after the stop resolved and
  // the install goes through.
  stack = { stop: async () => {} };
  h.clickDrainRetry();
  await flush(3);
  assert.equal(attempts, 2);
  assert.equal(stack, null, "the handle clears once the stop succeeded");
  assert.equal(h.updater.installs.length, 1, "the retried install happens once");
});

test("flow (small issue 2): the stop-failure note follows the language and goes away on dismiss", async () => {
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
    stopStack: async () => { throw new Error("the backend would not stop"); },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks
  h.clickDrainRetry(); // the stop fails
  await flush(2);
  assert.equal(h.card.note, "停止后端失败，更新尚未安装，请重试");
  h.switchLocale("en");
  assert.equal(h.card.note, "Could not stop the backend, so the update was not installed. Please try again.",
    "a repaint carries the note in the new language");
  assert.equal(h.card.title, "Update downloaded");
  h.clickCardClose();
  assert.equal(h.card.visible, false);
  // A new offer of the same (dismissed) version is a fresh card again — no
  // stale note from the previous episode survives the dismiss.
  h.updater.reportOnCheck("0.3.1");
  await h.checkNow();
  assert.ok(h.card.visible, "the manual check re-offers the dismissed version");
  assert.equal(h.card.note, "", "dismissing clears the stop-failure note");
});

test("flow (review F2): a stop-failure note does not carry over onto a newly offered version", async () => {
  // Version X's stop failed, leaving the note on X's ready card. The feed then
  // offers Y. Y's card has never had a stop attempted — its ready card must
  // not say "Could not stop the backend".
  const h = makeSetupHarness({
    locale: "en",
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
    stopStack: async () => { throw new Error("the backend would not stop"); },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks
  h.clickDrainRetry(); // the stop fails
  await flush(2);
  assert.equal(h.card.version, "0.3.1");
  assert.match(h.card.note, /Could not stop the backend/u);
  // A newer version arrives and is offered.
  h.fire("update-available", { version: "0.3.2" });
  assert.equal(h.card.version, "0.3.2");
  assert.equal(h.card.note, "", "the new offer's available card carries no stale note");
  h.clickCard(); // download Y
  h.fire("update-downloaded");
  assert.equal(h.card.version, "0.3.2");
  assert.equal(h.card.note, "", "Y's ready card has no stop-failure note");
  assert.equal(h.card.failed, false);
});

test("flow (mac-upgrade): an install-stage error restores the ready card and allows a retry", async () => {
  // Squirrel.Mac reports a staging / verification failure only as an `error`
  // event — quitAndInstall() returns normally. Without a handler that leaves
  // `installing`, the card stays on 「正在安装…」 forever and every later
  // click returns at the guard in stopStackThenInstall.
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(2);
  assert.equal(h.card.installing, true, "the card shows installing while the install runs");
  assert.equal(h.card.actionLabel, "正在安装…");
  h.fire("error", new Error("could not stage update"));
  assert.equal(h.card.installing, false, "the card is no longer stuck in installing");
  assert.equal(h.card.busy, false, "the button is clickable again");
  assert.equal(h.card.actionLabel, "重启并安装", "the card offers the install again");
  assert.ok(h.logs.some((l) => l.includes("update install failed")), "the failure is logged");
  h.clickCard();
  await flush(2);
  assert.equal(h.updater.installs.length, 2, "a retry starts a second install");
});

test("flow (mac-upgrade): an error while the backend stop is still running leaves the install in flight", async () => {
  // F4. `installing` is raised the moment the stop starts so no second click
  // can jump ahead of it. A check that began before the click can fail during
  // the multi-second stop and emit `error` — that is not an install failure:
  // quitAndInstall has not been dispatched yet. Treating it as one would drop
  // the card back to 「重启并安装」 and let another click start a second
  // stopStack/quitAndInstall while the first is still in flight (F12).
  let finishStop: () => void = () => {};
  const stopping = new Promise<void>(resolve => { finishStop = resolve; });
  let stops = 0;
  const h = makeSetupHarness({
    stopStack: async () => { stops++; await stopping; },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // starts the stop; it stays pending
  await flush(1);
  assert.equal(stops, 1, "the stop starts with the click");
  assert.equal(h.card.installing, true, "the card shows installing from the moment the stop starts");
  h.fire("error", new Error("feed hiccup while stopping"));
  assert.equal(h.card.installing, true, "an error before quitAndInstall is dispatched leaves the card installing");
  assert.equal(h.card.actionLabel, "正在安装…");
  assert.equal(h.card.busy, true, "the button stays inert");
  assert.ok(!h.logs.some((l) => l.includes("update install failed")),
    "an error while the stop is still running is not an install failure");
  h.clickCard();
  h.clickDrainRetry();
  assert.equal(stops, 1, "no click starts a second stop while the first one is running");
  assert.equal(h.updater.installs.length, 0, "nothing installs before the stop resolves");
  finishStop();
  await flush(3);
  assert.equal(h.updater.installs.length, 1, "exactly one install when the stop resolves");
});

test("flow (mac-upgrade): an install in flight is busy for the periodic and the manual check", async () => {
  // F4: while `installing` is true the updater must not start another check —
  // a check that errors mid-stop was what let the error handler clear the
  // install state. Both triggers read the same busy state.
  let finishStop: () => void = () => {};
  const stopping = new Promise<void>(resolve => { finishStop = resolve; });
  const h = makeSetupHarness({ stopStack: async () => { await stopping; } });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(1);
  assert.equal(h.card.installing, true);
  h.runTimers(); // the scheduled probe comes due while the backend is stopping
  await flush(2);
  assert.equal(h.updater.checks, 0, "a periodic check must not start while an install is in flight");
  await h.checkNow();
  assert.deepEqual(h.checkResults.map((r) => r.kind), ["busy"],
    "the settings button is told the updater is busy");
  assert.equal(h.updater.checks, 0, "a manual check must not start either");
  assert.ok(h.logs.some((l) => l.includes("manual check ignored")));
  finishStop();
  await flush(3);
  assert.equal(h.updater.installs.length, 1, "the install still completes once the stop resolves");
});

test("flow (mac-upgrade): an error outside an install only logs and leaves the card alone", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  const before = h.card;
  h.fire("error", new Error("feed hiccup"));
  assert.equal(h.card, before, "the card is untouched by a non-install error");
  assert.ok(h.logs.some((l) => l.includes("updater error")), "the error is still logged");
});

test("flow (W19): a failed stop drops the pending install, so the periodic check is not answered as busy", async () => {
  // A gate-blocked install sets `pendingInstall`. The user then chooses
  // "stop and install" and the stop FAILS. The card goes back to ready,
  // which reads as "you can still act" — so the pending flag must go with
  // it, or the next periodic check (and the manual one) answers "busy"
  // until the app restarts.
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
    stopStack: async () => { throw new Error("the backend would not stop"); },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks: the backend is running
  assert.equal(h.drainBlockedMessages.length, 1);
  h.clickDrainRetry(); // "stop and install": the stop fails
  await flush(2);
  assert.equal(h.updater.installs.length, 0, "nothing installs when the stop failed");
  h.runTimers(); // the next periodic check is due
  await flush(2);
  assert.equal(h.updater.checks, 1, "the pending flag is gone: the periodic check runs");
});

test("flow (W19): closing the card after a failed stop drops the pending install", async () => {
  // The same flag, watched through the other door: after the failed stop
  // the user gives up on this attempt and closes the ready card. A manual
  // check must still answer, which it does only because the flag was
  // dropped when the stop failed (closing the card does not touch it).
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
    stopStack: async () => { throw new Error("the backend would not stop"); },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks
  h.clickDrainRetry(); // the stop fails
  await flush(2);
  h.clickCardClose();
  assert.equal(h.card.visible, false, "the card goes away");
  h.updater.reportOnCheck(null);
  await h.checkNow();
  assert.ok(!h.logs.some(l => l.includes("manual check ignored")),
    "the manual check runs instead of being refused as busy");
});

test("flow (W41): clicking the card while idle does nothing", () => {
  const h = makeSetupHarness();
  h.clickCard();
  assert.equal(h.updater.downloads, 0);
  assert.equal(h.updater.installs.length, 0);
});

test("flow (W41): closing the card drops the offer and stops re-offering it", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  assert.equal(h.card.visible, true);
  h.clickCardClose();
  assert.equal(h.card.visible, false, "card gone");
  assert.equal(h.updater.downloads, 0, "closing never downloads");
  // The same version is not re-offered this session (no nag loop).
  h.fire("update-available", { version: "0.3.1" });
  assert.equal(h.card.visible, false, "dismissed version stays dismissed");
  // A NEWER version still shows: dismissal is per-version, not a mute.
  h.fire("update-available", { version: "0.3.2" });
  assert.equal(h.card.visible, true);
  assert.equal(h.card.version, "0.3.2");
});

// --- design D2, place 1: closing a DOWNLOADED card -----------------------------
// The close handler used to answer only the "available" phase, so on a ready
// card the × did nothing at all. The user's decision: close means "put the
// card away and keep what was downloaded", so a later manual check installs
// without downloading again.

test("flow (D2-1): closing a ready card hides it and keeps the downloaded update", async () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard(); // starts the download
  h.fire("update-downloaded");
  assert.equal(h.card.title, "更新已下载，可以安装", "the card holds a downloaded update");
  h.clickCardClose();
  assert.equal(h.card.visible, false, "the card goes away");
  assert.equal(h.updater.downloads, 1, "closing a ready card starts no new download");
  // Closing installs nothing: a stray click on the card's action must not
  // stop the backend or install.
  h.clickCard();
  await flush(2);
  assert.equal(h.updater.installs.length, 0, "closing never installs");
  assert.equal(h.stopCalls, 0, "the backend is untouched");
});

test("flow (D2-1): a ready card closed once stays closed after a restart", async () => {
  // "The user closed this version" is kept on disk, so a restart does not
  // bring the card back on the first periodic check. The installer that
  // electron-updater cached is not touched: a manual check offers the version
  // again and picks the cached file up.
  const store = new MemoryDismissStore();
  const first = makeSetupHarness({ dismissStore: store });
  first.fire("update-available", { version: "0.3.1" });
  first.clickCard();
  first.fire("update-downloaded");
  first.clickCardClose();
  assert.equal(first.card.visible, false);

  // A new session, reading the same on-disk record.
  const second = makeSetupHarness({ dismissStore: store });
  second.fire("update-available", { version: "0.3.1" });
  assert.equal(second.card.visible, false, "the card must not come back after a restart");

  // The explicit ask is the one path that offers it again, and it needs no
  // new download because the cached installer is still there.
  second.updater.reportOnCheck("0.3.1");
  await second.checkNow();
  assert.equal(second.card.visible, true, "a manual check brings the card back");
  assert.equal(second.updater.downloads, 0, "the cached installer is reused");
});

test("flow (D2-1): a manual check in the same session brings a closed ready card back", async () => {
  const h = makeSetupHarness({ dismissStore: new MemoryDismissStore() });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCardClose();
  assert.equal(h.card.visible, false);
  h.updater.reportOnCheck("0.3.1");
  await h.checkNow();
  assert.equal(h.card.visible, true, "the manual check answers the click with the card");
  assert.equal(h.card.title, "新版本已就绪", "the card is offered again from the top");
  // The user clicks: the download is requested again (the second call of
  // this session), and electron-updater answers it from its cache.
  h.clickCard();
  assert.equal(h.updater.downloads, 2, "one download request per click; the cache answers the second");
});

/** An in-memory stand-in for the on-disk dismiss record, shared between
 *  harnesses to model "the next app session reads what this one wrote". */
class MemoryDismissStore {
  versions = new Set<string>();
  read(): Set<string> { return new Set(this.versions); }
  write(versions: Set<string>): void { this.versions = new Set(versions); }
}

test("flow (W15): the dismiss log says what a dismiss does — the periodic check skips this version", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCardClose();
  const line = h.logs.find(l => l.includes("card dismissed"));
  assert.ok(line, "the dismiss is logged");
  // The version IS skipped by the next periodic check (the case above proves
  // it), and only a manual check brings it back. The log used to promise the
  // opposite ("will re-offer on the next check").
  assert.doesNotMatch(line!, /re-offer on the next check/, "the log must not promise a re-offer that does not happen");
  assert.match(line!, /manual check/, "the log names the one path that does re-offer it");
});

test("flow (W41): engine copy follows the reported locale and repaints on a switch", () => {
  const h = makeSetupHarness({ locale: "en" });
  h.fire("update-available", { version: "0.3.1" });
  assert.equal(h.card.title, "New version available");
  assert.equal(h.card.actionLabel, "Start update");
  // The SPA reports zh-CN: the card on screen switches copy without waiting
  // for the next phase transition.
  h.switchLocale("zh-CN");
  assert.equal(h.card.title, "新版本已就绪");
  assert.equal(h.card.actionLabel, "开始更新");
  assert.equal(h.card.version, "0.3.1", "a repaint keeps the offer");
});

test("flow (W41): a repaint while idle pushes nothing (no phantom card)", () => {
  const h = makeSetupHarness();
  const before = h.cards.length;
  h.switchLocale("en");
  assert.equal(h.cards.length, before, "idle repaint is a no-op");
  assert.equal(h.card.visible, false);
});

test("flow (W41): a failed download is said on the card, and the retry starts a new transfer", async () => {
  const h = makeSetupHarness();
  let attempts = 0;
  (h.updater as unknown as { downloadUpdate: () => Promise<unknown> }).downloadUpdate =
    async () => { attempts += 1; throw new Error("network down"); };
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  await flush(1);
  // Design D7: the card does not go back to looking untouched. It names the
  // failure and keeps the download one click away.
  assert.equal(h.card.title, "下载失败", "the card says the download failed");
  assert.equal(h.card.note, "下载失败，请重试");
  assert.equal(h.card.actionLabel, "重试");
  assert.equal(h.card.busy, false);
  assert.equal(h.card.version, "0.3.1", "the offer is kept");
  assert.ok(h.logs.some(l => l.includes("update download failed")), "the reason is still logged");

  // The user clicks 「重试」: a second download is requested. It fails too,
  // and the card stays on the failure rather than going blank or idle.
  h.clickCard();
  assert.equal(attempts, 2, "the retry is a new transfer, not a repaint");
  assert.equal(h.card.title, "正在下载", "the card shows the transfer while it runs");
  await flush(1);
  assert.equal(h.card.title, "下载失败");
  assert.equal(h.card.note, "下载失败，请重试", "the second failure is shown the same way");
});

test("flow (W41): a failed download that then succeeds leaves no failure on the card", async () => {
  const h = makeSetupHarness();
  let attempts = 0;
  (h.updater as unknown as { downloadUpdate: () => Promise<unknown> }).downloadUpdate =
    async () => { attempts += 1; if (attempts === 1) throw new Error("network down"); return {}; };
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  await flush(1);
  assert.equal(h.card.failed, true);
  h.clickCard();
  await flush(1);
  // While the retry runs, and after it finishes, nothing recalls the earlier
  // failure: the note is gone and the title is back to its usual colour.
  assert.equal(h.card.note, "");
  assert.equal(h.card.failed, false);
  h.fire("update-downloaded");
  assert.equal(h.card.title, "更新已下载，可以安装");
  assert.equal(h.card.note, "");
  assert.equal(h.card.failed, false);
});

test("flow (W41): a failed card can be closed, and a periodic check does not wipe the failure", async () => {
  // Closing a failed card behaves like closing an available one: the version
  // is remembered as dismissed and the periodic check skips it.
  const h = makeSetupHarness();
  (h.updater as unknown as { downloadUpdate: () => Promise<unknown> }).downloadUpdate =
    async () => { throw new Error("network down"); };
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  await flush(1);
  assert.equal(h.card.title, "下载失败");
  // A periodic check finding the same version while the failure is on
  // screen: the card keeps saying what happened.
  h.fire("update-available", { version: "0.3.1" });
  assert.equal(h.card.title, "下载失败", "the same version does not restart the offer");
  assert.equal(h.card.note, "下载失败，请重试");
  h.clickCardClose();
  assert.equal(h.card.visible, false, "the failed card closes");
  h.fire("update-available", { version: "0.3.1" });
  assert.equal(h.card.visible, false, "and the dismissed version stays dismissed");
});

test("flow (W41): a failed card repaints in the new language like any other card", async () => {
  const h = makeSetupHarness({ locale: "zh-CN" });
  (h.updater as unknown as { downloadUpdate: () => Promise<unknown> }).downloadUpdate =
    async () => { throw new Error("network down"); };
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  await flush(1);
  h.switchLocale("en");
  assert.equal(h.card.title, "Download failed");
  assert.equal(h.card.note, "The download did not finish. Please try again.");
  assert.equal(h.card.actionLabel, "Retry");
});

// --- F14: pin the REAL electron-updater event names --------------------------------
// A fake updater accepts any event string, so a typo'd name passes every
// flow test while production never fires the handler (exactly what
// happened with "download-complete"). These assertions compare against
// the actual electron-updater constants so the contract cannot drift.

test("flow (F14): the subscribed event names are the real electron-updater ones", async () => {
  const { UPDATE_DOWNLOADED, DOWNLOAD_PROGRESS } = await import("electron-updater/out/types.js");
  assert.equal(UPDATE_DOWNLOADED, "update-downloaded");
  const h = makeSetupHarness();
  const subscribed = [...h.updater.events.keys()];
  // Every event we subscribe to must exist in the real updater's event set:
  // "update-available" / "update-not-available" / "error" are AppUpdater
  // lifecycle names; "update-downloaded" is the types.js constant.
  const real = new Set([
    "checking-for-update", "update-available", "update-not-available",
    "download-progress", UPDATE_DOWNLOADED, "update-cancelled", "error",
  ]);
  for (const ev of subscribed) {
    assert.ok(real.has(ev), `subscribed event "${ev}" is not a real electron-updater event (F14 regression?)`);
  }
  // And the install path is subscribed to the exact constant.
  assert.ok(subscribed.includes(UPDATE_DOWNLOADED), `must subscribe ${UPDATE_DOWNLOADED}`);
  assert.ok(!subscribed.includes("download-complete"), "the phantom download-complete must stay dead");
});

test("flow: running stack blocks install at the drain gate", async () => {
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();               // start the transfer
  h.fire("update-downloaded"); // card is ready
  h.clickCard();               // user asks to install → gate blocks
  await flush(1);
  assert.equal(h.updater.installs.length, 0, "install must NOT run over a live stack");
  assert.equal(h.stopCalls, 0);
  assert.equal(h.drainBlockedMessages.length, 1, "the drain dialog is offered");
  assert.equal(h.drainBlockedMessages[0], "stack-running", "the dialog is handed the reason, not a pre-rendered sentence");
  assert.equal(h.card.actionLabel, "重启并安装", "card stays ready — the user can retry");
});

test("flow (F8): blocked install goes pending, drain-retry stops the stack and installs", async () => {
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(1);
  assert.equal(h.updater.installs.length, 0);
  assert.equal(h.drainBlockedMessages.length, 1, "onDrainBlocked wired the dialog");
  // User clicks "stop and install" in the F8 dialog.
  h.clickDrainRetry();
  await flush(2); // stopStack promise + quitAndInstall
  assert.equal(h.stopCalls, 1, "retry stops the backend first");
  assert.equal(h.updater.installs.length, 1, "then installs");
  assert.equal(h.updater.installs[0].silent, false, "still a visible install");
  assert.ok(h.logs.some(l => l.includes("drain retry")));
});

test("flow (F8): drain-retry with nothing pending is a no-op", async () => {
  const h = makeSetupHarness();
  h.clickDrainRetry(); // stale dialog click, no download ever completed
  await flush(2);
  assert.equal(h.stopCalls, 0, "must not stop the backend for nothing");
  assert.equal(h.updater.installs.length, 0, "must not install anything");
});

test("flow (F8): pending install suppresses the next periodic check (no duplicate download)", async () => {
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks → pendingInstall
  h.runTimers(); // next periodic check fires while the install is pending
  assert.equal(h.updater.checks, 0, "check skipped while an install is pending");
  assert.equal(h.updater.downloads, 1, "no duplicate download");
});

test("flow (F15): dismissing the drain dialog drops the pending install — periodic checks resume", async () => {
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard(); // gate blocks → pendingInstall
  // While pending, the next check is suppressed (F8's no-duplicate rule).
  h.runTimers();
  await flush();
  assert.equal(h.updater.checks, 0);
  // User clicks 暂不安装.
  h.clickDrainDismiss();
  assert.equal(h.drainDismissedEvents.length, 1, "onDrainDismissed fired");
  // Now the next periodic check runs again.
  h.runTimers();
  await flush();
  assert.equal(h.updater.checks, 1, "checks resume after dismissal");
  assert.equal(h.updater.installs.length, 0, "dismissal must never install");
});

test("flow (F15): dismissal with nothing pending is a no-op", async () => {
  const h = makeSetupHarness();
  h.clickDrainDismiss(); // stale dialog click, nothing ever downloaded
  await flush(1);
  assert.equal(h.drainDismissedEvents.length, 0, "no pending install → no event");
  assert.equal(h.stopCalls, 0);
  assert.equal(h.updater.installs.length, 0);
});

test("flow (F15): after dismissal the card still installs once the backend stops", async () => {
  // The package is on disk; dismissal only drops the PENDING install. The
  // card stays ready, so a later click (now that the backend is down) still
  // installs — no re-download, no zombie pendingInstall.
  let stackDown = false;
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: !stackDown, stopInFlight: false }),
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();            // blocked
  h.clickDrainDismiss();    // dropped
  await flush(1);
  assert.equal(h.updater.downloads, 1, "nothing re-downloads");
  stackDown = true;         // the user stopped the backend in the meantime
  h.clickCard();
  await flush(2);
  assert.equal(h.updater.installs.length, 1, "the on-disk package installs on the next click");
});

test("flow (F8): retry resolves stopStack only after the tree is gone, then installs", async () => {
  let resolveStop: (() => void) | null = null;
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
    stopStack: () => new Promise<void>(resolve => { resolveStop = resolve; }),
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  h.clickDrainRetry();
  await flush(1);
  assert.equal(h.updater.installs.length, 0, "install must wait for stopStack to resolve");
  resolveStop?.();
  await flush(1);
  assert.equal(h.updater.installs.length, 1, "installs once the tree is confirmed gone");
});

test("flow (F9): externalStackAlive counts as a handle for the drain gate", async () => {
  // main.ts maps hasHandle = stack !== null || externalStackAlive; the
  // gate itself only sees hasHandle=true. Verify the blocked path still
  // lands on the F8 pending/dialog flow in that case.
  const h = makeSetupHarness({
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(1);
  assert.equal(h.updater.installs.length, 0);
  assert.equal(h.drainBlockedMessages.length, 1);
  // main.ts stopStack handles both handle and external stacks; after it
  // resolves the retry installs.
  h.clickDrainRetry();
  await flush(2);
  assert.equal(h.updater.installs.length, 1);
});

test("flow: same-version feed glitch never paints the card", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.0" });
  assert.equal(h.card.visible, false);
  assert.equal(h.updater.downloads, 0);
});

test("flow: a repeated update-available for the same version does not restart the card", () => {
  const h = makeSetupHarness();
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard(); // downloading
  const before = h.cards.length;
  h.fire("update-available", { version: "0.3.1" }); // feed glitch mid-transfer
  assert.equal(h.cards.length, before, "no repaint, no phase reset");
  assert.equal(h.updater.downloads, 1);
});

test("flow: check errors are logged, never thrown, schedule continues", async () => {
  const h = makeSetupHarness();
  // make checkForUpdates reject
  (h.updater as unknown as { checkForUpdates: () => Promise<unknown> }).checkForUpdates =
    async () => { throw new Error("offline"); };
  h.runTimers();
  await flush(1); // let the rejection reach the .catch
  assert.ok(h.logs.some(l => l.includes("update check failed")));
  assert.equal(h.timers.length, 1, "next check still scheduled");
  assert.equal(h.card.visible, false, "an offline check paints nothing");
});

// --- W45: a manual check answers with the verdict, not with "done" ------------
//
// The settings button used to report every success as "checked" and every
// failure as "check the network". Both collapsed the information the user
// pressed the button for. These cases pin the mapping from what
// electron-updater actually returns or throws onto the reason the UI renders.

test("classify: a missing channel file is a broken release, not a bad network", () => {
  // ERR_UPDATER_CHANNEL_FILE_NOT_FOUND is what GitHubProvider raises when the
  // tag exists but its assets do not — exactly the v0.4.2 release, whose
  // latest.yml was never uploaded. Every client reported a network problem.
  const absent = Object.assign(new Error("Cannot find latest.yml in the latest release artifacts"), {
    code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
  });
  assert.equal(classifyCheckFailure(absent), "feed-missing");
});

test("classify: the other release-side codes also land on feed-missing", () => {
  for (const code of [
    "ERR_UPDATER_LATEST_VERSION_NOT_FOUND",
    "ERR_UPDATER_NO_PUBLISHED_VERSIONS",
    "ERR_UPDATER_RELEASE_NOT_FOUND",
    "ERR_UPDATER_ASSET_NOT_FOUND",
    "ERR_UPDATER_BLOCKMAP_FILE_NOT_FOUND",
  ]) {
    assert.equal(classifyCheckFailure(Object.assign(new Error(code), { code })), "feed-missing", code);
  }
});

test("classify: transport failures are the network", () => {
  for (const code of ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "CERT_HAS_EXPIRED", "EPIPE"]) {
    assert.equal(classifyCheckFailure(Object.assign(new Error(code), { code })), "network", code);
  }
  // Electron's net stack reports a request that never left as "fetch failed",
  // with no syscall code attached at all.
  assert.equal(classifyCheckFailure(new Error("net::ERR_INTERNET_DISCONNECTED")), "network");
  assert.equal(classifyCheckFailure(new TypeError("fetch failed")), "network");
});

test("classify: a timeout is not blamed on the connection", () => {
  assert.equal(classifyCheckFailure(new Error("request timed out")), "timeout");
  assert.equal(classifyCheckFailure(new Error("ETIMEDOUT in prose only")), "timeout");
});

test("classify: a malformed feed is unknown, not missing", () => {
  // No re-upload of the same file fixes a parse error, and telling the user
  // "the release has no latest.yml" would be a false statement.
  assert.equal(
    classifyCheckFailure(Object.assign(new Error("Cannot parse releases feed"), { code: "ERR_UPDATER_INVALID_RELEASE_FEED" })),
    "unknown",
  );
});

test("classify: an unrecognised error is reported as unknown, never guessed", () => {
  assert.equal(classifyCheckFailure(new Error("something new")), "unknown");
  assert.equal(classifyCheckFailure(undefined), "unknown");
  assert.equal(classifyCheckFailure("a string"), "unknown");
});

/** Drive the registered checkNow hook with a specific updater behaviour. */
function checkNowHarness(check: () => Promise<unknown>) {
  const updater = makeFakeUpdater();
  updater.checkForUpdates = check as unknown as () => Promise<unknown>;
  const results: CheckResult[] = [];
  let hook: (() => void) | null = null;
  setupAutoUpdate({
    app: { getVersion: () => "0.4.2", on: () => {} } as unknown as Parameters<typeof setupAutoUpdate>[0]["app"],
    autoUpdater: updater,
    log: () => {},
    onCard: () => {},
    locale: () => "zh-CN",
    stackFacts: () => ({ hasHandle: false, stopInFlight: false }),
    stopStack: async () => {},
    setTimeout: (() => 0) as unknown as typeof setTimeout,
    registerCheckNow: (fn) => { hook = fn; },
    onCheckResult: (result) => results.push(result),
  });
  return { results, click: () => hook?.() };
}

test("checkNow: an available update is reported with its version", async () => {
  const h = checkNowHarness(async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: "0.4.3" },
  }));
  h.click();
  await flush(2);
  assert.deepEqual(h.results, [{ kind: "available", version: "0.4.3" }],
    "the button must say WHICH version, not just that the check finished");
});

test("checkNow: no update is reported as up-to-date with the running version", async () => {
  const h = checkNowHarness(async () => ({ isUpdateAvailable: false, updateInfo: { version: "0.4.2" } }));
  h.click();
  await flush(2);
  assert.deepEqual(h.results, [{ kind: "up-to-date", current: "0.4.2" }]);
});

test("checkNow: an inactive updater is reported as inactive, not as a failed connection", async () => {
  const h = checkNowHarness(async () => null);
  h.click();
  await flush(2);
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0].kind, "error");
  if (h.results[0].kind === "error") assert.equal(h.results[0].reason, "inactive");
});

test("checkNow: a 404 on the feed surfaces as feed-missing, with the error kept for the log", async () => {
  const h = checkNowHarness(async () => {
    throw Object.assign(new Error("Cannot find latest.yml"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" });
  });
  h.click();
  await flush(2);
  const [result] = h.results;
  assert.equal(result.kind, "error");
  if (result.kind === "error") {
    assert.equal(result.reason, "feed-missing");
    assert.match(result.detail ?? "", /latest\.yml/, "the raw error survives for a bug report");
  }
});

// --- issue #2610: macOS install-window handling (copy, card note, marker) ----
// The macOS install quits the app and hands the bundle to Squirrel's ShipIt,
// which shows no window for about a minute. Reopening the app in that gap
// cancels the install ("App Still Running Error") with no explanation.

test("issue #2610: drain dialog warns the app closes on macOS and keeps the old copy elsewhere", () => {
  const zhMac = drainBlockedDialog("stack-running", "zh-CN", true);
  const enMac = drainBlockedDialog("stack-running", "en", true);
  assert.equal(zhMac.detail,
    "选择「停止并安装」将停止后端进程并关闭应用以安装更新，安装大约需要一分钟；应用会自动重新打开，期间请不要再次打开应用。选「暂不安装」将在下次检查时再次提醒。");
  assert.equal(enMac.detail,
    "Choose “Stop and install” to stop the backend and close the app to install the update. This takes about a minute; the app reopens by itself, so do not reopen it until then. Choose “Not now” to be reminded at the next check.");
  // Language purity on the macOS wording too.
  assert.ok(!/[\u4e00-\u9fff]/u.test(enMac.detail), "macOS en detail carries no CJK");
  assert.ok(/[\u4e00-\u9fff]/u.test(zhMac.detail), "macOS zh detail is Chinese");
  // Title, message and buttons are unchanged — only the detail differs.
  assert.equal(zhMac.title, "ScienceDiscovery 更新");
  assert.deepEqual(enMac.buttons, ["Not now", "Stop and install"]);
  assert.equal(zhMac.message, drainBlockedDialog("stack-running", "zh-CN").message);
  // Default (and explicit false) is the pre-existing Windows/Linux copy.
  assert.equal(drainBlockedDialog("stack-running", "zh-CN", false).detail,
    "选择「停止并安装」将停止后端进程并立即重启安装更新；选「暂不安装」将在下次检查时再次提醒。");
  assert.equal(drainBlockedDialog("stack-stopping", "en").detail,
    "Choose “Stop and install” to stop the backend and restart to install the update now; choose “Not now” to be reminded at the next check.");
  // Both reasons share the macOS detail.
  assert.equal(drainBlockedDialog("stack-stopping", "zh-CN", true).detail, zhMac.detail);
});

test("issue #2610: installing card says the window will close on macOS only", () => {
  const zhMac = updateCardModel("ready", "0.4.1", 100, "zh-CN", true, false, true);
  assert.equal(zhMac.note, "更新即将安装，窗口将关闭，请稍候…");
  assert.equal(zhMac.installing, true);
  assert.equal(zhMac.actionLabel, "正在安装…");
  const enMac = updateCardModel("ready", "0.4.1", 100, "en", true, false, true);
  assert.equal(enMac.note, "The window will close while the update installs…");
  assert.ok(!/[\u4e00-\u9fff]/u.test(enMac.note), "en note carries no CJK");
  // Windows/Linux keep the silent installing note.
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", true, false, false).note, "");
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", true, true, false).note, "",
    "a stop failure is not shown while installing — the macOS hint replaces it");
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", true, true, true).note,
    "更新即将安装，窗口将关闭，请稍候…");
});

test("issue #2610: a stale marker puts 「上次更新未完成」 on the ready card", () => {
  const zh = updateCardModel("ready", "0.4.1", 100, "zh-CN", false, false, false, true);
  assert.equal(zh.note, "上次更新未完成，请重试");
  assert.equal(zh.actionLabel, "重启并安装");
  assert.equal(zh.installing, false);
  assert.equal(zh.failed, false, "the download itself is fine — not the red title");
  const en = updateCardModel("ready", "0.4.1", 100, "en", false, false, false, true);
  assert.equal(en.note, "The last update did not finish. Please try again.");
  assert.ok(!/[\u4e00-\u9fff]/u.test(en.note));
  // A stop failure takes precedence over the stale note; installing shows neither.
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", false, true, false, true).note,
    "停止后端失败，更新尚未安装，请重试");
  assert.equal(updateCardModel("ready", "0.4.1", 100, "zh-CN", true, false, false, true).note, "");
  // F2: the first card after relaunch is the available one — it carries the
  // same hint so an aborted install is never silently re-offered.
  const availZh = updateCardModel("available", "0.4.1", null, "zh-CN", false, false, false, true);
  assert.equal(availZh.note, "上次更新未完成，请重试");
  assert.equal(availZh.actionLabel, "开始更新");
  assert.equal(availZh.failed, false);
  const availEn = updateCardModel("available", "0.4.1", null, "en", false, false, false, true);
  assert.equal(availEn.note, "The last update did not finish. Please try again.");
  assert.ok(!/[\u4e00-\u9fff]/u.test(availEn.note));
  // Without the flag the available card stays plain.
  assert.equal(updateCardModel("available", "0.4.1", null, "zh-CN").note, "");
  // The note only applies to the offer / ready cards.
  for (const phase of ["idle", "downloading"] as const) {
    assert.equal(updateCardModel(phase, "0.4.1", 40, "zh-CN", false, false, false, true).note, "",
      `${phase}: installAborted adds no note`);
  }
});

test("issue #2610: install marker parse/render round-trip and rejects unusable input", () => {
  const marker: InstallMarker = { fromVersion: "0.4.4", startedAt: 1_700_000_000_000 };
  assert.deepEqual(parseInstallMarker(renderInstallMarker(marker)), marker);
  // Build identity is optional and round-trips exactly; legacy markers without
  // it still parse and render in the old shape.
  const withBuild: InstallMarker = {
    fromVersion: "0.4.5", startedAt: 1_700_000_000_000,
    fromRepoCommit: "fddf368d454e496f8d1fcead85f38e23f809ea3e",
    fromBuiltAt: "2026-12-23T13:42:18.739Z",
  };
  assert.deepEqual(parseInstallMarker(renderInstallMarker(withBuild)), withBuild);
  assert.deepEqual(JSON.parse(renderInstallMarker(withBuild)), withBuild);
  assert.equal(renderInstallMarker(marker), JSON.stringify({ fromVersion: "0.4.4", startedAt: 1_700_000_000_000 }));
  assert.deepEqual(parseInstallMarker(JSON.stringify({ fromVersion: "0.4.5", startedAt: 5 })), { fromVersion: "0.4.5", startedAt: 5 });
  // Non-string / blank build fields are ignored, not fatal.
  assert.deepEqual(parseInstallMarker(JSON.stringify({ fromVersion: "0.4.5", startedAt: 5, fromRepoCommit: 7, fromBuiltAt: "  " })),
    { fromVersion: "0.4.5", startedAt: 5 });
  // Anything unusable reads as "no marker" — a corrupt file must never brick startup.
  for (const raw of [null, "", "not json", "[]", "null", "123", "{}",
    JSON.stringify({ fromVersion: "0.4.4" }), JSON.stringify({ startedAt: 1 }),
    JSON.stringify({ fromVersion: "", startedAt: 1 }),
    JSON.stringify({ fromVersion: "  ", startedAt: 1 }),
    JSON.stringify({ fromVersion: "0.4.4", startedAt: "yesterday" }),
    JSON.stringify({ fromVersion: "0.4.4", startedAt: null }),
  ]) {
    assert.equal(parseInstallMarker(raw), null, `expected null for ${String(raw)}`);
  }
  assert.deepEqual(parseInstallMarker(JSON.stringify({ fromVersion: " 0.4.4 ", startedAt: 5 })),
    { fromVersion: "0.4.4", startedAt: 5 }, "the version is trimmed");
});

test("issue #2610: marker classification — fresh/stale × same/new version", () => {
  const now = 1_700_000_600_000;
  const ttl = INSTALL_MARKER_TTL_MS;
  const fresh: InstallMarker = { fromVersion: "0.4.4", startedAt: now - 30_000 };
  const stale: InstallMarker = { fromVersion: "0.4.4", startedAt: now - ttl - 1 };
  // No marker at all.
  assert.equal(classifyInstallMarker(null, "0.4.4", now, ttl), "none");
  // Fresh + same version: the swap is in flight → notify + exit early.
  assert.equal(classifyInstallMarker(fresh, "0.4.4", now, ttl), "installing");
  // Fresh + different version: the swap finished.
  assert.equal(classifyInstallMarker(fresh, "0.4.5", now, ttl), "completed");
  // Stale + same version: the install never finished → explain on the card.
  assert.equal(classifyInstallMarker(stale, "0.4.4", now, ttl), "aborted");
  // Stale + different version: old leftover from an older install → just clear.
  assert.equal(classifyInstallMarker(stale, "0.4.5", now, ttl), "stale");
  // Exactly at the boundary still counts as fresh.
  const edge: InstallMarker = { fromVersion: "0.4.4", startedAt: now - ttl };
  assert.equal(classifyInstallMarker(edge, "0.4.4", now, ttl), "installing");
});

test("marker classification: same appVersion with a different build identity is completed", () => {
  const now = 1_700_000_600_000;
  const ttl = INSTALL_MARKER_TTL_MS;
  const buildA = { repoCommit: "fddf368d454e496f8d1fcead85f38e23f809ea3e", builtAt: "2026-12-23T13:42:18.739Z" };
  const buildB = { repoCommit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", builtAt: "2026-12-24T09:10:11.000Z" };
  const fresh: InstallMarker = { fromVersion: "0.4.5", startedAt: now - 30_000, fromRepoCommit: buildA.repoCommit, fromBuiltAt: buildA.builtAt };

  // The reported bug: 0.4.5 -> daily rebuild 0.4.5. Same version, different build.
  assert.equal(classifyInstallMarker(fresh, "0.4.5", now, ttl, buildB), "completed", "different repoCommit+builtAt → completed");
  // Same version + same build, fresh: the swap really is still in flight.
  assert.equal(classifyInstallMarker(fresh, "0.4.5", now, ttl, buildA), "installing");
  // Same version + same build, stale: the install did not finish.
  assert.equal(classifyInstallMarker({ ...fresh, startedAt: now - ttl - 1 }, "0.4.5", now, ttl, buildA), "aborted");
  // A stale marker is still a completed install when the build changed.
  assert.equal(classifyInstallMarker({ ...fresh, startedAt: now - ttl - 1 }, "0.4.5", now, ttl, buildB), "completed");
  // A rebuild of the same commit (builtAt differs) and a different commit
  // with the same timestamp both count as a different build.
  assert.equal(classifyInstallMarker(fresh, "0.4.5", now, ttl, { repoCommit: buildA.repoCommit, builtAt: buildB.builtAt }), "completed");
  assert.equal(classifyInstallMarker(fresh, "0.4.5", now, ttl, { repoCommit: buildB.repoCommit, builtAt: buildA.builtAt }), "completed");

  // Backward compatibility: an old marker has no build identity, so the
  // version-only rule applies (fresh → installing, stale → aborted).
  const legacy: InstallMarker = { fromVersion: "0.4.5", startedAt: now - 30_000 };
  assert.equal(classifyInstallMarker(legacy, "0.4.5", now, ttl, buildA), "installing", "legacy fresh marker keeps the old rule");
  assert.equal(classifyInstallMarker({ ...legacy, startedAt: now - ttl - 1 }, "0.4.5", now, ttl, buildA), "aborted", "legacy stale marker keeps the old rule");
  // Unknown current build (unreadable version.json) or no comparable pair
  // falls back to the old rule rather than guessing.
  assert.equal(classifyInstallMarker(fresh, "0.4.5", now, ttl), "installing");
  assert.equal(classifyInstallMarker(fresh, "0.4.5", now, ttl, {}), "installing");
  assert.equal(classifyInstallMarker({ fromVersion: "0.4.5", startedAt: now - 1000, fromRepoCommit: "abc" }, "0.4.5", now, ttl, { builtAt: "def" }), "installing");
  // A changed appVersion keeps the original completed/stale split.
  assert.equal(classifyInstallMarker(fresh, "0.4.6", now, ttl, buildA), "completed");
  assert.equal(classifyInstallMarker({ ...fresh, startedAt: now - ttl - 1 }, "0.4.6", now, ttl, buildA), "stale");
});

test("issue #2610: file marker store is best-effort on both sides", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-install-marker-"));
  try {
    const store = fileInstallMarkerStore(dir);
    assert.equal(store.read(), null, "no file → no marker");
    store.write({ fromVersion: "0.4.4", startedAt: 42 });
    assert.equal(readFileSync(join(dir, INSTALL_MARKER_FILE), "utf8"),
      JSON.stringify({ fromVersion: "0.4.4", startedAt: 42 }));
    assert.deepEqual(store.read(), { fromVersion: "0.4.4", startedAt: 42 });
    assert.equal(store.clear(), true, "clear reports success when the file is gone");
    assert.equal(store.read(), null, "clear removes the marker");
    assert.equal(store.clear(), true, "clearing an absent marker reports success");
    // If the marker path cannot be removed (here: it is a directory), clear
    // reports failure instead of pretending success; the caller can log it.
    const blockedDir = join(dir, "blocked");
    mkdirSync(join(blockedDir, INSTALL_MARKER_FILE), { recursive: true });
    const blocked = fileInstallMarkerStore(blockedDir);
    assert.equal(blocked.clear(), false, "a failed removal is reported as false");
    assert.equal(existsSync(join(blockedDir, INSTALL_MARKER_FILE)), true, "the unremovable marker stays on disk");
    // A corrupt file reads as no marker, never throws.
    writeFileSync(join(dir, INSTALL_MARKER_FILE), "{not json", "utf8");
    assert.equal(store.read(), null);
    store.clear();
    assert.equal(store.read(), null, "clear removes the marker");
    // Clearing twice / clearing when absent is a no-op.
    store.clear();
    // A directory that does not exist: write is silent, read returns null.
    const missing = fileInstallMarkerStore(join(dir, "does", "not", "exist"));
    missing.write({ fromVersion: "0.4.4", startedAt: 1 });
    assert.equal(missing.read(), null);
    missing.clear();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("flow (issue #2610): macOS handoff writes the marker and notifies before quitAndInstall", async () => {
  const h = makeSetupHarness({ platform: "darwin", now: () => 123456 });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  // Clicking ready: stop starts; the card already carries the macOS hint.
  h.clickCard();
  assert.equal(h.card.installing, true);
  assert.equal(h.card.note, "更新即将安装，窗口将关闭，请稍候…");
  assert.equal(h.handoffCalls, 0, "no handoff before the backend has stopped");
  assert.equal(h.markerStore.read(), null, "no marker before the backend has stopped");
  await flush(2);
  assert.equal(h.updater.installs.length, 1);
  assert.deepEqual(h.markerStore.read(), { fromVersion: "0.3.0", startedAt: 123456 },
    "the marker records the version that started the install and when");
  assert.equal(h.handoffCalls, 1, "the handoff notification fires once");
});

test("flow: macOS handoff records the running build identity in the marker", async () => {
  const build = { repoCommit: "fddf368d454e496f8d1fcead85f38e23f809ea3e", builtAt: "2026-12-23T13:42:18.739Z" };
  const h = makeSetupHarness({ platform: "darwin", now: () => 123456, readBuildIdentity: () => build });
  h.fire("update-available", { version: "0.4.5" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(2);
  assert.deepEqual(h.markerStore.read(), {
    fromVersion: "0.3.0", startedAt: 123456, fromRepoCommit: build.repoCommit, fromBuiltAt: build.builtAt,
  }, "the marker records both the version and the build that started the swap");
});

test("flow (issue #2610): non-macOS writes no marker, posts no handoff, keeps the old copy", async () => {
  const h = makeSetupHarness({ platform: "win32", now: () => 123456 });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  assert.equal(h.card.note, "", "Windows/Linux installing card keeps no hint");
  await flush(2);
  assert.equal(h.updater.installs.length, 1);
  assert.equal(h.markerStore.read(), null, "no marker on Windows/Linux");
  assert.equal(h.handoffCalls, 0, "no handoff notification on Windows/Linux");
});

test("flow (issue #2610): a failed stop leaves no marker and no handoff; a synchronous quitAndInstall throw clears it", async () => {
  // Stop rejects → nothing installs, no marker, no notification.
  const failed = makeSetupHarness({
    platform: "darwin",
    stackFacts: () => ({ hasHandle: true, stopInFlight: false }),
    stopStack: async () => { throw new Error("backend would not stop"); },
  });
  failed.fire("update-available", { version: "0.3.1" });
  failed.clickCard();
  failed.fire("update-downloaded");
  failed.clickCard(); // gate blocks
  failed.clickDrainRetry(); // stop fails
  await flush(2);
  assert.equal(failed.updater.installs.length, 0);
  assert.equal(failed.markerStore.read(), null, "a failed stop leaves no marker");
  assert.equal(failed.handoffCalls, 0, "a failed stop posts no handoff");

  // quitAndInstall throws synchronously → the marker is cleared so the next
  // launch is not told an install is in flight.
  const h = makeSetupHarness({ platform: "darwin", now: () => 999 });
  h.updater.quitAndInstall = () => { throw new Error("quitAndInstall blew up"); };
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(2);
  assert.equal(h.markerStore.read(), null, "a throwing quitAndInstall clears the marker");
  assert.equal(h.card.busy, false, "the card goes back to ready (installStopFailed path)");
  assert.ok(h.card.note.includes("更新安装失败"), "the install-stage failure note is shown");
  assert.ok(!h.card.note.includes("停止后端失败"), "the backend stop succeeded, so it must not be blamed");
  assert.ok(h.logs.some((l) => l.includes("install stage failed after backend stopped") && l.includes("quitAndInstall blew up")),
    "the log names the install stage and keeps the original error message");
});

test("flow (issue #2610): initialInstallAborted shows the note until the user acts", async () => {
  const h = makeSetupHarness({ platform: "darwin", initialInstallAborted: true });
  h.fire("update-available", { version: "0.3.1" });
  // F2: the very first card after an aborted install is the available one —
  // it must carry the hint, not look like an ordinary offer.
  assert.equal(h.card.visible, true);
  assert.equal(h.card.actionLabel, "开始更新");
  assert.equal(h.card.note, "上次更新未完成，请重试", "the available card explains the aborted install");
  // Acting on the offer consumes the hint: the downloading and ready cards
  // are a fresh attempt, so they do not repeat it.
  h.clickCard();
  assert.equal(h.card.actionLabel, "下载中…");
  assert.equal(h.card.note, "", "acting on the available card clears the stale hint");
  h.fire("update-downloaded");
  assert.equal(h.card.note, "", "the ready card belongs to the fresh attempt");
  // A new click starts the install with the macOS hint.
  h.clickCard();
  assert.equal(h.card.note, "更新即将安装，窗口将关闭，请稍候…", "clicking starts the install");
  await flush(2);
  assert.equal(h.updater.installs.length, 1);

  // Dismiss also clears it.
  const d = makeSetupHarness({ platform: "darwin", initialInstallAborted: true });
  d.fire("update-available", { version: "0.3.1" });
  assert.equal(d.card.note, "上次更新未完成，请重试");
  d.clickCardClose();
  assert.equal(d.card.visible, false);
  // A new offer does not carry the stale note over.
  d.fire("update-available", { version: "0.3.2" });
  assert.equal(d.card.note, "", "the stale note belonged to the previous version");
  d.clickCard();
  d.fire("update-downloaded");
  assert.equal(d.card.note, "", "the stale note belonged to the previous version");
});

test("flow (issue #2610, F1): an asynchronous install error clears the marker", async () => {
  const h = makeSetupHarness({ platform: "darwin", now: () => 5000 });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(2);
  assert.equal(h.updater.installs.length, 1);
  assert.deepEqual(h.markerStore.read(), { fromVersion: "0.3.0", startedAt: 5000 },
    "the marker is on disk while the install is in flight");
  // Squirrel.Mac reports a staging failure asynchronously through `error`
  // while the app is still running. The marker must not survive that: the
  // next launch would otherwise classify it as in-flight and exit early.
  h.fire("error", new Error("SQRLInstallerErrorDomain staging failed"));
  assert.equal(h.markerStore.read(), null, "the async install error clears the in-flight marker");
  assert.equal(classifyInstallMarker(h.markerStore.read(), "0.3.0", 5000 + 1000), "none",
    "the next launch sees no install in flight");
  assert.equal(h.card.busy, false, "the card is back to ready");
  assert.equal(h.card.actionLabel, "重启并安装");
});

test("flow (issue #2610, F1): a throwing handoff clears the marker and keeps the ready card", async () => {
  let n = 0;
  const h = makeSetupHarness({
    platform: "darwin",
    now: () => 7000,
    onInstallHandoff: () => { n++; throw new Error("notification failed"); },
  });
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(2);
  assert.equal(n, 1, "the handoff hook ran");
  assert.equal(h.markerStore.read(), null, "a failed handoff does not leave a marker behind");
  assert.equal(h.updater.installs.length, 0, "quitAndInstall is never reached");
  assert.equal(h.card.busy, false, "the card returns to ready (installStopFailed path)");
  assert.ok(h.card.note.includes("更新安装失败"));
  assert.ok(!h.card.note.includes("停止后端失败"));
});

test("flow: an install-stage failure leaves a retry note that clears on the next click", async () => {
  let attempts = 0;
  const h = makeSetupHarness({ platform: "darwin" });
  h.updater.quitAndInstall = () => {
    attempts += 1;
    if (attempts === 1) throw new Error("ENOTDIR: could not remove old backup");
  };
  h.fire("update-available", { version: "0.3.1" });
  h.clickCard();
  h.fire("update-downloaded");
  h.clickCard();
  await flush(2);
  assert.equal(attempts, 1);
  assert.equal(h.card.busy, false);
  assert.equal(h.card.note, "更新安装失败，更新尚未安装，请重试");
  assert.ok(h.logs.some((l) => l.includes("update install aborted (install stage failed after backend stopped): Error: ENOTDIR")));
  h.clickCard(); // retry: the stale note is cleared before the second attempt
  await flush(2);
  assert.equal(attempts, 2, "the retry reaches quitAndInstall again");
  assert.equal(h.card.note, "更新即将安装，窗口将关闭，请稍候…", "a successful retry replaces the failure note with the installing note");
});
