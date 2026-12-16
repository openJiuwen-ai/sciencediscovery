#!/usr/bin/env node
// Click the first-run wizard's 「下一步」 over CDP.
//
// WHY THIS EXISTS (and why every simpler route was refused):
//
//   The no-user-data cold start is measured from the click on 「下一步」 to the
//   model-configuration page. The smoke has to PRODUCE that click, because the
//   metric's own start point is the click reaching the main process. Every
//   cheaper way to produce it does not work on this page, and each was
//   checked against the real source rather than assumed:
//
//     - keyboard Enter: `wizard.html:164` is `<button id="next" type="button">`
//       with no <form> around it and no keydown listener anywhere in the file,
//       so Enter fires nothing. Measured, not inferred.
//     - SendMessage(BM_CLICK): what `perf-2-install-duration-win.ps1` uses on
//       the NSIS pages. It addresses native `#32770` controls; this button is
//       drawn by Chromium inside the Electron renderer, so there is no HWND to
//       send to.
//     - calling the IPC directly: it would skip the renderer's own click
//       handler, including its `if (!lastCheckOk) return` guard -- so the smoke
//       could "click" a button a user could not have clicked, and measure a
//       span that never happened.
//
//   CDP drives the RENDERER, so `document.getElementById("next").click()` runs
//   the page's own handler exactly as a human click does, and the
//   `SD_PERF("wizard-next-click")` stamp lands in the main process with the
//   same meaning it has for a hand-timed run. That is the property the whole
//   exercise turns on: the collector must measure the same span a person
//   timing it with a stopwatch would measure.
//
// WHY A FILE AND NOT `node -e` (F71b): PowerShell 5.1 strips the single quotes
// before the native call, so an inline script reaches node mangled and dies
// with a parse error that reads like a broken chain.
//
// WHY NO DEPENDENCIES: `application/package.json` ships electron,
// electron-builder, esbuild and typescript; adding a driver library would be a
// new dependency for one click. Node 22 has `fetch` and a global `WebSocket`,
// which is all CDP needs.
//
// argv: <port> [timeoutMs]
// Exit: 0 = the click was delivered; 1 = it was not (the reason is printed).
import { setTimeout as sleep } from "node:timers/promises";

const port = process.argv[2];
const timeoutMs = Number(process.argv[3] ?? 120000);
if (!port) {
  console.error("usage: click-wizard-next.mjs <port> [timeoutMs]");
  process.exit(1);
}

// --- find the wizard page -----------------------------------------------------
// The app may still be on the loading page when this starts, and the wizard is
// a `file://` navigation that only appears once `wizardMode` decided to show it.
// Match on the URL, never on "the first page": the main process can also have
// the loading page open, and driving that one would click nothing.
const deadline = Date.now() + timeoutMs;
let target = null;
while (Date.now() < deadline && !target) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    target = list.find((t) => t.type === "page" && /wizard\.html/.test(t.url ?? "")) ?? null;
  } catch {
    // The debugging port is not listening yet (or the app is between windows).
    // A transient failure is expected here; only the deadline is an error.
  }
  if (!target) await sleep(200);
}
if (!target) {
  console.error(`no wizard.html renderer target on port ${port} within ${timeoutMs}ms`);
  process.exit(1);
}

// --- connect ------------------------------------------------------------------
const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  const resolve = pending.get(message.id);
  if (resolve) {
    pending.delete(message.id);
    resolve(message);
  }
});
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", () => reject(new Error("CDP socket error")), { once: true });
});
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const reply = await send("Runtime.evaluate", { expression, returnByValue: true });
  if (reply.result?.exceptionDetails) {
    throw new Error(`Runtime.evaluate threw: ${JSON.stringify(reply.result.exceptionDetails)}`);
  }
  return reply.result?.result?.value;
};

// --- wait for the button to become clickable ----------------------------------
// `#next` starts `disabled` and is only enabled by `checkDir(path)` resolving
// ok. The page calls `checkDir` once at init (wizard.html:281) with the
// prefilled default dir, so on a normal machine this lifts within a few
// hundred ms -- but it is an IPC round trip plus a statfs, and a machine under
// load can take longer. Clicking while it is still disabled would be a no-op
// (the page's handler also guards on `lastCheckOk`), so waiting is required,
// not defensive.
const readyBy = Date.now() + timeoutMs;
let enabled = false;
while (Date.now() < readyBy && !enabled) {
  try {
    enabled = await evaluate('(() => { const b = document.getElementById("next"); return !!b && !b.disabled; })()');
  } catch {
    // The page can be mid-navigation; retry until the deadline.
  }
  if (!enabled) await sleep(150);
}
if (!enabled) {
  console.error(`#next never became enabled within ${timeoutMs}ms - the data-dir check did not pass`);
  process.exit(1);
}

// --- click it -----------------------------------------------------------------
// `.click()` on the element, not a synthetic MouseEvent dispatched on document:
// the handler is bound to the button, and going through the element is the path
// a real pointer takes.
await evaluate('document.getElementById("next").click()');
console.log("clicked #next (wizard)");
ws.close();
process.exit(0);
