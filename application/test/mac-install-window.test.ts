// Issue #2610 — macOS install-window handling, static wiring contract.
//
// On macOS an in-app update quits the app and hands the bundle swap to
// Squirrel's ShipIt, which shows no window for about a minute; reopening the
// app in that gap starts the old bundle and ShipIt aborts the install
// ("App Still Running Error"). The fix has an IO half that only runs inside a
// packaged Electron app (main.ts), so — like update-stop-retry.test.ts and
// update-drain-dialog.test.ts — this file pins the wiring FORM over the source.
//
// Behavioural half lives in updater.test.ts ("issue #2610" / "flow (issue #2610)").
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const mainSrc = readFileSync(join(appDir, "src", "main.ts"), "utf8");
const updaterSrc = readFileSync(join(appDir, "src", "updater.ts"), "utf8");
const releaseUpdaterSrc = readFileSync(join(appDir, "src", "release-updater.ts"), "utf8");

/** Comment-free source: the comments explain the old shape and must not decide. */
const strip = (src: string): string => src
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
  .join("\n");
const mainCode = strip(mainSrc);

/** From `signature`, return the balanced `{ ... }` block that opens after it. */
function blockAfter(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start < 0) return "";
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return "";
}

const readyAt = mainCode.indexOf("void app.whenReady()");
const readyHandler = readyAt >= 0 ? mainCode.slice(readyAt) : "";

test("issue #2610: the early install-marker gate runs before anything in whenReady", () => {
  assert.ok(readyAt >= 0, "the ready handler must exist");
  const lockAt = readyHandler.indexOf("if (!gotSingleInstanceLock) return;");
  const gateAt = readyHandler.indexOf("checkInstallMarkerEarly()");
  const perfAt = readyHandler.indexOf('SD_PERF("app-ready"');
  const windowAt = readyHandler.indexOf("createWindow()");
  const startupAt = readyHandler.indexOf("runStartupFlow(");
  assert.ok(lockAt >= 0, "the single-instance guard stays at the top");
  assert.ok(gateAt > lockAt, "the marker gate comes after the single-instance guard");
  assert.ok(perfAt > gateAt, "the marker gate runs before the first startup work");
  assert.ok(windowAt > gateAt && startupAt > gateAt, "before any window or startup flow");
  // An in-flight install exits at once: no window, no stack, no wizard.
  const gateToPerf = readyHandler.slice(gateAt, perfAt);
  assert.match(gateToPerf, /===\s*"exiting"/u, "the gate's exiting verdict is handled");
  assert.match(gateToPerf, /app\.exit\(0\)/u, "an in-flight install exits immediately");
  assert.match(gateToPerf, /\breturn;/u, "and returns before the rest of startup");
});

