// [2506] Wiring contract: the pieces that turn a startup rejection into a
// visible failure must stay wired.
//
// The behavioural fix lives in runStartupFlow/surfaceStartupFailure, but
// main.ts cannot be imported by `node --test` (it pulls `electron`), so
// nothing in the 896-test suite notices if a call site goes back to the
// pre-#2506 `void startupFlow(...)` shape — the field bug returns with a
// green board. These assertions lock the FORM, in the style
// agent-watch-gate.test.ts already uses for the same reason.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, "..", "src", "main.ts"), "utf8");

/** Comment-free source: this file's own doc comments quote the bad shapes
 *  (`void startupFlow(...)`), and a comment must not decide the verdict. */
const code = mainSrc
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
  .join("\n");

function extractFunction(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start < 0) return "";
  // Brace-match from the first '{' after the signature.
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}

test("[2506] every startupFlow call goes through runStartupFlow", () => {
  const wrapper = extractFunction(mainSrc, "function runStartupFlow(");
  assert.ok(wrapper, "runStartupFlow must exist");
  assert.match(wrapper, /startupFlow\(proxyEnv,\s*attempt\)/, "the wrapper starts the guarded startup flow");
  assert.match(wrapper, /\.catch\(async \(err\) =>/, "the wrapper is what catches the rejection");
  assert.match(wrapper, /surfaceStartupFailure\(err\)/, "the wrapper routes failures to the visible error state");

  // Strip the wrapper; the only `startupFlow(` left must be the definition.
  const rest = code.replace(extractFunction(code, "function runStartupFlow("), "");
  const calls = rest.match(/startupFlow\(/g) ?? [];
  assert.equal(
    calls.length,
    1,
    `exactly one startupFlow( may remain outside the wrapper (its definition); got ${calls.length}. `
    + "A bare `void startupFlow(...)` call site is the pre-#2506 shape that hung the loading page.",
  );
  assert.match(rest, /async function startupFlow\(/, "the surviving occurrence must be the definition itself");
});

test("[2506] surfaceStartupFailure reloads the page before pushing the error stage", () => {
  const fn = extractFunction(mainSrc, "async function surfaceStartupFailure(");
  assert.ok(fn, "surfaceStartupFailure must exist");
  const reloadAt = fn.indexOf("await showLoading()");
  const pushAt = fn.indexOf('pushStage("error"');
  assert.ok(reloadAt >= 0, "the failure surface must await showLoading()");
  assert.ok(pushAt >= 0, "the failure surface must push the error stage");
  assert.ok(
    reloadAt < pushAt,
    "showLoading() must be awaited BEFORE pushStage: a stage pushed into the outgoing document is dropped "
    + "(the ordering surfaceBackendDead already documents).",
  );
});

test("[2506] the retry path reuses the wrapper", () => {
  const handler = mainSrc.slice(mainSrc.indexOf('ipcMain.handle("sd-shell:retry-backend"'));
  const body = handler.slice(0, handler.indexOf("\n});"));
  assert.match(body, /runStartupFlow\(startupProxyEnv\)/, "retry must not call startupFlow directly");
});

test("[2506] the loading page's open-logs button has a handler on every start", () => {
  // [2506 F5] preload exposes wizard.openLogs on every page and loading.html
  // shows the button on any "error" stage; registering the channel only inside
  // registerWizardIpc left it inert on every daily start.
  const wizardIpc = extractFunction(mainSrc, "function registerWizardIpc(");
  assert.ok(wizardIpc, "registerWizardIpc must exist");
  assert.ok(
    !wizardIpc.includes('"sd-shell:wizard-open-logs"'),
    "open-logs must not live inside registerWizardIpc — the daily branch never calls it",
  );
  assert.ok(
    mainSrc.includes('ipcMain.handle("sd-shell:wizard-open-logs"'),
    "the channel must be registered at module scope, once, for both branches",
  );
  assert.equal(
    mainSrc.split('ipcMain.handle("sd-shell:wizard-open-logs"').length - 1,
    1,
    "registering it twice would throw on the second ipcMain.handle",
  );
});

test("[2506] the ready handler reports its own failures", () => {
  const readyAt = code.indexOf("void app.whenReady()");
  assert.ok(readyAt > 0, "the ready chain must exist");
  const readyEnd = code.indexOf('app.on("window-all-closed"', readyAt);
  const tail = code.slice(readyAt, readyEnd > readyAt ? readyEnd : undefined);
  assert.match(
    tail,
    /\}\)\.catch\(\(err\) => surfaceStartupFailure\(err\)\);/,
    "the whole ready chain needs its catch, not only startupFlow — otherwise a throw in window/tray setup is absorbed silently",
  );
});
