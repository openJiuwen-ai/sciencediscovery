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
 * `closeApiServer()` is a drain, not a pause (#2365).
 *
 * The API starts two boot companions that wake up seconds after `ready`: the
 * model-secret-key warm (10 s) and the first MCP catalog refresh (2 s). An ST
 * server lives well inside those delays, so the companion used to wake up after
 * the close, connect through the MCP gateway and append to
 * `dataDir/logs/api.log` — while the case's `after` hook was already removing
 * that directory. That is the late writer behind the intermittent `ENOTEMPTY`
 * on cleanup: the append recreates `logs/api.log` (and its directory) after `rm`
 * deleted them, so the final `rmdir` finds the directory not empty.
 *
 * This case closes the server inside the refresh delay and then asserts the
 * directory stays untouched. The transport is the real `McpNodeClient` — the
 * write it reproduces is the one the client's logging performs — pointed at a
 * single unreachable HTTP server through an extensions config, so no stdio
 * child process is ever spawned and the connection fails immediately.
 *
 * On the code before the fix the window below reports the write and the log
 * lines that name it (`mcp_connection_started reason=initial`,
 * `mcp_catalog_loaded`); with the boot refresh cancelled in teardown, the
 * directory is silent.
 */
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { closeApiServer, createApiServer } from "../http/index.js";
import { round2Config } from "../http.fixture.js";
import { watchDataDirQuiet } from "../testing/data-dir-quiet.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

test("M04 (#2365): a closed API server writes nothing into its data directory", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "catalog-shutdown-st-"));
  const previousExtensions = process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
  let quiet: ReturnType<typeof watchDataDirQuiet> | undefined;
  try {
    // One MCP server, HTTP, on a closed port: the catalog refresh connects (and
    // logs) without spawning anything, and the failure is immediate.
    const extensions = resolve(root, "extensions.json");
    await writeFile(extensions, JSON.stringify({
      mcpServers: {
        "shutdown-probe": {
          type: "http",
          url: "http://127.0.0.1:1/mcp",
          enabled: true,
          description: "unreachable by design: this case only needs the attempt",
        },
      },
    }));
    process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = extensions;
    const server = createApiServer(round2Config(root));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    quiet = watchDataDirQuiet(root);
    await closeApiServer(server);
    quiet.markQuiet();
    // The boot refresh is scheduled 2 s after `ready`. The window covers the
    // whole delay, so a companion that survived the close is caught here rather
    // than on a random later run; the fix is to cancel it, not to wait longer.
    await quiet.assertQuiet(2_400);
    // Nothing about the closed server reaches the log either: a server that
    // never served a request writes these names only from that refresh.
    const log = await readFile(resolve(root, "logs", "api.log"), "utf8").catch(() => "");
    assert.doesNotMatch(log, /event=(?:mcp_catalog_loaded|mcp_connection_started)/u,
      "the boot catalog refresh must not run after the server closed");
    // And the directory is removable in one step, which is the cleanup this
    // protects: no leftover file appears between the close and the removal.
    assert.equal(await cleanupTempDir(root, { label: "catalog-shutdown-st dataDir" }), true);
  } finally {
    quiet?.stop();
    if (previousExtensions === undefined) delete process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH;
    else process.env.SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH = previousExtensions;
    await cleanupTempDir(root, { label: "catalog-shutdown-st dataDir" });
  }
});

test("M05 (#2365): closing during an in-flight key warm waits for its write", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "catalog-shutdown-warm-st-"));
  let quiet: ReturnType<typeof watchDataDirQuiet> | undefined;
  let markStarted!: () => void;
  const started = new Promise<void>((resolveStarted) => { markStarted = resolveStarted; });
  const written: string[] = [];
  const keyWriteDelayMs = 400;
  // `ready` rejects are swallowed by the warm's `.catch`, so on a failed boot the
  // injected resolution never runs. Bound the wait so that case fails by name
  // instead of hanging until the runner's own 300 s timeout.
  const startedTimeoutMs = 5_000;
  const server = createApiServer(round2Config(root), {
    // Reach "the key resolution is in flight" without the production 10 s wait,
    // and keep the catalog refresh out of this case entirely: the abort must
    // cancel its delay, not let it write.
    bootModelSecretKeyWarmDelayMs: 20,
    bootCatalogRefreshDelayMs: 60_000,
    bootModelSecretKey: async (path) => {
      markStarted();
      await new Promise((done) => setTimeout(done, keyWriteDelayMs));
      await writeFile(path, Buffer.alloc(32, 7));
      written.push(path);
      return Buffer.alloc(32, 7);
    },
  });
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    let startedTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      started,
      new Promise<never>((_resolve, reject) => {
        startedTimer = setTimeout(
          () => reject(new Error("the boot key warm never started (ready rejected)")),
          startedTimeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(startedTimer));
    quiet = watchDataDirQuiet(root);
    // The resolution has already begun, so aborting the boot controller cannot
    // cancel it. If cleanup() does not join the warm, this close returns while
    // the key write is still 400 ms away and the window below catches it.
    await closeApiServer(server);
    quiet.markQuiet();
    // Longer than the injected write delay, so the pre-fix close path reports
    // the created model-secrets.key instead of passing by luck.
    await quiet.assertQuiet(keyWriteDelayMs + 300);
    assert.deepEqual(written, [resolve(root, "model-secrets.key")],
      "the key warm has to finish before closeApiServer() returns, not after the caller removes the directory");
  } finally {
    quiet?.stop();
    await cleanupTempDir(root, { label: "catalog-shutdown-st warm dataDir" });
  }
});
