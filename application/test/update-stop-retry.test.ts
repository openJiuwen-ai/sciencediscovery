// Review follow-up (sciencediscovery-bot F1) — a stop that fails must leave
// the drain gate armed.
//
// updater.ts's failed-stop path puts the ready card back and relies on the
// NEXT click being turned away by the drain gate ("the backend is still up,
// so the gate is consulted again on the next click"). That only holds while
// main.ts's stopStack keeps the handle when stop() rejects: the old wiring
// cleared `stack` (and `externalStackAlive`) on ENTRY, so after a rejection
// stackFacts().hasHandle was false, the gate answered "none", and the retry
// went straight to quitAndInstall over a live backend.
//
// main.ts cannot be imported by `node --test` (it pulls `electron`), so this
// is a static contract over the wiring, in the style update-drain-dialog.test.ts
// already uses for the same reason. The behavioural half lives in
// updater.test.ts ("flow (review F1)").
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const mainSrc = readFileSync(join(appDir, "src", "main.ts"), "utf8");
const updaterSrc = readFileSync(join(appDir, "src", "updater.ts"), "utf8");

/** Comment-free source: the comments in this file explain the old shape and
 *  must not decide the verdict. */
const strip = (src: string): string => src
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
  .join("\n");
const code = strip(mainSrc);
const updaterCode = strip(updaterSrc);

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

const stopStackBody = blockAfter(code, "stopStack: async () => {");

test("stop retry (F1): stopStack keeps the owned handle until stop() resolves", () => {
  assert.ok(stopStackBody.length > 0, "main.ts stopStack wiring not found");
  const stopAt = stopStackBody.indexOf("await s.stop()");
  assert.ok(stopAt >= 0, "stopStack must await s.stop()");
  // The only place the owned handle is dropped sits AFTER the awaited stop —
  // a rejected stop leaves `stack` in place so hasHandle stays true.
  const clearAt = stopStackBody.indexOf("stack = null");
  assert.ok(clearAt > stopAt, "stack must be cleared only after stop() resolved, never on entry");
  const before = stopStackBody.slice(0, stopAt);
  assert.equal(before.includes("stack = null"), false, "no handle clearing before the stop succeeded");
  assert.match(
    stopStackBody.slice(stopAt),
    /if \(stack === s\) stack = null;/,
    "the clear is guarded so it cannot drop a replacement handle",
  );
  // A rejected stop must not land in a `finally` that clears the handle.
  const finallyBlocks = stopStackBody.match(/finally\s*\{[^}]*\}/g) ?? [];
  assert.ok(finallyBlocks.length >= 1, "the stop flag still resets in a finally");
  for (const block of finallyBlocks) {
    assert.equal(/stack\s*=\s*null/.test(block), false, "the owned handle must not be cleared in finally");
    assert.equal(/externalStackAlive\s*=\s*false/.test(block), false, "the external flag must not be cleared in finally");
  }
});

test("stop retry (F1): stopStack clears externalStackAlive only after the external stop resolved", () => {
  const extAt = stopStackBody.indexOf("await stopExternalStack(");
  assert.ok(extAt >= 0, "stopStack must await stopExternalStack(...)");
  const clearAt = stopStackBody.indexOf("externalStackAlive = false");
  assert.ok(clearAt > extAt, "externalStackAlive clears only after stopExternalStack resolved");
  assert.equal(stopStackBody.slice(0, extAt).includes("externalStackAlive = false"), false,
    "no optimistic clear before the external stop ran");
});

test("stop retry (F1): the liveness watch ignores the exit caused by the updater's stop", () => {
  // Keeping the handle until stop() resolves means the child's exit event now
  // arrives while stackStopInFlight is true; without the guard the crash
  // watcher would auto-restart the backend right before the installer swaps
  // the app.
  const watch = blockAfter(code, "function watchStackLiveness(");
  assert.ok(watch.length > 0, "watchStackLiveness not found");
  const guardAt = watch.indexOf("if (stackStopInFlight) return;");
  const recoverAt = watch.indexOf("recoverStackAfterDeath(");
  assert.ok(guardAt >= 0, "watchStackLiveness must ignore a stop it asked for");
  assert.ok(recoverAt > guardAt, "the stop guard must come before the recovery path");
  // The unexpected-exit path stays intact for every other exit.
  assert.match(watch, /stack !== handle\) return;/u, "stale-handle guard stays");
});

test("stop retry (F2): the stop-failure note is cleared when a new offer replaces the card", () => {
  // Behavioural coverage lives in updater.test.ts ("flow (review F2)"); this
  // pins the one line the bot asked for in the update-available handler.
  const handler = blockAfter(updaterCode, 'autoUpdater.on("update-available"');
  assert.ok(handler.length > 0, "update-available handler not found");
  const offeredAt = handler.indexOf("offeredVersion = version;");
  const clearAt = handler.indexOf("installStopFailed = false;");
  const phaseAt = handler.indexOf('setPhase("available")');
  assert.ok(offeredAt >= 0 && clearAt > offeredAt && clearAt < phaseAt,
    "installStopFailed must be cleared after the early returns and before the card is repainted");
});
