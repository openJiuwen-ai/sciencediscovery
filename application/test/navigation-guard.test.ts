import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  externalOpenHandler,
  externalUrlForOpen,
  installNavigationGuard,
  openExternalUrl,
  type NavigationGuardEvent,
  type NavigationGuardWebContents,
  type NavigationTarget,
} from "../src/navigation-guard.ts";

// Main-process wiring (#1827): the pure policy is covered by
// navigation-policy.test.ts; these cases pin that the guard actually calls the
// system-browser opener exactly once on the external branch, never on a denied
// one, and always denies the new-window request.

const UI = "http://127.0.0.1:4310";
const LOCAL_DIR = join("/opt", "sciencediscovery", "dist");

function fakeWebContents(): NavigationGuardWebContents & {
  openWindow(url: string | undefined): { action: "allow" | "deny" };
  navigate(url: string | undefined): { event: NavigationGuardEvent; prevented: boolean };
  /** Electron 37 shape: only event.url, no deprecated second argument. */
  navigateViaEvent(url: string): { event: NavigationGuardEvent; prevented: boolean };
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
      assert.ok(openHandler, "the guard installs a window-open handler");
      return openHandler!({ url });
    },
    navigate(url) {
      assert.ok(navigateHandler, "the guard installs a will-navigate handler");
      let prevented = false;
      const event: NavigationGuardEvent = { preventDefault: () => { prevented = true; }, url };
      navigateHandler!(event, url);
      return { event, prevented };
    },
    navigateViaEvent(url) {
      assert.ok(navigateHandler, "the guard installs a will-navigate handler");
      let prevented = false;
      const event: NavigationGuardEvent = { preventDefault: () => { prevented = true; }, url };
      navigateHandler!(event);
      return { event, prevented };
    },
  };
}

/** The guard's opener is fire-and-forget; let its microtasks settle. */
async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

function guard(options: { policy?: () => { appOrigins: string[]; localPages: string[] }; open?: (url: string) => void | Promise<void> } = {}) {
  const opened: string[] = [];
  const logs: string[] = [];
  const contents = fakeWebContents();
  installNavigationGuard(contents, {
    policy: options.policy ?? (() => ({
      appOrigins: [UI],
      localPages: [join(LOCAL_DIR, "loading.html"), join(LOCAL_DIR, "fallback.html"), join(LOCAL_DIR, "wizard.html")],
    })),
    openExternal: options.open ?? ((url) => { opened.push(url); }),
    log: (line) => logs.push(line),
  });
  return { contents, opened, logs };
}

test("a target=_blank https link opens once in the system browser and is denied", async () => {
  const { contents, opened } = guard();
  assert.deepEqual(contents.openWindow("https://github.com/openJiuwen-ai/sciencediscovery"), { action: "deny" });
  await settle();
  assert.deepEqual(opened, ["https://github.com/openJiuwen-ai/sciencediscovery"]);
});

test("a target=_blank http link opens once in the system browser and is denied", async () => {
  const { contents, opened } = guard();
  assert.deepEqual(contents.openWindow("http://example.com/report"), { action: "deny" });
  await settle();
  assert.deepEqual(opened, ["http://example.com/report"]);
});

test("the app's own origin from window.open is also denied and handed to the browser", async () => {
  // The shell is a single-window app: a same-origin window.open must not spawn
  // a second Electron window either.
  const { contents, opened } = guard();
  assert.deepEqual(contents.openWindow(`${UI}/#token=abc`), { action: "deny" });
  await settle();
  assert.deepEqual(opened, [`${UI}/#token=abc`]);
});

test("a denied scheme is never opened anywhere", async () => {
  const { contents, opened, logs } = guard();
  for (const url of [
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "ms-msdt:/id PCWDiagnostic",
    "smb://fileserver/share",
    pathToFileURL(join(LOCAL_DIR, "loading.html")).href,
    "not a url",
    "http://[::1",
  ]) {
    assert.deepEqual(contents.openWindow(url), { action: "deny" }, url);
  }
  await settle();
  assert.deepEqual(opened, [], "openExternal must not be called for a non-http(s) target");
  assert.deepEqual(logs, []);
});

test("a rejected or throwing opener is logged, not rethrown", async () => {
  const { contents, logs } = guard({
    open: (url) => {
      if (url.includes("reject")) return Promise.reject(new Error("no handler"));
      throw new Error("sync failure");
    },
  });
  assert.deepEqual(contents.openWindow("https://example.com/reject"), { action: "deny" });
  assert.deepEqual(contents.openWindow("https://example.com/throw"), { action: "deny" });
  await settle();
  // Fire-and-forget: completion order is not defined, both failures must be logged.
  assert.equal(logs.length, 2);
  assert.ok(logs.some((line) => /https:\/\/example\.com\/reject/.test(line)), logs.join("\n"));
  assert.ok(logs.some((line) => /https:\/\/example\.com\/throw/.test(line)), logs.join("\n"));
});

test("will-navigate: an external link is prevented and opened once", async () => {
  const { contents, opened } = guard();
  const { prevented } = contents.navigate("https://github.com/openJiuwen-ai/sciencediscovery/issues/1827");
  await settle();
  assert.equal(prevented, true);
  assert.deepEqual(opened, ["https://github.com/openJiuwen-ai/sciencediscovery/issues/1827"]);
});

