// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

// The UI-PAINTED bridge is a perf notice: it must never be able to take the
// app down. That promise has three separate failure routes — no bridge at all
// (a plain browser, or a shell whose preload predates the field), a
// SYNCHRONOUS throw from invoke, and an ASYNCHRONOUS rejection (the shell
// tearing the window down mid-launch, a channel that no longer exists).
//
// The third is the one a bare `try { void invoke(...) } catch {}` misses:
// `invoke` returns a promise, so the rejection arrives after the try block has
// already exited and becomes an unhandled rejection. This file loads the REAL
// built preload.cjs behind a fake electron so the assertions are about the
// shipped bytes, not about a re-implementation of them.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Module from "node:module";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});
const tracked = fileURLToPath(new URL("../..", import.meta.url));
const preloadSource = join(tracked, "application", "src", "preload.ts");

/** Build the shell into a temp dir and hand back the preload bundle path. */
async function buildPreload(t) {
  const root = await mkdtemp(join(tmpdir(), "sd ui-painted bridge "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const result = spawnSync(process.execPath, [join(tracked, "application", "scripts", "build.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, PWD: root },
  });
  assert.ifError(result.error);
  // The build script resolves its own inputs from its own location, so it
  // writes into the tracked dist. Read that, then restore nothing: the build
  // is deterministic and the file is git-ignored build output.
  const bundle = join(tracked, "application", "dist", "preload.cjs");
  await readFile(bundle, "utf8");
  return bundle;
}

/**
 * Load the real bundle with `electron` replaced.
 * `invoke` records its channel; `mode` decides how it fails.
 */
function loadBridge(bundle, mode) {
  const calls = [];
  const exposed = {};
  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld: (name, api) => { exposed[name] = api; },
    },
    ipcRenderer: {
      invoke: (channel, ...args) => {
        calls.push({ channel, args });
        if (mode === "reject") return Promise.reject(new Error("simulated async IPC failure"));
        if (mode === "throw") throw new Error("simulated sync IPC failure");
        return Promise.resolve(true);
      },
      on: () => {},
      send: () => {},
      removeAllListeners: () => {},
    },
  };
  // preload reads window at module scope (the #token= fragment).
  const savedWindow = globalThis.window;
  globalThis.window = {
    location: { href: "http://127.0.0.1:4310/", hash: "" },
    localStorage: { getItem: () => null, setItem: () => {} },
    history: { state: null, replaceState: () => {} },
  };
  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    // A fresh module registry per load: the bundle must not be cached between
    // the three failure modes.
    const require = createRequire(join(tracked, "application", "package.json"));
    delete require.cache[require.resolve(bundle)];
    require(bundle);
  } finally {
    Module._load = originalLoad;
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }
  return { calls, sdShell: exposed.sdShell };
}

/** A rejection nobody handled would crash the process; capture them instead. */
function trackUnhandled(t) {
  const seen = [];
  const onUnhandled = (reason) => { seen.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  return seen;
}

test("the built preload exposes reportUiPainted on the sdShell bridge", async t => {
  const bundle = await buildPreload(t);
  const { sdShell } = loadBridge(bundle, "ok");
  assert.equal(typeof sdShell?.reportUiPainted, "function",
    "the bridge must carry reportUiPainted — the SPA has no other way to reach the shell's clock");
});

test("reportUiPainted reaches the shell over the sd-shell:ui-painted channel", async t => {
  const bundle = await buildPreload(t);
  const { calls, sdShell } = loadBridge(bundle, "ok");
  sdShell.reportUiPainted();
  assert.deepEqual(calls.map((c) => c.channel), ["sd-shell:ui-painted"],
    "the channel name is the contract with main.ts's handler; a typo here means the metric silently never fires");
});

test("a synchronous invoke failure does not escape the bridge", async t => {
  const bundle = await buildPreload(t);
  const { sdShell } = loadBridge(bundle, "throw");
  assert.doesNotThrow(() => sdShell.reportUiPainted(),
    "a perf notice must not be able to take the app down");
});

test("an asynchronous invoke rejection does not become an unhandled rejection", async t => {
  const unhandled = trackUnhandled(t);
  const bundle = await buildPreload(t);
  const { sdShell } = loadBridge(bundle, "reject");
  assert.doesNotThrow(() => sdShell.reportUiPainted());
  // Give the microtask queue a turn so the rejection would land if uncaught.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, [],
    "invoke returns a promise, so a failing handler rejects AFTER the try block exits — "
    + "a bare try/catch around `void invoke(...)` lets that become an unhandled rejection");
});

test("the bridge source catches the rejection, not only the throw", async t => {
  // The behavioural test above proves the built bytes; this one fails at the
  // SOURCE if someone later rewrites it into the `void invoke(...)` shape that
  // passes the throw case and breaks the rejection case.
  //
  // The parameter list is matched loosely on purpose. It is `(screen?: "setup"
  // | "ready")` since SD-PERF-③ (the label that tells the two cold starts apart)
  // and was `()` before it; pinning the old spelling here would have turned a
  // deliberate signature change into a false failure and invited someone to
  // "fix" the test by deleting the .catch it exists to protect. What must
  // survive any signature is the .catch.
  const source = await readFile(preloadSource, "utf8");
  const body = /reportUiPainted:\s*\(([^)]*)\)\s*:\s*void\s*=>\s*\{([\s\S]*?)\n\s{2}\},/.exec(source)?.[2] ?? "";
  assert.match(body, /\.catch\(/,
    "the invoke's promise must carry a .catch — a try/catch alone cannot see an async rejection");
  // and the argument is forwarded, not dropped: a bridge that swallowed the
  // screen would leave the shell writing `screen=unknown` on every launch and
  // ③ would silently go back to one row for both cold starts.
  assert.match(body, /invoke\("sd-shell:ui-painted",\s*screen\)/,
    "the screen label must reach the channel — it is the only thing telling the two cold starts apart");
});
