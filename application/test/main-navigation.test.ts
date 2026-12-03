import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installShellNavigation, LOCAL_SHELL_PAGES } from "../src/main-navigation.ts";
import type { NavigationGuardEvent, NavigationGuardWebContents, NavigationTarget } from "../src/navigation-guard.ts";

// #1827 review F3: the guard tests build their own fake webContents, so deleting
// the install call in main.ts (or replacing the live policy getter with a
// snapshot) used to leave the suite green. These cases pin the window wiring
// itself, plus one source assertion that createWindow still uses it.

const here = dirname(fileURLToPath(import.meta.url));
const UI = "http://127.0.0.1:4310";
const DIST = join(here, "..", "dist");

function fakeWebContents(): NavigationGuardWebContents & {
  openWindow(url: string): { action: "allow" | "deny" };
  navigate(url: string): boolean;
} {
  let openHandler: ((details: NavigationTarget) => { action: "allow" | "deny" }) | null = null;
  let navigateHandler: ((event: NavigationGuardEvent, url?: string) => void) | null = null;
  return {
    setWindowOpenHandler(handler) { openHandler = handler; },
    on(event, listener) {
      if (event === "will-navigate") navigateHandler = listener;
      return this;
    },
    openWindow(url) {
      assert.ok(openHandler, "the window must have a window-open handler");
      return openHandler!({ url });
    },
    navigate(url) {
      assert.ok(navigateHandler, "the window must have a will-navigate handler");
      let prevented = false;
      navigateHandler!({ preventDefault: () => { prevented = true; }, url }, url);
      return prevented;
    },
  };
}

function wire(options: { ui?: () => string | null; distDir?: string } = {}) {
  const contents = fakeWebContents();
  const opened: string[] = [];
  const logs: string[] = [];
  const contentsWithUi = contents;
  installShellNavigation(contentsWithUi, {
    distDir: options.distDir ?? DIST,
    currentUi: options.ui ?? (() => UI),
    openExternal: (url) => { opened.push(url); },
    log: (line) => { logs.push(line); },
  });
  return { contents, opened, logs };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

test("installs both handlers on the window and routes external targets to the opener", async () => {
  const { contents, opened } = wire();
  assert.deepEqual(contents.openWindow("https://github.com/openJiuwen-ai/sciencediscovery"), { action: "deny" });
  assert.equal(contents.navigate("https://example.com/paper"), true);
  await settle();
  assert.deepEqual(opened, ["https://github.com/openJiuwen-ai/sciencediscovery", "https://example.com/paper"]);
});

test("the allow list is read on every decision, not snapshotted at install", () => {
  // currentEndpoints is null until the stack is up; a snapshot would keep the
  // empty allow list forever and prevent the UI's own navigation.
  let ui: string | null = null;
  const { contents } = wire({ ui: () => ui });

  assert.equal(contents.navigate(`${UI}/#token=abc`), true, "unknown UI origin is external");
  ui = UI;
  assert.equal(contents.navigate(`${UI}/#token=abc`), false, "the live UI origin is allowed");
});

test("allows exactly the shell's local pages under the given dist directory", () => {
  const { contents } = wire();
  for (const page of LOCAL_SHELL_PAGES) {
    assert.equal(contents.navigate(pathToFileURL(join(DIST, page)).href), false, page);
  }
  assert.equal(contents.navigate(pathToFileURL(join(DIST, "other.html")).href), true);
  // A page with the same name outside distDir is not one of the shell's pages.
  assert.equal(contents.navigate(pathToFileURL(join(DIST, "..", "loading.html")).href), true);
  // A remote-host file URL with the same pathname is a UNC share, not a page.
  const hosted = new URL(pathToFileURL(join(DIST, "loading.html")).href);
  hosted.hostname = "attacker.example";
  assert.equal(contents.navigate(hosted.href), true);
});

test("createWindow installs the guard with the live currentEndpoints policy", () => {
  // Source-level pin (perf-budget.test.ts precedent): the wiring above is only
  // used if main.ts keeps calling it, with currentEndpoints read at decision
  // time. Removing the call or freezing the policy must turn this red.
  const source = readFileSync(join(here, "..", "src", "main.ts"), "utf8");
  assert.match(source, /installShellNavigation\(mainWindow\.webContents,\s*\{/);
  assert.match(source, /currentUi: \(\) => \(currentEndpoints \? currentEndpoints\.ui : null\)/);
  assert.ok(!/installNavigationGuard\(/.test(source), "main.ts must use the tested window wiring");
});