test("will-navigate: the app origin (token fragment included) and local pages pass through", async () => {
  const { contents, opened } = guard();
  assert.equal(contents.navigate(`${UI}/#token=abc`).prevented, false);
  assert.equal(contents.navigate(`${UI}/settings`).prevented, false);
  assert.equal(contents.navigate(pathToFileURL(join(LOCAL_DIR, "loading.html")).href).prevented, false);
  assert.equal(contents.navigate(pathToFileURL(join(LOCAL_DIR, "wizard.html")).href).prevented, false);
  await settle();
  assert.deepEqual(opened, []);
});

test("will-navigate: a non-http(s) or malformed target is prevented and never opened", async () => {
  const { contents, opened } = guard();
  for (const url of ["javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "not a url", "about:blank"]) {
    assert.equal(contents.navigate(url).prevented, true, url);
  }
  await settle();
  assert.deepEqual(opened, []);
});

test("will-navigate reads the live policy instead of a snapshot", async () => {
  // currentEndpoints only exists after the stack is up; a guard built before
  // that must still allow the UI origin once the shell knows it.
  let endpoints: string[] = [];
  const { contents, opened } = guard({
    policy: () => ({ appOrigins: endpoints, localPages: [] }),
  });
  assert.equal(contents.navigate(`${UI}/#token=abc`).prevented, true, "unknown origin is external");
  await settle();
  assert.deepEqual(opened, [`${UI}/#token=abc`]);

  endpoints = [UI];
  opened.length = 0;
  assert.equal(contents.navigate(`${UI}/#token=abc`).prevented, false, "the known UI origin is allowed");
  await settle();
  assert.deepEqual(opened, []);
});

test("will-navigate reads the target from Electron 37's event.url when the deprecated argument is absent", async () => {
  const { contents, opened } = guard();
  assert.equal(contents.navigateViaEvent("https://github.com/x").prevented, true);
  assert.equal(contents.navigateViaEvent(`${UI}/#token=abc`).prevented, false);
  await settle();
  assert.deepEqual(opened, ["https://github.com/x"]);
});

test("openExternalUrl is the shared open path: http(s) only, canonical URL, no throw", async () => {
  const opened: string[] = [];
  const open = (url: string) => { opened.push(url); };

  assert.equal(await openExternalUrl(open, "https://github.com/x?b=2&a=1"), true);
  assert.equal(await openExternalUrl(open, "HTTP://example.com/a b"), true);
  assert.deepEqual(opened, ["https://github.com/x?b=2&a=1", "http://example.com/a%20b"]);

  for (const url of ["file:///C:/x", "javascript:alert(1)", "data:text/html,x", "smb://host/share", "not a url", null, 3]) {
    assert.equal(await openExternalUrl(open, url), false, String(url));
  }
  assert.deepEqual(opened, ["https://github.com/x?b=2&a=1", "http://example.com/a%20b"]);

  assert.equal(await openExternalUrl(() => { throw new Error("sync"); }, "https://example.com/"), false);
  assert.equal(await openExternalUrl(() => Promise.reject(new Error("async")), "https://example.com/"), false);
});

test("the renderer open-external handler opens http(s) once and refuses every other input", async () => {
  // The body of sd-shell:open-external (#1827). The desktop component tests stub
  // window.sdShell, so this is where the renderer channel's scheme guarantee is
  // pinned: only http(s) reaches the opener, and the answer is a Boolean.
  const opened: string[] = [];
  const handler = externalOpenHandler((url) => { opened.push(url); });

  assert.equal(await handler("https://github.com/openJiuwen-ai/sciencediscovery"), true);
  assert.equal(await handler("HTTP://example.com/a b"), true);
  assert.deepEqual(opened, ["https://github.com/openJiuwen-ai/sciencediscovery", "http://example.com/a%20b"]);

  for (const raw of [
    "file:///C:/Windows/System32/calc.exe",
    "javascript:alert(1)",
    "data:text/html,x",
    "ms-msdt:/id",
    "smb://host/share",
    "not a url",
    null,
    7,
  ]) {
    assert.equal(await handler(raw), false, String(raw));
  }
  assert.deepEqual(opened, ["https://github.com/openJiuwen-ai/sciencediscovery", "http://example.com/a%20b"]);

  assert.equal(await externalOpenHandler(() => Promise.reject(new Error("no handler")))("https://example.com/"), false);
});

test("externalUrlForOpen keeps account sign-in's throwing contract on the same gate", () => {
  assert.equal(externalUrlForOpen("https://github.com/x"), "https://github.com/x");
  assert.equal(externalUrlForOpen("HTTP://example.com/a b"), "http://example.com/a%20b");
  assert.throws(() => externalUrlForOpen("file:///C:/x"), /must be http or https/);
  assert.throws(() => externalUrlForOpen("javascript:alert(1)"), /must be http or https/);
  assert.throws(() => externalUrlForOpen("smb://host/share"), /must be http or https/);
  assert.throws(() => externalUrlForOpen("not a url"), /malformed/);
  assert.throws(() => externalUrlForOpen(null), /must be a string/);
});
