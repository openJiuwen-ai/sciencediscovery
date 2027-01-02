import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { WebContents } from "electron";

import { installNavigationGuard, installShellNavigation, openExternalUrl } from "../src/navigation-guard.ts";

const UI = "http://127.0.0.1:4310";
const DIST = resolve("dist");

type OpenHandler = (details: { url: string }) => { action: "deny" };
type EventListener = (details: Record<string, unknown>, url: string) => void;

class FakeContents {
  openHandler: OpenHandler | undefined;
  navigate: EventListener | undefined;
  redirect: EventListener | undefined;
  loads: string[] = [];

  setWindowOpenHandler(handler: OpenHandler): void {
    assert.equal(this.openHandler, undefined, "the open handler is installed once");
    this.openHandler = handler;
  }

  on(event: string, listener: EventListener): void {
    if (event === "will-navigate") this.navigate = listener;
    else if (event === "will-redirect") this.redirect = listener;
  }

  loadURL(url: string): Promise<void> {
    this.loads.push(url);
    return Promise.resolve();
  }
}

interface Event {
  url: string;
  isMainFrame: boolean;
  prevented: number;
  preventDefault(): void;
}

function event(url: string, isMainFrame = true): Event {
  return {
    url,
    isMainFrame,
    prevented: 0,
    preventDefault() { this.prevented += 1; },
  };
}

function setup(options: { uiUrl?: () => string | null; openExternal?: (url: string) => Promise<unknown> | void } = {}) {
  const contents = new FakeContents();
  const opened: string[] = [];
  const logs: string[] = [];
  installNavigationGuard(contents as unknown as WebContents, {
    uiUrl: options.uiUrl ?? (() => UI),
    shellPages: () => ["loading.html", "fallback.html", "wizard.html"].map((name) => join(DIST, name)),
    openExternal: options.openExternal ?? ((url) => { opened.push(url); }),
    log: (line) => { logs.push(line); },
  });
  assert.ok(contents.openHandler);
  assert.ok(contents.navigate);
  assert.ok(contents.redirect);
  return { contents, opened, logs, openHandler: contents.openHandler!, navigate: contents.navigate!, redirect: contents.redirect! };
}

test("external new-window requests go to the system browser once and are denied", () => {
  const { openHandler, opened } = setup();
  const answer = openHandler({ url: "https://github.com/openJiuwen-ai/sciencediscovery?tab=readme" });
  assert.deepEqual(answer, { action: "deny" });
  assert.deepEqual(opened, ["https://github.com/openJiuwen-ai/sciencediscovery?tab=readme"]);
});

test("app-origin new-window requests load in the existing window", () => {
  const { contents, openHandler, opened } = setup();
  const answer = openHandler({ url: `${UI}/#token=abc` });
  assert.deepEqual(answer, { action: "deny" });
  assert.deepEqual(opened, []);
  assert.deepEqual(contents.loads, [`${UI}/#token=abc`]);
});

test("denied schemes never reach the opener or loadURL", () => {
  const { contents, openHandler, opened } = setup();
  for (const url of ["about:blank", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "not a url"]) {
    assert.deepEqual(openHandler({ url }), { action: "deny" }, url);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(contents.loads, []);
});

test("will-navigate allows the app origin and shell pages, routes external, drops the rest", () => {
  const { opened, navigate } = setup();
  const app = event(`${UI}/#token=abc`);
  navigate(app, app.url);
  assert.equal(app.prevented, 0);

  const local = event(pathToFileURL(join(DIST, "loading.html")).href);
  navigate(local, local.url);
  assert.equal(local.prevented, 0);

  const external = event("https://example.com/paper");
  navigate(external, external.url);
  assert.equal(external.prevented, 1);
  assert.deepEqual(opened, ["https://example.com/paper"]);

  const denied = event("javascript:alert(1)");
  navigate(denied, denied.url);
  assert.equal(denied.prevented, 1);
  assert.deepEqual(opened, ["https://example.com/paper"]);
});

test("will-redirect applies the same verdict to the main frame only", () => {
  const { opened, redirect } = setup();
  const main = event("https://example.com/after-302", true);
  redirect(main, main.url);
  assert.equal(main.prevented, 1);
  assert.deepEqual(opened, ["https://example.com/after-302"]);

  const child = event("https://example.com/frame", false);
  redirect(child, child.url);
  assert.equal(child.prevented, 0);
  assert.deepEqual(opened, ["https://example.com/after-302"]);
});

test("the allow list is read live on every event", () => {
  let ui: string | null = null;
  const { navigate } = setup({ uiUrl: () => ui });
  const before = event(`${UI}/`);
  navigate(before, before.url);
  assert.equal(before.prevented, 1, "no endpoint yet: the UI origin is not known, so it is external");

  ui = UI;
  const after = event(`${UI}/`);
  navigate(after, after.url);
  assert.equal(after.prevented, 0);
});

test("a rejecting opener is swallowed and does not skip preventDefault", async () => {
  const { navigate } = setup({ openExternal: () => Promise.reject(new Error("no handler")) });
  const external = event("https://example.com/x");
  navigate(external, external.url);
  await new Promise((done) => setTimeout(done, 0));
  assert.equal(external.prevented, 1);
});

test("the log line names the host but never the token or query", () => {
  const { openHandler, logs } = setup();
  openHandler({ url: `${UI}/?q=secret#token=verysecret` });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^\[navigation\] window-open allow http:\/\/127\.0\.0\.1:4310$/);
  assert.doesNotMatch(logs[0]!, /secret|token|\?/);
});

test("openExternalUrl re-stringifies the URL and only allows http(s)", async () => {
  const opened: string[] = [];
  const open = async (url: string) => { opened.push(url); };
  assert.equal(await openExternalUrl(" https://Example.COM/a?b=1 ", open), true);
  assert.deepEqual(opened, ["https://example.com/a?b=1"]);
  for (const value of ["javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "data:text/html,x", "not a url", "", null, 7]) {
    assert.equal(await openExternalUrl(value, open), false, String(value));
  }
  assert.equal(opened.length, 1);
});

test("openExternalUrl reports an OS refusal instead of throwing, with the URL redacted", async () => {
  const logs: string[] = [];
  assert.equal(await openExternalUrl(
    "https://example.com/",
    () => { throw new Error("no handler for https://example.com/path?token=secret"); },
    (line) => { logs.push(line); },
  ), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /<url>/);
  assert.doesNotMatch(logs[0]!, /example\.com|secret/, "a failing URL is not echoed in full");
});

test("createWindow installs the guard", () => {
  const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(source, /installShellNavigation\(mainWindow\.webContents/);
});

test("installShellNavigation derives the three dist pages", () => {
  const contents = new FakeContents();
  installShellNavigation(contents as unknown as WebContents, {
    distDir: DIST,
    uiUrl: () => UI,
    openExternal: () => undefined,
  });
  assert.ok(contents.openHandler);
  assert.ok(contents.navigate);
  assert.ok(contents.redirect);
});
