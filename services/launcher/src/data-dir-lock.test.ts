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
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { DataDirLockedError, acquireDataDirLock } from "./data-dir-lock.js";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const holderScript = join(repositoryRoot, "scripts", "lib", "data-dir-lock.mjs");

test("dataDir lock is exclusive in-process and released by the handle", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-data-dir-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");

  const first = await acquireDataDirLock(dataDir);
  try {
    await assert.rejects(
      acquireDataDirLock(dataDir),
      (error: unknown) => {
        assert.ok(error instanceof DataDirLockedError);
        assert.equal(error.code, "DATA_DIR_LOCKED");
        assert.equal(error.dataDir, first.dataDir);
        assert.match(error.message, /dataDir is already in use.*dataDir lock busy/i);
        return true;
      },
    );
  } finally {
    await first.release();
  }
  const again = await acquireDataDirLock(dataDir);
  await again.release();
});

test("a second process on the same dataDir is refused and a killed holder releases the OS lock", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-data-dir-lock-proc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const holder = spawn(process.execPath, [holderScript, dataDir], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  holder.stdout.on("data", (chunk) => { stdout += String(chunk); });
  holder.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<number | null>((resolveExit) => holder.once("exit", (code) => resolveExit(code)));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !stdout.includes("LOCKED ")) {
    if (holder.exitCode !== null) break;
    await delay(20);
  }
  assert.match(stdout, /^LOCKED /, `holder did not acquire the lock: ${stderr}`);

  await assert.rejects(acquireDataDirLock(dataDir), /dataDir is already in use \(dataDir lock busy\)/i);

  holder.kill("SIGKILL");
  await exited;
  const afterCrash = await acquireDataDirLock(dataDir);
  await afterCrash.release();
});

test("releasing an owner does not unlink a concurrent contender's fresh lock socket", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sd-data-dir-lock-release-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const first = await acquireDataDirLock(dataDir);
  const client = createConnection({ path: first.lockPath, allowHalfOpen: true });
  client.on("error", () => {});
  t.after(() => client.destroy());
  await once(client, "connect");
  const ended = new Promise<void>((resolveEnd) => client.once("end", () => resolveEnd()));
  await Promise.race([ended, delay(1_000)]);
  const releasing = first.release();
  const second = await acquireDataDirLock(dataDir);
  try {
    client.destroy();
    await releasing;
    let third: Awaited<ReturnType<typeof acquireDataDirLock>> | undefined;
    try { third = await acquireDataDirLock(dataDir); } catch { third = undefined; }
    if (third) await third.release();
    assert.equal(third, undefined, "a third stack must not acquire the lock while the second owner is live");
  } finally {
    await second.release();
  }
});
