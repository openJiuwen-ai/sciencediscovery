// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { access, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createTest } from "../support/tagged/compat.mjs";
import { cleanupRunnerRoot, registerRunnerRootCleanup, registerSharedRunnerCleanup } from "./runner-process.ts";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const pathPattern = (path: string) => new RegExp(path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u");

function skipQuoted(source: string, index: number, quote: string): number {
  for (let cursor = index + 1; cursor < source.length; cursor++) {
    if (source[cursor] === "\\") { cursor++; continue; }
    if (source[cursor] === quote) return cursor + 1;
  }
  return source.length;
}

/** Return the top-level argument texts of every call to `callee`, ignoring comments and strings. */
function callArguments(source: string, callee: string): string[][] {
  const isIdentifier = (character: string | undefined) => character !== undefined && /[\w$]/u.test(character);
  const calls: string[][] = [];
  for (let index = 0; index < source.length;) {
    const character = source[index]!;
    if (character === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index + 2);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") {
      index = skipQuoted(source, index, character);
      continue;
    }
    if (isIdentifier(character) && !isIdentifier(source[index - 1])) {
      let end = index + 1;
      while (end < source.length && isIdentifier(source[end])) end++;
      if (source.slice(index, end) === callee) {
        let open = end;
        while (/\s/u.test(source[open] ?? "")) open++;
        if (source[open] === "(") {
          const args: string[] = [];
          let depth = 0;
          let start = open + 1;
          let cursor = open + 1;
          for (; cursor < source.length; cursor++) {
            const current = source[cursor]!;
            if (current === "/" && source[cursor + 1] === "/") {
              const commentEnd = source.indexOf("\n", cursor + 2);
              cursor = commentEnd === -1 ? source.length : commentEnd;
              continue;
            }
            if (current === "/" && source[cursor + 1] === "*") {
              const commentEnd = source.indexOf("*/", cursor + 2);
              cursor = commentEnd === -1 ? source.length : commentEnd + 1;
              continue;
            }
            if (current === "\"" || current === "'" || current === "`") {
              cursor = skipQuoted(source, cursor, current) - 1;
              continue;
            }
            if ("([{".includes(current)) depth++;
            else if (")]}".includes(current)) {
              if (depth === 0 && current === ")") {
                args.push(source.slice(start, cursor).trim());
                calls.push(args);
                break;
              }
              depth--;
            } else if (current === "," && depth === 0) {
              args.push(source.slice(start, cursor).trim());
              start = cursor + 1;
            }
          }
          if (cursor >= source.length) throw new Error(`Unclosed call to ${callee}`);
          index = cursor + 1;
          continue;
        }
      }
      index = end;
      continue;
    }
    index++;
  }
  return calls;
}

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

test("the notifications ST setup keeps one shared cleanup owner on its concrete runner and API fixtures", async () => {
  const source = await readFile(new URL("../api/swarm-runner-notifications-wire.st.test.ts", import.meta.url), "utf8");
  const registerCalls = callArguments(source, "registerSharedRunnerCleanup");
  assert.equal(registerCalls.length, 1, "setup registers exactly one shared cleanup owner");
  const [ownerContext, ownerOptions] = registerCalls[0]!;
  assert.equal(ownerContext?.trim(), "t");
  assert.ok(ownerOptions, "the shared owner needs its root and collecting cleanup arrays");
  assert.match(ownerOptions, /\broot\s*:\s*sharedRoot\b/u);
  assert.match(ownerOptions, /\bapiCleanup\b/u);
  assert.match(ownerOptions, /\brunnerCleanup\b/u);

  const runnerCalls = callArguments(source, "runnerProcess");
  assert.equal(runnerCalls.length, 1);
  const [runnerContext, , runnerRoot] = runnerCalls[0]!;
  assert.ok(runnerContext && runnerRoot);
  assert.match(runnerContext, /\bafter\s*:/u, "runnerProcess must receive a collecting context");
  assert.match(runnerContext, /\brunnerCleanup\.push\s*\(\s*cleanup\s*\)/u);
  assert.notEqual(runnerContext.trim(), "t", "runnerProcess must not own the shared root through the test context");
  assert.equal(runnerRoot.trim(), "sharedRoot", "runnerProcess must use the shared root instead of creating its own");

  const fixtureCalls = callArguments(source, "swarmArtifactFixture");
  assert.equal(fixtureCalls.length, 1);
  const [fixtureContext, fixtureOptions] = fixtureCalls[0]!;
  assert.ok(fixtureContext && fixtureOptions);
  assert.match(fixtureContext, /\bafter\s*:/u, "swarmArtifactFixture must receive a collecting context");
  assert.match(fixtureContext, /\bapiCleanup\.push\s*\(\s*cleanup\s*\)/u);
  assert.notEqual(fixtureContext.trim(), "t", "swarmArtifactFixture must not own the shared root through the test context");
  assert.match(fixtureOptions, /\bdataDir\s*:\s*sharedRoot\b/u);
});
