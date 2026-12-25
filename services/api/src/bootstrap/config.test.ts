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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { loadServerConfig, repositoryRoot } from "./config.js";

test("the API serves the desktop front end by default and accepts an explicit static directory", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "api-static-dir-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));

  // The desktop workbench is the default, and an explicit value must still win.
  assert.equal(
    loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir }).staticDir,
    resolve(repositoryRoot, "apps/desktop/dist"),
  );
  assert.equal(
    loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir, SCIENCE_AGENT_WEB_DIR: "apps/desktop/dist" }).staticDir,
    resolve(repositoryRoot, "apps/desktop/dist"),
  );
});

test("the packaged build identity is read from SD_BUILD_* and omitted when empty", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "api-build-identity-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));

  // Nothing injected: a server/browser-only dev stack has no payload identity,
  // and an empty variable is the same as an absent one (never an empty row).
  assert.equal(
    loadServerConfig({
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SD_BUILD_APP_VERSION: "",
      SD_BUILD_COMMIT: "   ",
      SD_BUILD_AT: "",
    }).build,
    undefined,
  );

  // The shell's packagedEnv() forwards all three; the API adds its own
  // platform so `/health` can answer the full About row set.
  assert.deepEqual(
    loadServerConfig({
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SD_BUILD_APP_VERSION: "0.4.0",
      SD_BUILD_COMMIT: "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9",
      SD_BUILD_AT: "2026-11-30T18:26:01.000Z",
    }).build,
    {
      appVersion: "0.4.0",
      repoCommit: "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9",
      builtAt: "2026-11-30T18:26:01.000Z",
      platform: process.platform,
    },
  );

  // A field the payload did not record is absent, not blank.
  assert.deepEqual(
    loadServerConfig({
      SCIENCE_AGENT_DATA_DIR: dataDir,
      SD_BUILD_COMMIT: "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9",
    }).build,
    { repoCommit: "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9", platform: process.platform },
  );
});

test("the runner URL follows SCIENCE_AGENT_RUNNER_URL, tolerates trailing slashes and falls back to the default", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "api-runner-url-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const base = { SCIENCE_AGENT_DATA_DIR: dataDir };

  // PR #1816's consumer half: the shell passes the epoch-shifted runner URL
  // through this env var. Without the trim + fallback contract the API keeps
  // pointing at the epoch-0 default (:4311) after a port shift and every
  // runner call reports RUNNER_UNAVAILABLE while the runner is healthy.
  assert.equal(
    loadServerConfig({ ...base, SCIENCE_AGENT_RUNNER_URL: "http://127.0.0.1:4312" }).runnerUrl,
    "http://127.0.0.1:4312",
  );
  assert.equal(
    loadServerConfig({ ...base, SCIENCE_AGENT_RUNNER_URL: "http://192.168.1.10:4321/" }).runnerUrl,
    "http://192.168.1.10:4321",
  );
  assert.equal(
    loadServerConfig({ ...base, SCIENCE_AGENT_RUNNER_URL: "  http://0.0.0.0:4315  " }).runnerUrl,
    "http://0.0.0.0:4315",
  );
  assert.equal(
    loadServerConfig({ ...base, SCIENCE_AGENT_RUNNER_URL: "" }).runnerUrl,
    "http://127.0.0.1:4311",
  );
  assert.equal(
    loadServerConfig(base).runnerUrl,
    "http://127.0.0.1:4311",
  );
});

test("Runner CPU affinity environment seeds system quota settings and validates syntax", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "api-cpu-quota-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));
  const base = { SCIENCE_AGENT_DATA_DIR: dataDir };
  const defaults = loadServerConfig(base);
  assert.equal(defaults.runnerMaxCpuCores, 0);
  assert.deepEqual(defaults.runnerCpuCoreIds, []);
  const count = loadServerConfig({ ...base, SCIENCE_AGENT_MAX_CPU_CORES: "2" });
  assert.equal(count.runnerMaxCpuCores, 2);
  assert.deepEqual(count.runnerCpuCoreIds, []);
  const list = loadServerConfig({ ...base, SCIENCE_AGENT_CPU_CORE_IDS: "0-1,4" });
  assert.equal(list.runnerMaxCpuCores, 0);
  assert.deepEqual(list.runnerCpuCoreIds, [0, 1, 4]);
  assert.throws(() => loadServerConfig({ ...base, SCIENCE_AGENT_MAX_CPU_CORES: "-1" }), /non-negative integer/);
  assert.throws(() => loadServerConfig({ ...base, SCIENCE_AGENT_CPU_CORE_IDS: "3-1" }), /invalid range/);
  assert.throws(() => loadServerConfig({ ...base, SCIENCE_AGENT_MAX_CPU_CORES: "1", SCIENCE_AGENT_CPU_CORE_IDS: "0" }), /cannot both be set/);
});
