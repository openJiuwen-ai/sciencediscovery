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
 * E01–E03: the desktop continue panel starts from a stub first round.
 *
 * The run is created by the normal HTTP start after an empty project exists.
 * Setup does not seed a published manifest. Counts come from the continue
 * receipt, including the full reused set.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import type { EvolveGoal, EvolveRun } from "@sciencediscovery/schema";

import { setLanguage, TEXT } from "../src/text.js";
import { EvolveContinuePanel } from "../src/views/evolve/EvolveContinuePanel.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const helper = fileURLToPath(new URL("../../../services/api/src/evolution/v01-desktop-http.fixture.ts", import.meta.url));

function goal(): EvolveGoal {
  return {
    algorithm: "puct",
    baselineProgramCas: "sha256:baseline",
    budget: {
      candidateTimeoutSeconds: 60, expansions: 2, maxCostCents: 500, maxSeconds: 1800,
      maxTokens: 200_000, maxTokensPerCall: 16_000, workers: 1,
    },
    engine: "stub",
    frozen: ["score.py"],
    modelId: "model-1",
    scorecard: {
      aggregate: "weighted_sum",
      confirmedAt: "2026-08-19T00:00:00.000Z",
      confirmedBy: "tester",
      constraints: [],
      criteria: [],
      derivedFrom: { draftRunId: "draft-1", statement: "Push the accuracy up" },
      hash: "sha256:card",
      schemaVersion: 1,
      solvedThreshold: 0.999,
    },
    schemaVersion: 2,
    statement: "Push the accuracy up",
    target: { entrypoint: "classify.py", kind: "program", programId: "p1" },
  };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (check()) return;
    await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 25)); });
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startHelper(root: string): Promise<{ origin: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["--import", "tsx", helper, "start", root, "none"], {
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
  return {
    origin,
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(resolveStop, 2_000);
        child.on("exit", () => { clearTimeout(timer); resolveStop(); });
      });
    },
  };
}

test("the continue panel reuses the stub first round and keeps counts after retry and restart", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "e01-desktop-first-"));
  let server = await startHelper(root);
  const receipts: Array<{
    reused: string[];
    recomputed: string[];
    executionCounts: Record<string, number>;
    childRun: { id: string };
  }> = [];
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/continue") && init.body) receipts.push(body);
      return body;
    },
  };

  let panel: ReactTestRenderer | undefined;
  try {
    const created = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "e01-desktop-first" }),
    }) as { id: string; firstSession: { id: string } };
    const sessionId = created.firstSession.id;
    const started = await client.request("/api/evolve/runs", {
      method: "POST",
      body: JSON.stringify({ sessionId, projectId: created.id, goal: goal() }),
    }) as EvolveRun;
    let run = started;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const listed = await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[];
      run = listed.find((item) => item.id === started.id) ?? run;
      if (run.status === "succeeded" || run.status === "failed") break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    assert.equal(run.status, "succeeded");
    const plan = await client.request(`/api/evolve/runs/${run.id}/round`) as {
      canContinue: boolean;
      lastRound: { items: Array<{ itemId: string }> };
      nextItems: Array<{ itemId: string }>;
    };
    assert.equal(plan.canContinue, true);
    assert.deepEqual(plan.lastRound.items.map((item) => item.itemId), ["A", "B"]);

    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={run}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "continue button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "first continue receipt");
    const added = receipts[0]!.recomputed[0]!;
    assert.deepEqual(receipts[0]!.reused.slice().sort(), ["A", "B"]);
    assert.deepEqual(receipts[0]!.recomputed, [added]);
    assert.deepEqual(receipts[0]!.executionCounts, { A: 0, B: 0, [added]: 1 });

    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]?.props.onClick();
    });
    await waitFor(() => receipts.length === 2, "retry continue receipt");
    assert.equal(receipts[1]!.childRun.id, receipts[0]!.childRun.id);
    assert.deepEqual(receipts[1]!.executionCounts, { A: 0, B: 0, [added]: 1 });

    const childId = receipts[0]!.childRun.id;
    await act(async () => panel!.unmount());
    panel = undefined;
    await server.stop();
    server = await startHelper(root);

    const child = (await client.request(`/api/evolve/runs?sessionId=${sessionId}`) as EvolveRun[])
      .find((item) => item.id === childId);
    assert.ok(child);
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={child}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]),
      "continue button after restart",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 3, "restart continue receipt");
    const after = receipts[2]!;
    const added2 = after.recomputed[0]!;
    assert.deepEqual(after.reused.slice().sort(), ["A", "B", added].sort());
    assert.deepEqual(after.executionCounts, { A: 0, B: 0, [added]: 0, [added2]: 1 });
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});
