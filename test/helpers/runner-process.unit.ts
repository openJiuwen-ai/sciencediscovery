// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createTest } from "../support/tagged/compat.mjs";
import { cleanupRunnerRoot, registerRunnerRootCleanup, registerSharedRunnerCleanup } from "./runner-process.ts";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const pathPattern = (path: string) => new RegExp(path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u");

test("an injected ENOTEMPTY during Runner root removal warns and lets a following after hook run", async () => {
  const root = resolve(tmpdir(), "sd-runner-system-enotempty");
  const warnings: string[] = [];
  const hooks: Array<() => Promise<unknown>> = [];
  let stopped = false;
  let followingHookRan = false;
  registerRunnerRootCleanup({ after: hook => { hooks.push(hook); } }, {
    root,
    ownsRoot: true,
    stop: async () => { stopped = true; },
    cleanupRoot: async directory => await cleanupRunnerRoot(directory, {
      warn: message => { warnings.push(message); },
      remove: async () => {
        throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${directory}'`), { code: "ENOTEMPTY" });
      },
    }),
  });
  hooks.push(async () => { followingHookRan = true; });

  for (const hook of hooks) await hook();

  assert.equal(stopped, true);
  assert.equal(followingHookRan, true, "the non-fatal cleanup must not reject and skip later hooks");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /ENOTEMPTY/u);
  assert.match(warnings[0]!, pathPattern(root), "the warning names the leftover root");
});

test("Runner root cleanup never removes an existing root supplied by the caller", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-runner-existing-"));
  const hooks: Array<() => Promise<unknown>> = [];
  let stopped = false;
  let cleanupCalled = false;
  try {
    registerRunnerRootCleanup({ after: hook => { hooks.push(hook); } }, {
      root,
      ownsRoot: false,
      stop: async () => { stopped = true; },
      cleanupRoot: async () => { cleanupCalled = true; },
    });
    for (const hook of hooks) await hook();
    assert.equal(stopped, true);
    assert.equal(cleanupCalled, false);
    await access(root);
  } finally {
    await cleanupRunnerRoot(root, { warn: () => {} });
  }
});

test("Runner root removal still runs in finally without hiding a stop error", async () => {
  const root = resolve(tmpdir(), "sd-runner-system-stop-failure");
  const stopFailure = new Error("Runner stop failed");
  const hooks: Array<() => Promise<unknown>> = [];
  let cleanupRoot = "";
  registerRunnerRootCleanup({ after: hook => { hooks.push(hook); } }, {
    root,
    ownsRoot: true,
    stop: async () => { throw stopFailure; },
    cleanupRoot: async directory => { cleanupRoot = directory; },
  });

  await assert.rejects(hooks[0]!(), error => error === stopFailure);
  assert.equal(cleanupRoot, root);
});

test("shared cleanup closes API in reverse registration order before stopping the Runner and removing the root", async () => {
  const root = resolve(tmpdir(), "sd-runner-shared-");
  const calls: string[] = [];
  const hooks: Array<() => Promise<unknown>> = [];
  registerSharedRunnerCleanup({ after: hook => { hooks.push(hook); } }, {
    root,
    apiCleanup: [
      async () => { calls.push("model-close"); },
      async () => { calls.push("api-close"); },
    ],
    runnerCleanup: [
      async () => { calls.push("runner-stop"); },
    ],
    cleanupRoot: async directory => { calls.push(`remove:${directory}`); },
  });

  for (const hook of hooks) await hook();

  assert.deepEqual(calls, ["api-close", "model-close", "runner-stop", `remove:${root}`]);
});

test("a failed shared close runs remaining cleanups, preserves the root and aggregates every error", async () => {
  const root = resolve(tmpdir(), "sd-runner-shared-failure-");
  const calls: string[] = [];
  const apiFailure = new Error("API close failed");
  const runnerFailure = new Error("Runner stop failed");
  const hooks: Array<() => Promise<unknown>> = [];
  registerSharedRunnerCleanup({ after: hook => { hooks.push(hook); } }, {
    root,
    apiCleanup: [
      async () => { calls.push("model-close"); },
      async () => { calls.push("api-close"); throw apiFailure; },
    ],
    runnerCleanup: [
      async () => { calls.push("runner-stop-1"); throw runnerFailure; },
      async () => { calls.push("runner-stop-2"); },
    ],
    cleanupRoot: async () => { calls.push("remove-root"); },
  });

  await assert.rejects(hooks[0]!(), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [apiFailure, runnerFailure]);
    assert.match(error.message, pathPattern(root), "the error names the preserved root");
    return true;
  });
  assert.deepEqual(calls, ["api-close", "model-close", "runner-stop-1", "runner-stop-2"]);
});
