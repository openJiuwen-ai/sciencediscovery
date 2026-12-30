// Wiring contract for restoring a window onto an attached display (#3058).
// main.ts cannot be imported by `node --test` (it pulls electron), so the
// pure placement logic is covered in window-state.test.ts and the call sites
// are pinned here in the same source-form style as startup-wiring.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, "..", "src", "main.ts"), "utf8");
const code = mainSrc
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
  .join("\n");

function extractFunction(src: string, signature: string): string {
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
  return src.slice(start);
}

test("[3058] createWindow places the restored window with visibleWindowBounds", () => {
  const fn = extractFunction(code, "function createWindow(");
  assert.ok(fn, "createWindow must exist");
  assert.match(fn, /placeBoundsOnAttachedDisplays\(/, "createWindow must clamp restored bounds before BrowserWindow is created");
  const place = extractFunction(code, "function placeBoundsOnAttachedDisplays(");
  assert.ok(place, "placeBoundsOnAttachedDisplays must exist");
  assert.match(place, /visibleWindowBounds\(/, "the placement helper must use the pure placement rule");
});

test("[3058] openMainWindow repositions an existing window that is off-screen", () => {
  const fn = extractFunction(code, "function openMainWindow(");
  assert.ok(fn, "openMainWindow must exist");
  assert.match(fn, /keepMainWindowOnScreen\(/, "openMainWindow must pull an off-screen window back");
  const helper = extractFunction(code, "function keepMainWindowOnScreen(");
  assert.ok(helper, "keepMainWindowOnScreen must exist");
  assert.match(helper, /placeBoundsOnAttachedDisplays\(/, "the helper must use the pure placement rule");
  assert.match(helper, /setPosition\(/, "the helper must move the window back onto a display");
});

test("[3058] screen is watched for display removal and metric changes", () => {
  assert.match(code, /from "electron"/, "electron import must exist");
  assert.match(mainSrc, /\bscreen\b/, "screen must be imported from electron");
  assert.match(code, /screen\.on\("display-removed"/, "display-removed listener must be registered");
  assert.match(code, /screen\.on\("display-metrics-changed"/, "display-metrics-changed listener must be registered");
});
