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
 * V01: the real continue panel talks to a local synthetic HTTP server.
 *
 * The next-round item comes from the server plan built off the committed
 * list. The panel submits that list. Unchanged committed items are reused;
 * only the server-added item executes once. A retry of the same request id
 * does not execute again. Counts come from the HTTP continue receipt, not
 * from a stubbed child payload.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import React from "react";
import type { EvolveRun } from "@sciencediscovery/schema";

import { setLanguage, TEXT } from "../src/text.js";
import { EvolveContinuePanel } from "../src/views/evolve/EvolveContinuePanel.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const runFile = promisify(execFile);
const helper = fileURLToPath(new URL("../../../services/api/src/evolution/v01-desktop-http.fixture.ts", import.meta.url));

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (check()) return;
    await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 25)); });
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("the continue panel reuses committed items and executes only the server-added item once", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-http-"));
  const child = spawn(process.execPath, ["--import", "tsx", helper, "start", root], {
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

  const posted: Array<{ items: Array<{ itemId: string }>; requestId: string }> = [];
  const receipts: Array<{
    reused: string[];
    recomputed: string[];
    executionCounts: Record<string, number>;
    childRun: { id: string };
  }> = [];
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${origin}${path}`, {
        ...init,
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/continue") && init.body) {
        posted.push(JSON.parse(String(init.body)) as { items: Array<{ itemId: string }>; requestId: string });
        receipts.push(body);
      }
      return body;
    },
  };

  let view: ReactTestRenderer | undefined;
  try {
    const created = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-http" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed", root, created.firstSession.id, created.id,
    ]);
    const runId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const run = (await client.request(`/api/evolve/runs?sessionId=${created.firstSession.id}`) as EvolveRun[])
      .find((item) => item.id === runId);
    assert.ok(run);
    const plan = await client.request(`/api/evolve/runs/${runId}/round`) as {
      lastRound: { items: Array<{ itemId: string }> };
      nextItems: Array<{ itemId: string }>;
    };
    const committed = plan.lastRound.items.map((item) => item.itemId);
    const added = plan.nextItems.filter((item) => !committed.includes(item.itemId)).map((item) => item.itemId);
    assert.deepEqual(committed, ["A", "B"]);
    assert.equal(added.length, 1);

    await act(async () => {
      view = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={run}
      />);
    });
    await waitFor(
      () => Boolean(view?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "continue button",
    );
    const htmlBefore = JSON.stringify(view!.toJSON());
    assert.ok(htmlBefore.includes(TEXT.evolve.continueRound.nextSource(committed.join(", "), added.join(", "))));

    await act(async () => {
      view!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "first continue receipt");
    assert.deepEqual(posted[0]!.items.map((item) => item.itemId), plan.nextItems.map((item) => item.itemId));
    assert.deepEqual(receipts[0]!.reused, committed);
    assert.deepEqual(receipts[0]!.recomputed, added);
    for (const itemId of committed) assert.equal(receipts[0]!.executionCounts[itemId], 0);
    assert.equal(receipts[0]!.executionCounts[added[0]!], 1);

    await act(async () => {
      view!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 2, "retry continue receipt");
    assert.equal(posted[1]!.requestId, posted[0]!.requestId);
    assert.equal(receipts[1]!.childRun.id, receipts[0]!.childRun.id);
    for (const itemId of committed) assert.equal(receipts[1]!.executionCounts[itemId], 0);
    assert.equal(receipts[1]!.executionCounts[added[0]!], 1);
    const runs = await client.request(`/api/evolve/runs?sessionId=${created.firstSession.id}`) as EvolveRun[];
    assert.equal(runs.length, 2);
  } finally {
    if (view) await act(async () => view!.unmount());
    child.kill("SIGTERM");
    await rm(root, { force: true, recursive: true });
  }
});

async function startHelper(root: string): Promise<{ origin: string; stop: () => void }> {
  const child = spawn(process.execPath, ["--import", "tsx", helper, "start", root], {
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
  return { origin, stop: () => { child.kill("SIGTERM"); } };
}

test("chained continues stay bounded and a remounted retry reuses the same child", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-chain-"));
  const server = await startHelper(root);
  const posted: Array<{ requestId: string }> = [];
  const receipts: Array<{
    reused: string[];
    recomputed: string[];
    executionCounts: Record<string, number>;
    childRun: { id: string };
  }> = [];
  let dropContinue = false;
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/continue") && init.body) {
        posted.push(JSON.parse(String(init.body)) as { requestId: string });
        receipts.push(body);
        if (dropContinue) {
          dropContinue = false;
          throw new Error("lost");
        }
      }
      return body;
    },
  };

  let view: ReactTestRenderer | undefined;
  try {
    const created = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-chain" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed", root, created.firstSession.id, created.id,
    ]);
    let parentId = (JSON.parse(seeded.stdout) as { runId: string }).runId;

    const mount = async (runId: string) => {
      const run = (await client.request(`/api/evolve/runs?sessionId=${created.firstSession.id}`) as EvolveRun[])
        .find((item) => item.id === runId);
      assert.ok(run);
      if (view) await act(async () => view!.unmount());
      await act(async () => {
        view = create(<EvolveContinuePanel
          client={client as never}
          key={runId}
          onError={() => {}}
          onRunChanged={() => {}}
          run={run}
        />);
      });
      await waitFor(
        () => Boolean(view?.root.findAll((node) =>
          node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
        `continue button ${runId}`,
      );
    };

    await mount(parentId);
    dropContinue = true;
    await act(async () => {
      view!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "dropped first receipt");
    const firstChild = receipts[0]!.childRun.id;
    const firstRequest = posted[0]!.requestId;
    assert.equal(firstRequest.length <= 128, true);

    await mount(parentId);
    await act(async () => {
      view!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 2, "remounted retry receipt");
    assert.equal(posted[1]!.requestId, firstRequest);
    assert.equal(receipts[1]!.childRun.id, firstChild);
    assert.equal(receipts[1]!.executionCounts[receipts[0]!.recomputed[0]!], 1);

    parentId = firstChild;
    for (let step = 2; step <= 5; step += 1) {
      await mount(parentId);
      const before = receipts.length;
      await act(async () => {
        view!.root.findAll((node) =>
          node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
      });
      await waitFor(() => receipts.length > before, `child step ${step}`);
      const result = receipts[before]!;
      assert.equal(posted[before]!.requestId.length <= 128, true);
      assert.equal(result.reused.length, step + 1);
      assert.equal(result.recomputed.length, 1);
      for (const itemId of result.reused) assert.equal(result.executionCounts[itemId], 0);
      assert.equal(result.executionCounts[result.recomputed[0]!], 1);
      parentId = result.childRun.id;
    }
    const runs = await client.request(`/api/evolve/runs?sessionId=${created.firstSession.id}`) as EvolveRun[];
    assert.equal(runs.length, 6);

    const longCommit = `c${"x".repeat(127)}`;
    const longSeed = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed", root, created.firstSession.id, created.id, longCommit,
    ]);
    const longRunId = (JSON.parse(longSeed.stdout) as { runId: string }).runId;
    await mount(longRunId);
    const beforeLong = receipts.length;
    await act(async () => {
      view!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length > beforeLong, "long commit continue");
    assert.equal(posted[beforeLong]!.requestId.length <= 128, true);
    assert.equal(receipts[beforeLong]!.recomputed.length, 1);
    assert.equal(receipts[beforeLong]!.executionCounts[receipts[beforeLong]!.recomputed[0]!], 1);
  } finally {
    if (view) await act(async () => view!.unmount());
    server.stop();
    await rm(root, { force: true, recursive: true });
  }
});
