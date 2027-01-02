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
  tags: ["category:ut", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { probeExternalEnvironment, resolveExternalInterpreter } from "./external-environment.js";

/** The host interpreter used to build a real venv; skipped when none exists. */
function hostPython(): string | undefined {
  const result = spawnSync("where", ["python"], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  return process.env.SCIENCE_AGENT_PYTHON_PATH?.trim()
    || result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
}

test("a real Windows venv resolves, probes and reports its inventory", async (context) => {
  const host = hostPython();
  if (!host) {
    context.skip("no host Python for a venv fixture");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "external-env-win-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const prefix = resolve(root, "venv");
  const created = spawnSync(host, ["-m", "venv", prefix], { encoding: "utf8" });
  if (created.status !== 0) {
    context.skip(`python -m venv failed: ${created.stderr}`);
    return;
  }

  const fromRoot = await resolveExternalInterpreter(prefix, "win32");
  assert.equal(fromRoot.platform, "windows");
  assert.equal(fromRoot.prefixPath, prefix);
  assert.match(fromRoot.interpreterPath, /python\.exe$/iu);

  const fromInterpreter = await resolveExternalInterpreter(fromRoot.interpreterPath, "win32");
  assert.equal(fromInterpreter.prefixPath, prefix);

  const result = await probeExternalEnvironment(prefix, { platform: "win32" });
  assert.equal(result.status, "valid", result.error ?? "");
  assert.equal(result.platform, "windows");
  assert.equal(result.prefixPath, prefix);
  assert.match(result.pythonVersion ?? "", /^\d+\.\d+/u);
});

test("a self-contained Windows Python installation resolves with the standalone flavor", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "external-env-win-standalone-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const prefix = join(root, "赵宇", "python-sdk", "python3.11.11");
  await mkdir(join(prefix, "Lib"), { recursive: true });
  await writeFile(join(prefix, "Lib", "os.py"), "");
  const interpreter = join(prefix, "python.exe");
  await writeFile(interpreter, "MZ");
  const location = await resolveExternalInterpreter(interpreter, "win32");
  assert.equal(location.flavor, "standalone");
  assert.equal(location.prefixPath, prefix);
  assert.equal(location.interpreterPath, interpreter);
});

test("resolveExternalInterpreter rejects Windows paths the product cannot use", async () => {
  await assert.rejects(
    () => resolveExternalInterpreter("relative\\python.exe", "win32"),
    /must be absolute/,
  );
  await assert.rejects(
    () => resolveExternalInterpreter("\\\\server\\share\\venv\\python.exe", "win32"),
    /UNC/,
  );
});
