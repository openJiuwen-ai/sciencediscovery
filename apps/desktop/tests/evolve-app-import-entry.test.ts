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
 * V01: the real App import entry reaches Evolve continue and history
 * evidence. The journey mounts App, not the child panels. Stub adapters,
 * channel failure and revoke stay inside this test process.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const helper = fileURLToPath(new URL("../../../services/api/src/evolution/v01-desktop-http.fixture.ts", import.meta.url));
const tool = fileURLToPath(new URL("../../../scripts/evolve-memory/prepare-synthetic-history-package.ts", import.meta.url));
const renderer = fileURLToPath(new URL("./support/app-import-evolve-render.ts", import.meta.url));

async function waitForHealth(origin: string): Promise<void> {
  let last = "no health response";
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${origin}/health`);
      last = `${response.status} ${await response.text()}`;
      if (response.ok) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`helper health did not become ready: ${last}`);
}

async function startHelper(root: string, mode: string): Promise<{ origin: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["--import", "tsx", helper, "start", root, mode], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const origin = await new Promise<string>((resolveOrigin, reject) => {
    const timer = setTimeout(() => reject(new Error(`helper did not start: ${stderr}`)), 30_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      const line = chunk.toString().trim().split("\n")[0];
      if (!line) return;
      clearTimeout(timer);
      resolveOrigin((JSON.parse(line) as { origin: string }).origin);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`helper exited ${code}: ${stderr}`));
    });
  });
  await waitForHealth(origin);
  return {
    origin,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolveStop, rejectStop) => {
        const timer = setTimeout(() => rejectStop(new Error(`helper did not exit: ${stderr}`)), 15_000);
        child.on("exit", () => { clearTimeout(timer); resolveStop(); });
      });
    },
  };
}

async function requestJson<T>(origin: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: "Bearer test-token",
      ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function findSeqVersion(origin: string, sessionId: string): Promise<string> {
  const artifacts = await requestJson<Array<{ id: string; logicalName?: string; name?: string }>>(
    origin,
    `/api/sessions/${sessionId}/artifacts`,
  );
  const seq = artifacts.find((artifact) => String(artifact.logicalName ?? artifact.name ?? "").startsWith("seq.fa"));
  assert.ok(seq, `session ${sessionId} has no seq.fa`);
  const versions = await requestJson<Array<{ id: string }>>(
    origin,
    `/api/sessions/${sessionId}/artifacts/${seq!.id}/versions`,
  );
  assert.ok(versions.length > 0);
  return versions[versions.length - 1]!.id;
}

async function queryHistory(origin: string, sessionId: string, versionId: string) {
  return await requestJson<{
    nativeVerified?: boolean;
    hits: unknown[];
    channels: Array<{ channel: string; status: string; hits: unknown[] }>;
  }>(origin, `/api/sessions/${sessionId}/research-history/query`, {
    method: "POST",
    body: JSON.stringify({ object: { versionId }, channels: ["sequence", "structure"] }),
  });
}

test("App import reaches Evolve continue and history evidence", { timeout: 240_000 }, async () => {
  const prepareDir = await mkdtemp(resolve(tmpdir(), "synthetic-history-app-prepare-"));
  const dataDir = await mkdtemp(resolve(tmpdir(), "synthetic-history-app-data-"));
  await rm(prepareDir, { force: true, recursive: true });
  let server = await startHelper(dataDir, "history");
  try {
    await runFile(process.execPath, ["--import", "tsx", tool, "prepare", "--out", prepareDir], { timeout: 180_000 });
    await writeFile(resolve(dataDir, "v01-structure-hit"), "1\n");
    await requestJson(server.origin, "/api/models", {
      method: "POST",
      body: JSON.stringify({
        name: "synthetic-app-model",
        model: "stub-model",
        baseUrl: "http://127.0.0.1:9/v1",
        apiToken: "synthetic-token",
        vision: false,
      }),
    });
    const rendered = await runFile(process.execPath, [
      "--import", "tsx",
      "--import", fileURLToPath(new URL("./support/css-preload.mjs", import.meta.url)),
      renderer, "zh-CN", server.origin, resolve(prepareDir, "synthetic-history.sdresearch"),
    ], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      timeout: 180_000,
    });
    const journey = JSON.parse(rendered.stdout.trim().split("\n").filter(Boolean).at(-1)!) as {
      ok: boolean;
      nativeVerified: boolean;
    };
    assert.equal(journey.ok, true, rendered.stdout);
    assert.equal(journey.nativeVerified, false);

    const inbox = await requestJson<{ id: string }>(server.origin, "/api/inbox", { method: "POST" });
    const sessions = await requestJson<Array<{ id: string; researchSnapshot?: { role: string } }>>(
      server.origin,
      `/api/projects/${inbox.id}/sessions?state=all`,
    );
    const copy = sessions.find((session) => session.researchSnapshot?.role === "research_copy");
    assert.ok(copy, "App continue chat did not create a writable copy");
    const versionId = await findSeqVersion(server.origin, copy!.id);

    const opened = await queryHistory(server.origin, copy!.id, versionId);
    assert.equal(opened.nativeVerified, false);
    assert.equal(opened.hits.length > 0, true, JSON.stringify(opened));

    await writeFile(resolve(dataDir, "v01-fail-sequence"), "1\n");
    const failed = await queryHistory(server.origin, copy!.id, versionId);
    assert.equal(failed.nativeVerified, false);
    assert.equal(failed.channels.find((channel) => channel.channel === "sequence")?.status, "unavailable");
    await writeFile(resolve(dataDir, "v01-fail-sequence"), "0\n");

    const revoked = await requestJson<{ removed: number }>(
      server.origin,
      `/api/sessions/${copy!.id}/research-history/sources/source-a`,
      { method: "DELETE" },
    );
    assert.equal(revoked.removed > 0, true);
    const afterRevoke = await queryHistory(server.origin, copy!.id, versionId);
    assert.equal(afterRevoke.nativeVerified, false);
    assert.equal(
      afterRevoke.channels.find((channel) => channel.channel === "sequence")?.hits.length ?? 0,
      0,
    );

    await server.stop();
    server = await startHelper(dataDir, "none");
    const closed = await queryHistory(server.origin, copy!.id, versionId);
    assert.equal(closed.nativeVerified, false);
    assert.equal(closed.hits.length, 0);
    assert.equal(closed.channels.every((channel) => channel.status === "closed" || channel.status === "unavailable"), true);
  } finally {
    await server.stop();
    await rm(prepareDir, { force: true, recursive: true });
    await rm(dataDir, { force: true, recursive: true });
  }
});
