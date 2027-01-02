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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NO_SANDBOX_NETWORK_ACCESS, type PermissionEpoch } from "@sciencediscovery/schema";

import { executeShell } from "./executor.js";

const BWRAP_PATH = process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap";

test("bubblewrap none+PTC allows >=10 AF_UNIX bridge calls while blocking AF_INET/AF_INET6 and redacting token", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-ptc-bw-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "projects", "session");
  await mkdir(workspaceRoot, { recursive: true });
  const socketPath = join(root, "ptc.sock");
  const token = randomBytes(24).toString("base64url");

  let callCount = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/batch") {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { calls: unknown[] };
        callCount += parsed.calls.length;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          ok: true,
          results: parsed.calls.map((_, i) => ({ ok: true, invocationId: `bw-${i}`, result: { i } })),
        }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
  await chmod(socketPath, 0o600);
  t.after(() => new Promise<void>((r) => server.close(() => r())));

  const permissionEpoch: PermissionEpoch = {
    createdAt: "now",
    environmentRevisionId: "system",
    id: "epoch-ptc",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkAccess: NO_SANDBOX_NETWORK_ACCESS,
    networkPolicy: "none",
    reason: "ptc-isolation-test",
    secretRefs: [],
    sessionId: "s",
  };
  const code = `python3 - <<'PY'
import errno, json, os, socket, sd_tools

batch = sd_tools.batch_call([
    {"sourceId": "pubmed", "toolId": "search", "arguments": {"query": f"q-{i}"}}
    for i in range(10)
])

inet_err = None
try:
    socket.socket(socket.AF_INET, socket.SOCK_STREAM)
except OSError as exc:
    inet_err = exc.errno

inet6_err = None
try:
    socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
except OSError as exc:
    inet6_err = exc.errno

print("TOKEN_ECHO=" + os.environ.get("SD_PTC_TOKEN", ""))
print("RESULT=" + json.dumps({
    "batch_len": len(batch),
    "all_ok": all(item.get("ok") for item in batch),
    "inet_eperm": inet_err == errno.EPERM,
    "inet6_eperm": inet6_err == errno.EPERM,
}))
PY`;
  const result = await executeShell(
    {
      bwrapPath: BWRAP_PATH,
      dataDir: root,
      execTimeoutMs: 10_000,
      maxOutputBytes: 10_000,
      maxWorkspaceBytes: 0,
      pythonPath: "/usr/bin/python3",
    },
    {
      agentId: "main",
      code,
      executionId: "ptc-bw-1",
      permissionEpoch,
      ptcBridge: { kind: "unix", socketPath, token },
      workspaceRoot,
    },
  );
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(callCount, 10);
  assert.equal(result.networkPolicy, "none");
  assert.equal(result.stdout.includes(token), false, "PTC token must be redacted from stdout");
  assert.notEqual(result.environmentVariables.SD_PTC_TOKEN, token, "PTC token must be redacted from env output");

  const line = result.stdout.split("\n").find((entry) => entry.startsWith("RESULT="));
  assert.ok(line, `missing RESULT line in stdout: ${result.stdout}`);
  const parsed = JSON.parse(line.slice("RESULT=".length)) as {
    all_ok: boolean;
    batch_len: number;
    inet6_eperm: boolean;
    inet_eperm: boolean;
  };
  assert.equal(parsed.batch_len, 10);
  assert.equal(parsed.all_ok, true);
  assert.equal(parsed.inet_eperm, true, "AF_INET socket() must fail with EPERM under ptc seccomp BPF");
  assert.equal(parsed.inet6_eperm, true, "AF_INET6 socket() must fail with EPERM under ptc seccomp BPF");
});