test("issue #2610: the early gate reads the marker only on packaged macOS", () => {
  const fn = blockAfter(mainSrc, "function checkInstallMarkerEarly(");
  assert.ok(fn.length > 0, "checkInstallMarkerEarly must exist in main.ts");
  assert.match(fn, /if\s*\(!IS_DARWIN\s*\|\|\s*!updateEnabled\(app\.isPackaged\)\)\s*return\s*"continue"/u,
    "dev builds and Windows/Linux never read a marker");
  assert.match(fn, /fileInstallMarkerStore\(app\.getPath\("userData"\)\)/u, "the marker lives in userData");
  assert.match(fn, /classifyInstallMarker\(/u, "the pure classifier decides");
  assert.match(fn, /readInstalledIdentity\(\)/u, "the gate reads the running build identity from version.json");
  assert.match(fn, /repoCommit:\s*installed\.repoCommit/u, "repoCommit is compared so a same-version rebuild is not in-flight");
  assert.match(fn, /builtAt:\s*installed\.builtAt/u, "builtAt is compared as the second build-identity signal");
  assert.match(fn, /verdict\s*===\s*"installing"/u, "a fresh marker for this version means in flight");
  assert.match(fn, /notifyInstallInProgress\(\)/u, "the early relaunch notifies before exiting");
  assert.match(fn, /store\.clear\(\)/u, "a stale/completed marker is cleared");
  assert.match(fn, /verdict\s*===\s*"aborted"/u, "a stale marker on the same version is the aborted case");
  assert.match(fn, /installAbortedThisSession\s*=\s*true/u, "the aborted flag reaches setupAutoUpdate");
});

test("issue #2610: main.ts passes the platform to the dialog and wires the handoff", () => {
  // The macOS-only wording rides the optional third argument (IS_DARWIN).
  const copyCall = /drainBlockedDialog\(reason,\s*readShellLocale\(\)\s*,\s*IS_DARWIN\)/u;
  assert.match(mainCode, copyCall, "the dialog copy is told whether installing closes the app");
  // setupAutoUpdate receives the platform, the handoff callback, the marker
  // store and the initial aborted flag.
  const setupAt = mainCode.indexOf("setupAutoUpdate({");
  assert.ok(setupAt >= 0, "setupAutoUpdate is wired");
  const setupBlock = mainCode.slice(setupAt, setupAt + 6000);
  assert.match(setupBlock, /platform:\s*IS_DARWIN\s*\?\s*"darwin"\s*:\s*"win32"/u, "platform is passed through");
  assert.match(setupBlock, /onInstallHandoff:\s*\(\)\s*=>\s*\{\s*notifyInstallInProgress\(\);\s*\}/u,
    "the handoff notification is posted by main.ts (updater.ts never imports electron at runtime)");
  assert.match(setupBlock, /installMarkerStore:\s*fileInstallMarkerStore\(app\.getPath\("userData"\)\)/u,
    "the marker store is the userData file");
  assert.match(setupBlock, /initialInstallAborted:\s*installAbortedThisSession/u,
    "the early gate's aborted flag reaches the updater");
  assert.match(setupBlock, /readBuildIdentity:\s*\(\)\s*=>\s*\{/u,
    "the running build identity is recorded in the in-flight marker");
});

test("issue #2610 follow-up: the swap clears the in-flight marker before relaunching", () => {
  // The build-identity comparison cannot distinguish a reinstall of the exact
  // same build (both appVersion and repoCommit/builtAt equal). Clearing the
  // marker once both renames succeeded is the primary fix for that case.
  const installMac = blockAfter(releaseUpdaterSrc, "function installMac(context: InstallContext): void {");
  assert.ok(installMac.length > 0, "installMac must exist");
  const clearAt = installMac.indexOf("context.clearInstallMarker()");
  const relaunchAt = installMac.indexOf('runOrThrow("open", ["-n", targetApp], "relaunch updated app")');
  assert.ok(clearAt > 0, "installMac clears the install marker after the swap");
  assert.ok(relaunchAt > 0, "installMac still relaunches the updated app");
  assert.ok(clearAt < relaunchAt, "the marker is cleared before `open -n` starts the new instance");
  assert.match(mainCode, /clearInstallMarker:\s*\(\)\s*=>\s*fileInstallMarkerStore\(app\.getPath\("userData"\)\)\.clear\(\),/u,
    "main passes the userData marker clear callback (returning its real result) to the release updater");
  assert.match(installMac, /if \(cleared\) \{\s*context\.log\("update: install marker cleared after swap \(completed\)"\);\s*\} else \{/u,
    "success is logged only when clear actually reported true");
});

test("issue #2610: the handoff notification follows the shell locale and is best-effort", () => {
  const bodyFn = blockAfter(mainSrc, "function installHandoffBody(");
  assert.ok(bodyFn.length > 0, "installHandoffBody must exist");
  assert.match(bodyFn, /readShellLocale\(\)\s*===\s*"en"/u, "the body follows the shell language");
  assert.match(bodyFn, /正在安装更新，请稍候…/u, "zh body");
  assert.match(bodyFn, /Installing the update, please wait…/u, "en body");
  const notifyFn = blockAfter(mainSrc, "function notifyInstallInProgress(");
  assert.match(notifyFn, /Notification\.isSupported\(\)/u, "the notification is guarded");
  assert.match(notifyFn, /new Notification\(\{\s*title:\s*"ScienceDiscovery",\s*body:\s*installHandoffBody\(\)\s*\}\)\.show\(\)/u,
    "same shape as the existing 「后端已就绪」 notification");
});

test("issue #2610: updater.ts keeps the marker write and handoff before quitAndInstall on macOS only", () => {
  const install = blockAfter(updaterSrc, "const stopStackThenInstall = (): void => {");
  assert.ok(install.length > 0, "stopStackThenInstall not found");
  const markerAt = install.indexOf("installMarkerStore?.write(");
  const handoffAt = install.indexOf("onInstallHandoff?.()");
  const quitAt = install.indexOf("autoUpdater.quitAndInstall(false, true)");
  assert.ok(markerAt > 0 && handoffAt > 0 && quitAt > 0, "marker, handoff and quitAndInstall are all present");
  assert.ok(markerAt < quitAt, "the marker is written before quitAndInstall");
  assert.ok(handoffAt < quitAt, "the handoff notification fires before quitAndInstall");
  assert.match(install, /if \(isMac\) \{\s*\/\/ Issue #2610:[\s\S]*?installMarkerStore\?\.write\(/u,
    "marker + handoff are gated on macOS");
  // F1: write, handoff and dispatch sit in one try, so both a synchronous
  // throw and a failed handoff clear the marker again.
  assert.match(install,
    /try \{\s*(?:\/\/[^\n]*\n\s*)*opts\.installMarkerStore\?\.write\([\s\S]*?opts\.onInstallHandoff\?\.\(\);[\s\S]*?autoUpdater\.quitAndInstall\(false, true\);[\s\S]*?\} catch \(err\) \{[\s\S]*?installMarkerStore\?\.clear\(\);[\s\S]*?throw err;/u,
    "a synchronous quitAndInstall / handoff throw clears the marker again");
  // The F4 installDispatched flag stays set right before quitAndInstall.
  const dispatchedAt = install.indexOf("installDispatched = true;");
  assert.ok(dispatchedAt > 0 && dispatchedAt < quitAt, "installDispatched is still set before quitAndInstall");
});

test("issue #2610 (F1): the asynchronous install error clears the marker on macOS", () => {
  const errorAt = updaterSrc.indexOf('autoUpdater.on("error"');
  assert.ok(errorAt > 0, "the error listener must exist");
  const errorBlock = blockAfter(updaterSrc.slice(errorAt), 'autoUpdater.on("error"');
  assert.match(errorBlock, /if \(installing && installDispatched\) \{[\s\S]*?if \(isMac\) opts\.installMarkerStore\?\.clear\(\);[\s\S]*?setPhase\("ready"\);/u,
    "the installing && installDispatched branch clears the marker before returning to ready");
});

test("issue #2610 (F2): the aborted note is rendered on the available card too", () => {
  const model = blockAfter(updaterSrc, "export function updateCardModel(");
  const availableAt = model.indexOf('if (phase === "available") {');
  const idleAt = model.indexOf('if (phase === "idle") {');
  const failedAt = model.indexOf('if (phase === "failed") {');
  assert.ok(availableAt > idleAt && failedAt > availableAt, "available branch sits between idle and failed");
  const availableBlock = model.slice(availableAt, failedAt);
  assert.match(availableBlock, /note:\s*installAborted[\s\S]*?上次更新未完成，请重试[\s\S]*?The last update did not finish\. Please try again\./u,
    "the available card carries the stale-marker hint");
  assert.match(availableBlock, /installAborted\s*\n?\s*\?/u, "the hint is conditional on installAborted");
  // Clicking the available card's button consumes the hint.
  const install = blockAfter(updaterSrc, "const runCardAction = (): void => {");
  const availAction = install.slice(install.indexOf('if (phase === "available" || phase === "failed") {'), install.indexOf('if (phase === "ready") {'));
  assert.match(availAction, /if \(installAborted\) \{ installAborted = false; pushCard\(\); \}/u,
    "acting on the card clears the stale hint");
});
