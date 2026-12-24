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
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { DEFAULT_PTC_LIMITS, NO_SANDBOX_NETWORK_ACCESS } from "@sciencediscovery/schema";

import { buildDirectLaunch, executeShell, seccompVariantFor } from "./executor.js";
import { ensurePtcHelperDir, prepareSandboxPtc } from "./ptc-helper.js";
import { buildSeatbeltProfile } from "./seatbelt.js";
import { baselineSeccompFilter } from "./seccomp.js";
import { profileKeyAllowed } from "./session-env-profile.js";

const execFileAsync = promisify(execFile);
const python = process.platform === "win32" ? "python" : "python3";

test("seccompVariantFor precedence keeps network > npu > ptc > baseline", () => {
  const allowlist = { ...NO_SANDBOX_NETWORK_ACCESS, mode: "domain-allowlist" as const, allowedDomains: ["example.org"] };
  assert.equal(seccompVariantFor(NO_SANDBOX_NETWORK_ACCESS, false, false), "baseline");
  assert.equal(seccompVariantFor(NO_SANDBOX_NETWORK_ACCESS, false, true), "ptc");
  assert.equal(seccompVariantFor(NO_SANDBOX_NETWORK_ACCESS, true, false), "npu");
  assert.equal(seccompVariantFor(NO_SANDBOX_NETWORK_ACCESS, true, true), "npu");
  assert.equal(seccompVariantFor(allowlist, false, true), "network");
});

test("ptc seccomp BPF has valid in-bounds jump offsets on both x64 and arm64", () => {
  for (const arch of ["x64", "arm64"] as const) {
    const buf = baselineSeccompFilter(arch, "ptc");
    assert.equal(buf.length % 8, 0);
    const count = buf.length / 8;
    for (let i = 0; i < count; i += 1) {
      const code = buf.readUInt16LE(i * 8);
      if (code === 0x15) {
        const jt = buf.readUInt8(i * 8 + 2);
        const jf = buf.readUInt8(i * 8 + 3);
        assert.ok(i + 1 + jt < count, `${arch} instruction ${i} jt=${jt} out of bounds (${count})`);
        assert.ok(i + 1 + jf < count, `${arch} instruction ${i} jf=${jf} out of bounds (${count})`);
      }
    }
  }
});

test("Seatbelt profile permits only the exact PTC loopback port when requested", async () => {
  const withPtc = await buildSeatbeltProfile({
    ptcPort: 45_678,
    readPaths: ["/tmp"],
    writePaths: ["/tmp"],
  });
  assert.match(withPtc, /\(allow network-outbound \(remote ip "localhost:45678"\)\)/);
  assert.doesNotMatch(withPtc, /\(allow network-outbound\)/);

  const withoutPtc = await buildSeatbeltProfile({
    readPaths: ["/tmp"],
    writePaths: ["/tmp"],
  });
  assert.doesNotMatch(withoutPtc, /network-outbound/);
});

test("SD_PTC_* keys are reserved and buildDirectLaunch preserves Runner-owned PTC env", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-ptc-direct-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (const key of ["SD_PTC_SOCKET", "SD_PTC_TOKEN", "SD_PTC_URL", "PYTHONPATH"]) {
    assert.equal(profileKeyAllowed(key), false, `${key} must be reserved`);
  }
  const ptc = await prepareSandboxPtc(dataDir, { kind: "tcp", port: 49_123, token: "secret-ptc-token" }, "none");
  assert.ok(ptc);
  const launch = buildDirectLaunch({
    chdir: dataDir,
    envProfile: {
      cwd: dataDir,
      updatedAt: new Date().toISOString(),
      variables: { SD_PTC_TOKEN: "tampered", SD_PTC_URL: "http://evil.example" },
    },
    executable: "/bin/bash",
    language: "shell",
    pathEnv: "/usr/bin:/bin",
    ptc,
    workspaceRoot: dataDir,
  });
  assert.equal(launch.env.SD_PTC_TOKEN, "secret-ptc-token");
  assert.equal(launch.env.SD_PTC_URL, "http://127.0.0.1:49123");
  assert.equal(launch.env.NO_PROXY, "127.0.0.1,localhost");
  assert.ok(launch.env.PYTHONPATH?.includes(ptc.helperDir));
});

test("prepareSandboxPtc rejects mismatched transport kinds per sandbox", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-ptc-kind-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await assert.rejects(
    () => prepareSandboxPtc(dataDir, { kind: "tcp", port: 1234, token: "tok" }, "bubblewrap"),
    /Unix domain socket/,
  );
  await assert.rejects(
    () => prepareSandboxPtc(dataDir, { kind: "unix", socketPath: "/tmp/x.sock", token: "tok" }, "seatbelt"),
    /loopback TCP/,
  );
});

