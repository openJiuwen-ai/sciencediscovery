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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { startV01Helper } from "../../../scripts/evolve-memory/v01-helper-process.js";

async function processTable(): Promise<string> {
  return await new Promise((resolvePs, rejectPs) => {
    const ps = spawn("ps", ["-eo", "pid,args"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    ps.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    ps.on("error", rejectPs);
    ps.on("exit", () => resolvePs(out));
  });
}

test("helper start parses split stdout, and timeout or failed health reaps the child", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "v01-helper-process-"));
  const split = resolve(root, "split-helper.mjs");
  const hang = resolve(root, "hang-helper.mjs");
  const sick = resolve(root, "sick-helper.mjs");
  const mute = resolve(root, "mute-helper.mjs");
  await writeFile(split, `
    import { createServer } from "node:http";
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    server.listen(0, "127.0.0.1", () => {
      const origin = "http://127.0.0.1:" + server.address().port;
      process.stdout.write('{"origin":"' + origin.slice(0, 12));
      setTimeout(() => process.stdout.write(origin.slice(12) + '"}\\n'), 30);
    });
    process.on("SIGTERM", () => { server.close(() => process.exit(0)); });
  `);
  await writeFile(hang, `
    setInterval(() => {}, 1000);
    process.on("SIGTERM", () => process.exit(0));
  `);
  await writeFile(sick, `
    import { createServer } from "node:http";
    const server = createServer((_request, response) => {
      response.writeHead(503);
      response.end("starting");
    });
    server.listen(0, "127.0.0.1", () => {
      process.stdout.write(JSON.stringify({ origin: "http://127.0.0.1:" + server.address().port }) + "\\n");
    });
    process.on("SIGTERM", () => { server.close(() => process.exit(0)); });
  `);
  await writeFile(mute, `
    import { createServer } from "node:http";
    const server = createServer(() => {});
    server.listen(0, "127.0.0.1", () => {
      process.stdout.write(JSON.stringify({ origin: "http://127.0.0.1:" + server.address().port }) + "\\n");
    });
    process.on("SIGTERM", () => { server.close(() => process.exit(0)); });
  `);

  const started = await startV01Helper({
    helperPath: split, root, mode: "none", startTimeoutMs: 5_000, healthAttempts: 40, stopTimeoutMs: 3_000,
  });
  try {
    const health = await fetch(`${started.origin}/health`);
    assert.equal(health.ok, true);
  } finally {
    await started.stop();
  }

  await assert.rejects(
    () => startV01Helper({ helperPath: hang, root, mode: "none", startTimeoutMs: 200, stopTimeoutMs: 2_000 }),
    /helper did not start/,
  );
  assert.equal((await processTable()).includes(hang), false);

  await assert.rejects(
    () => startV01Helper({ helperPath: sick, root, mode: "none", startTimeoutMs: 5_000, healthAttempts: 3, stopTimeoutMs: 2_000 }),
    /helper health did not become ready/,
  );
  assert.equal((await processTable()).includes(sick), false);

  await assert.rejects(
    () => startV01Helper({
      helperPath: mute, root, mode: "none", startTimeoutMs: 5_000,
      healthAttempts: 2, healthTimeoutMs: 150, stopTimeoutMs: 2_000,
    }),
    /helper health did not become ready/,
  );
  assert.equal((await processTable()).includes(mute), false);
  await rm(root, { force: true, recursive: true });
});
