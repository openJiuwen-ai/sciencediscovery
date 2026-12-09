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

/**
 * The Xcode shim cache warning is removed where the bytes leave the Runner, on
 * every execution kind (#2058): `run_python` and `run_r`, each host shell exit,
 * and the managed exit that both the result and the streamed log behind
 * `execution_logs` pass through. `shell-diagnostics.test.ts` covers the two
 * filters on their own. These cases cover the exits that call them, so a path
 * that stops calling one fails here instead of in the warning the model reads.
 *
 * The warning is produced by the test rather than by a real shim: it only
 * appears where Command Line Tools is absent, which no CI host can promise.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { PermissionEpoch, ShellExecutionRequest, ShellExecutionResult } from "@sciencediscovery/schema";
import { ExecutionManager } from "./execution-manager.js";
import { EgressGatewayRegistry } from "./egress-gateway.js";
import { directExecutionCapability, executeDirectShell, executePython, executeShell, type ExecutorConfig } from "./executor.js";

const WARNING = "python3: error: couldn't create cache file '/var/folders/qk/x/T/xcrun_db-abc' (errno=Operation not permitted)\n";
const OWN_ERROR = "ValueError: boom\n";
/** A shell script whose command complains the way a shim does before failing. */
const WARNING_SHELL = ["cat >&2 <<'WARN'", WARNING.trimEnd(), OWN_ERROR.trimEnd(), "WARN", "exit 1"].join("\n");
const owner = { agentId: "main", sessionId: "session" };

function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(), environmentRevisionId: "shim-warning-test", id: "shim-warning-epoch",
    mounts: [{ mode: "read-write", source: "workspace" }], networkPolicy: "none", reason: "shim warning strip",
    secretRefs: [], sessionId: owner.sessionId,
  };
}

async function workspace(prefix: string) {
  const dataDir = await mkdtemp(resolve(tmpdir(), prefix));
  const created = resolve(dataDir, "projects", "workspace");
  await mkdir(created, { recursive: true });
  // The canonical form: macOS keeps its temp directory behind a symlink.
  const workspaceRoot = await realpath(created);
  return { dataDir, workspaceRoot, cleanup: () => rm(dataDir, { recursive: true, force: true }) };
}

const config = (dataDir: string): ExecutorConfig => ({
  bwrapPath: "bwrap", dataDir, execTimeoutMs: 10_000, maxOutputBytes: 100_000, maxWorkspaceBytes: 10_000_000,
});

/** Every launch routes egress through a Runner-owned gateway, even with the policy "none". */
async function withGateways<T>(dataDir: string, run: (gateways: EgressGatewayRegistry) => Promise<T>): Promise<T> {
  const gateways = new EgressGatewayRegistry(dataDir, undefined, async () => [{ address: "127.0.0.1", family: 4 }]);
  try {
    return await run(gateways);
  } finally {
    await gateways.close();
  }
}

test("the managed exit strips the warning from the result and from the streamed log", async () => {
  const f = await workspace("shim-warning-exit-");
  const manager = new ExecutionManager(f.dataDir);
  const executionId = "strip-at-exit";
  const result: ShellExecutionResult = {
    createdFiles: [], cgroupMode: "none", environmentRevisionId: "latest", environmentVariables: {},
    executionId, exitCode: 1, finishedAt: new Date().toISOString(), kernelId: `ephemeral:${executionId}`,
    kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
    sandbox: "bubblewrap", startedAt: new Date().toISOString(), stderr: WARNING + OWN_ERROR, stdout: "1\n",
    workingDirectory: "/workspace",
  };
  try {
    manager.start({ agentId: owner.agentId, executionId, code: "python3 -c 'print(1)'", workspaceRoot: f.workspaceRoot,
      permissionEpoch: epoch() }, async (_signal, log) => {
      // The warning straddles two chunks, the way a pipe delivers it.
      const bytes = Buffer.from(WARNING);
      log("stderr", bytes.subarray(0, 60));
      log("stderr", bytes.subarray(60));
      log("stderr", Buffer.from(OWN_ERROR));
      return result;
    });
    for (let waited = 0; manager.get(executionId, owner).state !== "completed"; waited += 5) {
      if (waited > 5_000) throw new Error("Execution did not reach completed");
      await new Promise((done) => setTimeout(done, 5));
    }
    const record = manager.get(executionId, owner);
    assert.equal(record.outcome, "command-failed");
    assert.equal(record.result?.stderr, OWN_ERROR, "the result keeps the program's own error and nothing else");
    assert.equal(manager.logs(executionId, owner).chunks.map((chunk) => chunk.text).join(""), OWN_ERROR,
      "execution_logs serves the filtered stream");
  } finally {
    await manager.close();
    await f.cleanup();
  }
});

test("run_python and run_r results leave without the warning", async () => {
  const f = await workspace("shim-warning-python-");
  // An interpreter that behaves like the Xcode shim: it complains about its
  // cache before the program's own output, so only the strip can remove it.
  const interpreter = resolve(f.dataDir, "python3");
  await writeFile(interpreter, [
    "#!/bin/sh",
    "cat >/dev/null",
    `printf "%s\\n" "${WARNING.trimEnd()}" "${OWN_ERROR.trimEnd()}" >&2`,
    'printf "1\\n"',
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
  try {
    const result = await withGateways(f.dataDir, (gateways) => executePython(
      { ...config(f.dataDir), pythonPath: interpreter, sandboxProvider: "none" }, {
        agentId: owner.agentId, code: "print(1)", executionId: "python-strip", workspaceRoot: f.workspaceRoot,
        permissionEpoch: epoch(),
      }, undefined, undefined, undefined, gateways));
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "1\n");
    assert.equal(result.stderr, OWN_ERROR);
  } finally {
    await f.cleanup();
  }
});

test("the host shell behind the sandbox-less provider leaves without the warning", async () => {
  const f = await workspace("shim-warning-shell-");
  try {
    const result = await withGateways(f.dataDir, (gateways) => executeShell({ ...config(f.dataDir), sandboxProvider: "none" }, {
      agentId: owner.agentId, code: WARNING_SHELL, executionId: "shell-strip", workspaceRoot: f.workspaceRoot,
      permissionEpoch: epoch(),
    }, new AbortController().signal, undefined, gateways));
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, OWN_ERROR);
  } finally {
    await f.cleanup();
  }
});

test("the explicitly authorized direct shell result leaves without the warning", async () => {
  const f = await workspace("shim-warning-direct-");
  const capability = await directExecutionCapability();
  const request: ShellExecutionRequest = {
    agentId: owner.agentId, executionId: "direct-strip", workspaceRoot: f.workspaceRoot, permissionEpoch: epoch(),
    code: WARNING_SHELL,
    directAuthorization: { authorizationId: "consent", runId: "run", agentId: owner.agentId, target: capability.target,
      account: capability.account, cwd: ".", workspaceRoot: f.workspaceRoot },
  };
  try {
    const result = await executeDirectShell(config(f.dataDir), request, new AbortController().signal);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, OWN_ERROR);
  } finally {
    await f.cleanup();
  }
});