test("PTC setup failure leaves no temporary Python alias directory", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-ptc-alias-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const workspaceRoot = join(dataDir, "projects", "workspace");
  const temp = join(dataDir, "runner-runtime", "tmp");
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(temp, { recursive: true });
  // An empty prefix would need both aliases. Fail before launching any process.
  const runtime = {
    environment: { language: "python" },
    interpreterPath: process.execPath,
    prefixPath: join(dataDir, "empty-prefix"),
    revision: { id: "test-revision" },
  } as NonNullable<Parameters<typeof executeShell>[5]>;
  await assert.rejects(() => executeShell({
    bwrapPath: "bwrap", dataDir, execTimeoutMs: 5000, maxOutputBytes: 1000,
    maxWorkspaceBytes: 0, sandboxProvider: "seatbelt",
  }, {
    agentId: "main", code: "true", executionId: "ptc-alias-failure", workspaceRoot,
    permissionEpoch: {
      createdAt: "now", environmentRevisionId: "test-revision", id: "epoch", sessionId: "session",
      mounts: [{ mode: "read-write", source: "workspace" }], networkPolicy: "none", reason: "test", secretRefs: [],
    },
    ptcBridge: { kind: "unix", socketPath: "/tmp/unused.sock", token: "unused" },
  }, undefined, undefined, undefined, runtime), /loopback TCP/);
  assert.deepEqual((await readdir(temp)).filter((name) => name.startsWith("python-aliases-")), []);
});

test("sd_tools waits for the full bridge budget while honoring explicit timeouts", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "sd-ptc-timeout-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const helperDir = await ensurePtcHelperDir(dataDir);
  const { stdout } = await execFileAsync(python, ["-c", `
import json, sd_tools
timeouts = []
def capture(method, path, payload, timeout):
    timeouts.append(timeout)
    return 200, {"ok": True}
sd_tools._request = capture
sd_tools.call_tool("pubmed", "search")
sd_tools.batch_call([{}] * ${DEFAULT_PTC_LIMITS.maxBatchSize})
sd_tools.call_tool("pubmed", "search", timeout=3)
sd_tools.batch_call([{}], timeout=7)
print(json.dumps(timeouts))
`], { env: { ...process.env, PYTHONPATH: helperDir } });
  const [single, batch, ...overrides] = JSON.parse(stdout) as [number, number, number, number];
  const { maxBatchSize, maxConcurrency, perCallTimeoutMs } = DEFAULT_PTC_LIMITS;
  assert.ok(single * 1000 > perCallTimeoutMs);
  assert.ok(batch * 1000 > Math.ceil(maxBatchSize / maxConcurrency) * perCallTimeoutMs);
  assert.deepEqual(overrides, [3, 7]);
});

for (const mode of ["unix", "tcp"] as const) {
  test(`Python sd_tools client works over ${mode} transport and surfaces structured PtcToolError`, {
    tags: mode === "unix" ? ["os:linux"] : [],
  }, async (t) => {
    // Direct node --test runs do not select individual cases by tag.
    if (mode === "unix" && process.platform !== "linux") return t.skip("Linux socket transport");
    const dataDir = await mkdtemp(join(tmpdir(), "sd-ptc-py-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const helperDir = await ensurePtcHelperDir(dataDir);
    const token = "py-test-token-123";
    const socketPath = join(dataDir, "b.sock");
    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({
          ok: false, error: { code: "UNAUTHORIZED", message: "bad token", retryable: false },
        }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        if (req.method === "GET" && req.url === "/v1/tools") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            ok: true, tools: [{ sourceId: "pubmed", toolId: "search" }],
          }));
          return;
        }
        if (req.method === "POST" && req.url === "/v1/call") {
          const parsed = JSON.parse(bodyText) as { toolId: string };
          if (parsed.toolId === "prepare_paper_download") {
            res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({
              ok: false, error: { code: "TOOL_NOT_ALLOWED", message: "blocked", retryable: false },
            }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            ok: true, invocationId: "inv-1", cacheHit: false, result: { records: [{ id: "1" }] },
          }));
          return;
        }
        if (req.method === "POST" && req.url === "/v1/batch") {
          const parsed = JSON.parse(bodyText) as { calls: unknown[] };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            ok: true,
            results: parsed.calls.map((_, i) => ({ ok: true, invocationId: `b-${i}`, result: { i } })),
          }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolveListen) => {
      if (mode === "unix") server.listen(socketPath, resolveListen);
      else server.listen(0, "127.0.0.1", resolveListen);
    });
    t.after(() => new Promise<void>((r) => server.close(() => r())));
    const port = mode === "tcp" ? (server.address() as AddressInfo).port : 0;
    const script = [
      "import json, sd_tools",
      "assert sd_tools.is_available()",
      "tools = sd_tools.list_tools()",
      "res = sd_tools.call_tool('pubmed', 'search', {'query': 'tp53'})",
      "batch = sd_tools.batch_call([{'source_id': 'pubmed', 'tool_id': 'search', 'arguments': {'query': str(i)}} for i in range(10)])",
      "err_code = None",
      "try:",
      "    sd_tools.call_tool('pubmed', 'prepare_paper_download', {'identifier': '1'})",
      "except sd_tools.PtcToolError as exc:",
      "    err_code = exc.code",
      "print(json.dumps({'tools': len(tools), 'res': res, 'batch': len(batch), 'err_code': err_code}))",
    ].join("\n");
    const { stdout } = await execFileAsync(python, ["-c", script], {
      env: {
        ...process.env,
        SD_PTC_SOCKET: "",
        SD_PTC_URL: "",
        PYTHONPATH: helperDir,
        SD_PTC_TOKEN: token,
        ...(mode === "unix" ? { SD_PTC_SOCKET: socketPath } : { SD_PTC_URL: `http://127.0.0.1:${port}` }),
      },
    });
    const parsed = JSON.parse(stdout) as { batch: number; err_code: string; res: { records: unknown[] }; tools: number };
    assert.equal(parsed.tools, 1);
    assert.equal(parsed.res.records.length, 1);
    assert.equal(parsed.batch, 10);
    assert.equal(parsed.err_code, "TOOL_NOT_ALLOWED");
  });
}
