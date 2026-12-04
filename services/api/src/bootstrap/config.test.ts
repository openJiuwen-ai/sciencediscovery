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

test("the API serves the desktop front end unless SCIENCE_AGENT_WEB_DIR says otherwise", async context => {
  const dataDir = await mkdtemp(resolve(tmpdir(), "api-static-dir-"));
  context.after(() => rm(dataDir, { recursive: true, force: true }));

  // The desktop workbench is the default; the older browser UI is one
  // environment variable away, and an explicit value must still win.
  assert.equal(
    loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir }).staticDir,
    resolve(repositoryRoot, "apps/desktop/dist"),
  );
  assert.equal(
    loadServerConfig({ SCIENCE_AGENT_DATA_DIR: dataDir, SCIENCE_AGENT_WEB_DIR: "apps/web/dist" }).staticDir,
    resolve(repositoryRoot, "apps/web/dist"),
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
