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
 * V01: the desktop continue panel drives a separate API process.
 *
 * Synthetic diagnostic strings go through export, a writable copy, a rejected
 * item and a process restart. The same request then fills only the failed item.
 * Native sequence and structure channels stay unverified.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 50)); });
  }
  throw new Error(`timed out waiting for ${label}`);
}

function childEnv(python: string | undefined): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (python === undefined) delete env.SCIENCEDISCOVERY_EVOLVE_PYTHON;
  else env.SCIENCEDISCOVERY_EVOLVE_PYTHON = python;
  return env;
}

async function startHelper(root: string, python: string | undefined): Promise<{ origin: string; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["--import", "tsx", helper, "start", root, "diagnostic"], {
    env: childEnv(python),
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

async function readLog(root: string): Promise<string[]> {
  try {
    const text = (await readFile(resolve(root, "diagnostic-items.log"), "utf8")).trim();
    return text ? text.split("\n") : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

test("desktop continue drives an independent diagnostic process across copy and restart", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-diagnostic-"));
  let server = await startHelper(root, undefined);
  const receipts: Array<{ executionCounts: Record<string, number>; childRun: { id: string } }> = [];
  const attempts: Array<{
    request: { requestId: string; commitId: string };
    code: number;
    child?: string;
    status?: string;
    reason?: string;
  }> = [];
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(20_000),
        headers: {
          authorization: "Bearer test-token",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await response.text();
      if (path.endsWith("/continue") && init.body) {
        const requestBody = JSON.parse(String(init.body)) as { requestId: string; commitId: string };
        let intent: { childRunId?: string; status?: string; reason?: string } = {};
        try {
          intent = JSON.parse(await readFile(resolve(root, "evolution", "continue-requests", `${requestBody.requestId}.intent.json`), "utf8")) as typeof intent;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        attempts.push({ request: requestBody, code: response.status, child: intent.childRunId, status: intent.status, reason: intent.reason });
      }
      assert.equal(response.ok, true, `${path}: ${response.status} ${text}`);
      const body = text ? JSON.parse(text) : undefined;
      if (path.endsWith("/continue") && init.body) receipts.push(body);
      return body;
    },
  };
  let panel: ReactTestRenderer | undefined;
  try {
    const source = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-diagnostic-source" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-diagnostic", root, source.firstSession.id, source.id,
    ], { env: childEnv(undefined) });
    const sourceRunId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const sourceRun = (await client.request(`/api/evolve/runs?sessionId=${source.firstSession.id}`) as EvolveRun[])
      .find((run) => run.id === sourceRunId);
    assert.ok(sourceRun);
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={sourceRun}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]),
      "source continue button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 1, "n3 receipt");
    assert.equal(receipts[0]!.executionCounts.A, 0);
    assert.equal(receipts[0]!.executionCounts.B, 0);
    assert.equal(receipts[0]!.executionCounts.n3, 1);
    assert.deepEqual(await readLog(root), ["n3"]);
    await act(async () => panel!.unmount());
    panel = undefined;

    const exported = await fetch(
      `${server.origin}/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
      { headers: { authorization: "Bearer test-token" } },
    );
    assert.equal(exported.ok, true, await exported.clone().text());
    const target = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-diagnostic-target" }),
    }) as { id: string; firstSession: { id: string } };
    const imported = await fetch(
      `${server.origin}/api/projects/${target.id}/research-package/import?sessionId=${target.firstSession.id}`,
      { method: "POST", headers: { authorization: "Bearer test-token" }, body: Buffer.from(await exported.arrayBuffer()) },
    );
    assert.equal(imported.ok, true, await imported.text());
    const started = await client.request(`/api/sessions/${target.firstSession.id}/research-continuations`, {
      method: "POST",
      body: JSON.stringify({ requestId: "v01-desktop-diagnostic-copy" }),
    }) as { id: string };
    let copied: { state: string; error?: string; entrySessionId?: string } | undefined;
    for (let attempt = 0; attempt < 40 && copied?.state !== "ready"; attempt += 1) {
      copied = await client.request(
        `/api/sessions/${target.firstSession.id}/research-continuations/${started.id}`,
      ) as { state: string; error?: string; entrySessionId?: string };
      if (copied.state === "failed") break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    assert.equal(copied?.state, "ready", copied?.error);
    const copySessionId = copied!.entrySessionId!;
    const copyRuns = await client.request(`/api/evolve/runs?sessionId=${copySessionId}`) as EvolveRun[];
    let copyParent: EvolveRun | undefined;
    for (const run of copyRuns) {
      const plan = await client.request(`/api/evolve/runs/${run.id}/round`) as {
        canContinue: boolean;
        lastRound: { items: Array<{ itemId: string }> } | null;
        nextItems: Array<{ itemId: string }> | null;
      };
      if (plan.canContinue && plan.lastRound?.items.some((item) => item.itemId === "n3")
        && plan.nextItems?.some((item) => item.itemId === "n4")) {
        copyParent = run;
      }
    }
    assert.ok(copyParent, "writable copy did not keep the n3 round");
    await server.stop();

    const emitPath = resolve(root, "emit.py");
    await writeFile(
      emitPath,
      "#!/usr/bin/env python3\nimport sys\nsys.stdin.buffer.read()\nsys.stdout.buffer.write(bytes([65,255,66]))\n",
      { mode: 0o700 },
    );
    server = await startHelper(root, emitPath);
    let rejected = "";
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { rejected = message; }}
        onRunChanged={() => {}}
        run={copyParent!}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]),
      "copy continue button",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(
      () => rejected.length > 0 || Boolean(panel?.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.retry)[0]),
      "rejected n4",
    );
    assert.deepEqual(await readLog(root), ["n3"]);
    await act(async () => panel!.unmount());
    panel = undefined;
    await server.stop();

    server = await startHelper(root, undefined);
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={copyParent!}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]),
      "continue button after process restart",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => receipts.length === 2, "n4 receipt");
    assert.equal(attempts.length, 3);
    assert.equal(attempts[1]!.code, 409);
    assert.equal(attempts[1]!.status, "failed");
    assert.match(attempts[1]!.reason ?? "", /not ordinary text/);
    assert.deepEqual(attempts[1]!.request, attempts[2]!.request);
    assert.equal(attempts[1]!.child, receipts[1]!.childRun.id);
    assert.equal(receipts[1]!.executionCounts.A, 0);
    assert.equal(receipts[1]!.executionCounts.B, 0);
    assert.equal(receipts[1]!.executionCounts.n3, 0);
    assert.equal(receipts[1]!.executionCounts.n4, 1);
    assert.deepEqual(await readLog(root), ["n3", "n4"]);
    const history = await client.request(`/api/sessions/${copySessionId}/research-history`) as { nativeVerified: boolean };
    assert.equal(history.nativeVerified, false);
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});

test("a panel mounted before the first round can continue after that round completes", async () => {
  setLanguage("zh-CN");
  const root = await mkdtemp(resolve(tmpdir(), "v01-desktop-early-panel-"));
  const server = await startHelper(root, undefined);
  const posts: Array<{ commitId: string; requestId: string }> = [];
  let continued: { executionCounts: Record<string, number> } | undefined;
  const client = {
    request: async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${server.origin}${path}`, {
        ...init,
        signal: AbortSignal.timeout(20_000),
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
        posts.push(JSON.parse(String(init.body)) as { commitId: string; requestId: string });
        continued = body as { executionCounts: Record<string, number> };
      }
      return body;
    },
  };
  let panel: ReactTestRenderer | undefined;
  try {
    const source = await client.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "v01-desktop-early-panel" }),
    }) as { id: string; firstSession: { id: string } };
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-pending", root, source.firstSession.id, source.id,
    ], { env: childEnv(undefined) });
    const runId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const pending = (await client.request(`/api/evolve/runs?sessionId=${source.firstSession.id}`) as EvolveRun[])
      .find((run) => run.id === runId);
    assert.ok(pending);
    const before = await client.request(`/api/evolve/runs/${runId}/round`) as {
      canContinue: boolean;
      lastRound: { commitId: string } | null;
    };
    assert.equal(before.canContinue, false);
    assert.equal(before.lastRound, null);
    await act(async () => {
      panel = create(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={pending}
      />);
    });
    await waitFor(
      () => JSON.stringify(panel!.toJSON()).includes(TEXT.evolve.continueRound.noRound)
        || panel!.root.findAll((node) => node.props.className === "evolve-continue-reason").length > 0,
      "panel before the first round",
    );
    assert.equal(panel.root.findAll((node) =>
      node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue).length, 0);

    await runFile(process.execPath, ["--import", "tsx", helper, "complete-diagnostic", root, runId], { env: childEnv(undefined) });
    const finished = (await client.request(`/api/evolve/runs?sessionId=${source.firstSession.id}`) as EvolveRun[])
      .find((run) => run.id === runId);
    assert.ok(finished);
    assert.notEqual(finished.lastSeq, pending.lastSeq);
    const after = await client.request(`/api/evolve/runs/${runId}/round`) as {
      canContinue: boolean;
      lastRound: { commitId: string; engineRound: number } | null;
      nextItems: Array<{ itemId: string }>;
    };
    assert.equal(after.canContinue, true);
    assert.equal(after.lastRound?.commitId, "c1");
    assert.equal(after.nextItems.some((item) => item.itemId === "n3"), true);
    await act(async () => {
      panel!.update(<EvolveContinuePanel
        client={client as never}
        onError={(message) => { throw new Error(message); }}
        onRunChanged={() => {}}
        run={finished}
      />);
    });
    await waitFor(
      () => Boolean(panel?.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]),
      "continue button after the first round",
    );
    await act(async () => {
      panel!.root.findAll((node) =>
        node.type === "button" && node.props.children === TEXT.evolve.continueRound.continue)[0]!.props.onClick();
    });
    await waitFor(() => posts.length === 1, "continue after the first round");
    assert.equal(posts[0]!.commitId, "c1");
    assert.deepEqual(continued?.executionCounts, { A: 0, B: 0, n3: 1 });
    assert.deepEqual(await readLog(root), ["n3"]);
    const child = (await client.request(`/api/evolve/runs?sessionId=${source.firstSession.id}`) as EvolveRun[])
      .find((run) => run.resumedFromRunId === runId);
    assert.ok(child);
  } finally {
    if (panel) await act(async () => panel!.unmount());
    await server.stop();
    await rm(root, { force: true, recursive: true });
  }
});
