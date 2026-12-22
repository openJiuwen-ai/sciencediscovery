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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import type { TestContext } from "node:test";

import type { PermissionEpoch } from "@sciencediscovery/schema";

import { EgressGatewayRegistry } from "./egress-gateway.js";
import type { EnvironmentStore } from "./environment-store.js";
import { executeShell } from "./executor.js";
import { redactShellEvaluation } from "./shell-session-manager.js";

const TOKEN = "github_pat_11AAAAAA0exampleReadOnlyToken0123456789";

function epoch(id = "epoch-test"): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-python",
    id,
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-test",
  };
}

/** A real bash.exe for the direct-shell run; the test skips without one. */
function hostBash(): string | undefined {
  const result = spawnSync("where", ["bash"], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  for (const candidate of result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
    const lower = candidate.toLowerCase();
    if (lower.includes(`${sep}microsoft${sep}windowsapps${sep}`)) continue;
    if (lower.endsWith(`${sep}system32${sep}bash.exe`)) continue;
    try { if (statSync(candidate).size === 0) continue; } catch { continue; }
    return candidate;
  }
  return undefined;
}

async function installManagedBash(bash: string, prefix: string): Promise<void> {
  const shellDir = resolve(prefix, "Library", "usr", "bin");
  await mkdir(shellDir, { recursive: true });
  await copyFile(bash, resolve(shellDir, "bash.exe"));
  const msysLibs = spawnSync("cmd", ["/c", "dir", "/b", resolve(dirname(bash), "msys-*.dll")], { encoding: "utf8" });
  if (msysLibs.status === 0) {
    for (const name of msysLibs.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      await copyFile(resolve(dirname(bash), name), resolve(shellDir, name));
    }
  }
}

async function fixture(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string; store?: EnvironmentStore } | undefined> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-gh-redaction-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  if (process.platform !== "win32") return { dataDir, workspaceRoot };
  const bash = hostBash();
  if (!bash) return undefined;
  const prefix = resolve(dataDir, "managed-env");
  await installManagedBash(bash, prefix);
  // The copied bash treats <prefix>\Library as the MSYS root; without its tmp
  // directory it writes a startup warning to stderr.
  await mkdir(resolve(prefix, "Library", "tmp"), { recursive: true });
  const store = {
    capability: { available: true },
    resolveRuntime: () => ({
      interpreterPath: resolve(prefix, "python.exe"),
      prefixPath: prefix,
      revision: { id: "rev-python" },
    }),
  } as unknown as EnvironmentStore;
  return { dataDir, workspaceRoot, store };
}

test("ephemeral shell output streams, results and environment redact the GitHub read token", async (context) => {
  const setup = await fixture(context);
  if (!setup) {
    context.skip("no bash.exe on PATH");
    return;
  }
  const { dataDir, workspaceRoot, store } = setup;
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  const chunks: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
  const onOutput = (stream: "stdout" | "stderr", chunk: Buffer) => chunks[stream].push(Buffer.from(chunk));
  const result = await executeShell(
    { bwrapPath: "unused", dataDir, sandboxProvider: "none", execTimeoutMs: 60_000, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 0 },
    {
      agentId: "main",
      code: [
        "printf 'OUT:%s\\n' \"$GH_TOKEN\"",
        "printf 'ERR:%s\\n' \"$GH_TOKEN\" >&2",
        "printf 'SPLIT:%s' \"${GH_TOKEN:0:12}\"",
        "sleep 0.1",
        "printf '%s\\n' \"${GH_TOKEN:12}\"",
      ].join("\n"),
      executionId: "shell-gh-redaction",
      githubReadToken: TOKEN,
      permissionEpoch: epoch(),
      workspaceRoot,
    },
    undefined, undefined, gateways, undefined, onOutput, store,
  );
  assert.equal(result.exitCode, 0, result.stderr);
  const stdout = result.stdout.replaceAll("\r\n", "\n");
  const stderr = result.stderr.replaceAll("\r\n", "\n");
  assert.equal(stdout, "OUT:[REDACTED]\nSPLIT:[REDACTED]\n");
  assert.equal(stderr, "ERR:[REDACTED]\n");
  assert.equal(result.environmentVariables.GH_TOKEN, "[REDACTED]");
  for (const stream of ["stdout", "stderr"] as const) {
    const streamed = Buffer.concat(chunks[stream]).toString("utf8").replaceAll("\r\n", "\n");
    assert.ok(streamed.includes("[REDACTED]"), `streamed ${stream} should carry the redaction marker`);
    assert.ok(!streamed.includes(TOKEN), `streamed ${stream} must not contain the token`);
  }
  assert.ok(!JSON.stringify(result).includes(TOKEN), "no field of the result may contain the token");
});

test("persistent shell evaluation redacts stdout, stderr and the environment dump", () => {
  const response = {
    stdout: `out ${TOKEN}`,
    stderr: `err ${TOKEN}`,
    env: { GH_TOKEN: TOKEN, PATH: "/usr/bin", X: `1${TOKEN}2` },
  };
  const redacted = redactShellEvaluation(response, [TOKEN]);
  assert.deepEqual(redacted, {
    stdout: "out [REDACTED]",
    stderr: "err [REDACTED]",
    env: { GH_TOKEN: "[REDACTED]", PATH: "/usr/bin", X: "1[REDACTED]2" },
  });
  assert.ok(!JSON.stringify(redacted).includes(TOKEN));
  assert.equal(response.stdout, `out ${TOKEN}`, "the raw evaluation response is not mutated");

  // A stale shell's launch token is redacted too, even when the current request
  // carries no (or a different) token.
  const previous = "ghp_previousLaunchToken0123456789abcdefghij";
  const rotated = redactShellEvaluation({ ...response, stdout: `old ${previous}` }, [previous, TOKEN]);
  assert.deepEqual(rotated.stdout, "old [REDACTED]");
  const removed = redactShellEvaluation({ ...response, stdout: `old ${previous}`, env: { GH_TOKEN: previous } }, [previous]);
  assert.equal(removed.stdout, "old [REDACTED]");
  assert.equal(removed.env.GH_TOKEN, "[REDACTED]");
});
