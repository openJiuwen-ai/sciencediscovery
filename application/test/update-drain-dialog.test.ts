// Issue #2546 small issue 3 — main.ts must build the whole "stop and install"
// dialog from drainBlockedDialog(reason, readShellLocale()), not from hard-coded
// Chinese title/detail/buttons around a message. Before, an English UI showed a
// Chinese title, Chinese detail and Chinese buttons with an English body.
//
// Static contract over main.ts, like the other wiring tests: the dialog is a
// native Electron call that only runs in a packaged app.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const mainSrc = readFileSync(join(appDir, "src", "main.ts"), "utf8");
const updaterSrc = readFileSync(join(appDir, "src", "updater.ts"), "utf8");

test("drain-blocked dialog: main.ts renders the whole dialog from the locale-aware copy", () => {
  const at = mainSrc.indexOf("onDrainBlocked:");
  assert.ok(at >= 0, "onDrainBlocked is not wired in main.ts");
  const block = mainSrc.slice(at, at + 1400);
  // Issue #2610: the call may carry the optional third platform argument
  // (IS_DARWIN → the macOS wording that warns the app will close); the
  // locale-aware two-argument form stays valid for Windows/Linux callers.
  assert.match(block, /drainBlockedDialog\(reason,\s*readShellLocale\(\)(?:\s*,\s*[^)]+)?\)/u,
    "main.ts must build the dialog copy with the shell locale");
  for (const field of ["title: copy.title", "message: copy.message", "detail: copy.detail", "buttons: copy.buttons"]) {
    assert.ok(block.includes(field), `the showMessageBox call must use ${field}`);
  }
  assert.match(mainSrc, /import\s*\{[^}]*\bdrainBlockedDialog\b[^}]*\}\s*from\s*["']\.\/updater\.ts["']/u,
    "main.ts must import drainBlockedDialog from updater.ts");
  // The old hard-coded Chinese strings must be gone from the dialog wiring.
  // (They live in updater.ts's dictionary now.)
  assert.equal(block.includes("ScienceDiscovery 更新"), false, "no hard-coded Chinese title beside the copy");
  assert.equal(block.includes("暂不安装"), false, "no hard-coded Chinese buttons beside the copy");
  assert.equal(block.includes("停止并安装"), false, "no hard-coded Chinese buttons beside the copy");
  // Response handling stays: 1 = stop and install, anything else = defer.
  assert.match(block, /if\s*\(response\s*===\s*1\)/u, "button 1 still means stop-and-install");
});

test("drain-blocked dialog: the old single-message helper is gone (one source of copy)", () => {
  assert.equal(/export function drainGateMessage/u.test(updaterSrc), false,
    "drainGateMessage must be removed — drainBlockedDialog is the only copy source");
  assert.match(updaterSrc, /export function drainBlockedDialog\(/u);
  assert.match(updaterSrc, /export type DrainBlockedReason\s*=\s*"stack-running"\s*\|\s*"stack-stopping"/u);
});
