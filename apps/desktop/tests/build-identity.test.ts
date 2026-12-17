// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import {
  buildVersionLabel,
  loadBuildIdentity,
  normalizeBuildIdentity,
  shortCommit,
  validCommit,
} from "../src/app/build-identity.js";
import { StubClient } from "./api-stub.js";

const SHA = "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9";
const FULL = { appVersion: "0.4.0", repoCommit: SHA, builtAt: "2026-11-30T18:26:01.000Z", platform: "win32" };

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

test("normalizeBuildIdentity trims real fields and refuses an empty answer", () => {
  assert.deepEqual(normalizeBuildIdentity({ ...FULL, appVersion: " 0.4.0 " }), FULL);
  assert.equal(normalizeBuildIdentity(null), null);
  assert.equal(normalizeBuildIdentity({}), null);
  assert.equal(normalizeBuildIdentity({ appVersion: "   ", repoCommit: 42 }), null);
  // Partial payloads are real: an old manifest has no appVersion.
  assert.deepEqual(normalizeBuildIdentity({ repoCommit: SHA }), { repoCommit: SHA });
});

test("only a real Git SHA becomes a short commit", () => {
  assert.equal(validCommit(SHA), SHA);
  assert.equal(shortCommit(SHA), "44d09cd6");
  // assemble-backend's no-git fallback must never be shown as a commit.
  assert.equal(validCommit("unknown"), null);
  assert.equal(shortCommit("unknown"), null);
  assert.equal(shortCommit("44d09c"), null, "six characters is not a git abbreviation");
  assert.equal(shortCommit("44D09CD6"), "44D09CD6", "hex case is preserved");
});

test("the diagnostics label carries the real values", () => {
  assert.equal(buildVersionLabel(FULL), "0.4.0 · commit 44d09cd6");
  assert.equal(buildVersionLabel({ repoCommit: "unknown" }), "unknown",
    "the feedback version must not print the desktop bundle's 0.0.0");
  assert.equal(buildVersionLabel(null), "unknown");
});

test("the shell's build wins over /health, and a shell without one falls through", async () => {
  const client = new StubClient().reply({ build: { ...FULL, appVersion: "0.4.0-health" } });
  const shell = { build: async () => ({ ...FULL, appVersion: "0.4.0-shell" }) };
  (globalThis as { window?: unknown }).window = { sdShell: shell };
  assert.deepEqual(await loadBuildIdentity(client.asClient()), {
    identity: { ...FULL, appVersion: "0.4.0-shell" },
    source: "shell",
  });
  assert.equal(client.calls.length, 0, "/health must not be asked when the shell answered");

  const second = new StubClient().reply({ build: { ...FULL, appVersion: "0.4.0-health" } });
  (globalThis as { window?: unknown }).window = { sdShell: { build: async () => null } };
  assert.deepEqual(await loadBuildIdentity(second.asClient()), {
    identity: { ...FULL, appVersion: "0.4.0-health" },
    source: "health",
  });
  assert.equal(second.calls[0]?.path, "/api/health");

  // A synchronous bridge value is accepted as well as the promise-returning
  // preload shape, so a harness does not have to imitate IPC.
  (globalThis as { window?: unknown }).window = { sdShell: { build: FULL } };
  assert.deepEqual(await loadBuildIdentity(), { identity: FULL, source: "shell" });

  // Neither source: the page must say "unknown", never 0.0.0.
  const third = new StubClient().reply({});
  (globalThis as { window?: unknown }).window = {};
  assert.deepEqual(await loadBuildIdentity(third.asClient()), { identity: null, source: "none" });

  // A throwing preload (an old bridge) is not fatal either.
  const fourth = new StubClient().reply({ build: FULL });
  (globalThis as { window?: unknown }).window = { sdShell: { build: async () => { throw new Error("no handler"); } } };
  assert.deepEqual(await loadBuildIdentity(fourth.asClient()), { identity: FULL, source: "health" });
});
