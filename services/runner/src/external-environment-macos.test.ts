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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:macos", "arch:amd64", "arch:arm64", "sandbox:seatbelt"],
});
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { probeExternalEnvironment, resolveExternalInterpreter } from "./external-environment.js";

test("a real macOS venv resolves and probes under the read-only Seatbelt profile", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "external-env-mac-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const prefix = resolve(root, "venv");
  const created = spawnSync("/usr/bin/python3", ["-m", "venv", prefix], { encoding: "utf8" });
  if (created.status !== 0) {
    context.skip(`python3 -m venv failed: ${created.stderr}`);
    return;
  }

  const fromRoot = await resolveExternalInterpreter(prefix, "darwin");
  assert.equal(fromRoot.platform, "macos");
  assert.equal(fromRoot.prefixPath, prefix);
  assert.match(fromRoot.interpreterPath, /\/bin\/python$/u);

  const result = await probeExternalEnvironment(prefix, {
    platform: "darwin",
    seatbeltPath: "/usr/bin/sandbox-exec",
  });
  assert.equal(result.status, "valid", result.error ?? "");
  assert.equal(result.platform, "macos");
  assert.equal(result.prefixPath, prefix);
  assert.match(result.pythonVersion ?? "", /^\d+\.\d+/u);
});
