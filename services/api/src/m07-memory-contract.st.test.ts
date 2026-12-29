// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * E2E-M07-20 (capability-gated): memory route contract with the real
 * memory-graph sidecar on its local backend and the real HTTP API.
 *
 * Covers input validation (400), delete whitelist/scope/unknown/disabled
 * responses (400/404/409), sidecar unreachable/unauthorized 502 codes without
 * leaking the internal token, and that one deleted Evidence leaves other nodes
 * readable. The test owns its sidecar dataDir, API dataDir and token; both are
 * removed in finally.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"],
});
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { apiFixture } from "./http.fixture.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonOverride = process.env.SCIENCE_AGENT_MEMORY_GRAPH_PYTHON;

type Sidecar = { child: ChildProcess; origin: string; closed: boolean; log: string };

async function startSidecar(dataDir: string, token: string): Promise<Sidecar> {
  const args = ["-m", "uvicorn", "sciencediscovery_memory_graph.server:app", "--host", "127.0.0.1", "--port", "0"];
  const command = pythonOverride ? pythonOverride : "uv";
  const fullArgs = pythonOverride ? args : ["run", "--frozen", "--project", "services/memory-graph", "--extra", "test", "python", ...args];
  const child = spawn(command, fullArgs, {
    cwd: repoRoot,
    env: {
      ...process.env,
      PYTHONPATH: join(repoRoot, "services/memory-graph/src"),
      SCIENCE_AGENT_MEMORY_GRAPH_BACKEND: "local",
      SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR: dataDir,
      SCIENCE_AGENT_MEMORY_GRAPH_ENABLED: "1",
      SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: token,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state: Sidecar = { child, origin: "", closed: false, log: "" };
  child.on("close", () => { state.closed = true; });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      state.log = (state.log + chunk).slice(-20_000);
      state.origin ||= /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(state.log)?.[1] ?? "";
    });
  }
  const deadline = Date.now() + 60_000;
  while (!state.origin) {
    if (state.closed) throw new Error(`memory-graph sidecar exited before listening\n${state.log.slice(-2_000)}`);
    if (Date.now() > deadline) throw new Error(`memory-graph sidecar startup timed out\n${state.log.slice(-2_000)}`);
    await new Promise((done) => setTimeout(done, 50));
  }
  return state;
}

async function stopSidecar(state: Sidecar | undefined): Promise<void> {
  if (!state || state.closed) return;
  state.child.kill("SIGTERM");
  const deadline = Date.now() + 10_000;
  while (!state.closed && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
  if (!state.closed) {
    state.child.kill("SIGKILL");
    await new Promise((done) => state.child.once("close", done));
  }
}

async function sidecarCall(origin: string, token: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${origin}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined
      ? { authorization: `Bearer ${token}` }
      : { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, text: await response.text() };
}

async function sidecarJson<T>(origin: string, token: string, path: string, body?: unknown): Promise<T> {
  const response = await sidecarCall(origin, token, path, body);
  assert.equal(response.status, 200, `${path}: ${response.status} ${response.text}`);
  return JSON.parse(response.text) as T;
}

type ProjectCreated = { id: string; firstSession: { id: string } };

async function seedGraph(origin: string, token: string, sessionId: string, fileId: string) {
  await sidecarJson(origin, token, "/observe/session-first-message", {
    session_id: sessionId,
    goal_id: `goal:session:${sessionId}`,
    core_objective: "M07 memory contract",
    domain: "Biology",
    topic_scope: [],
    created_at: new Date().toISOString(),
  });
  await sidecarJson(origin, token, "/observe/upload-file", {
    session_id: sessionId,
    file_id: fileId,
    name: "paper.pdf",
    path: "paper.pdf",
    media_type: "application/pdf",
    size: 1234,
    content_hash: randomUUID().replaceAll("-", ""),
    created_at: new Date().toISOString(),
  });
  const first = await sidecarJson<{ status: string; evidence_id: string }>(origin, token, "/persist/evidence", {
    content: "Evidence A about the contract",
    locator: "abstract",
    evidence_type: "QUOTE",
    confidence: "HIGH",
    strength: "MODERATE",
    session_id: sessionId,
    source_file_id: fileId,
  });
  const second = await sidecarJson<{ status: string; evidence_id: string }>(origin, token, "/persist/evidence", {
    content: "Evidence B about the contract",
    locator: "results",
    evidence_type: "QUOTE",
    confidence: "MODERATE",
    strength: "MODERATE",
    session_id: sessionId,
    source_file_id: fileId,
  });
  const claim = await sidecarJson<{ status: string; claim_id: string }>(origin, token, "/persist/claim", {
    content: "Claim about Evidence A",
    claim_type: "STATISTICAL",
    confidence: "HIGH",
    locator: "abstract",
    cites_evidence_aliases: { ev1: first.evidence_id },
    session_id: sessionId,
  });
  return { evidenceA: first.evidence_id, evidenceB: second.evidence_id, claimId: claim.claim_id };
}

test("E2E-M07-20 validation, delete scope and sidecar failures on the memory routes", { timeout: 120_000 }, async context => {
  const root = await mkdtemp(join(tmpdir(), "sd-m07-memory-"));
  const token = randomUUID();
  const wrongToken = `wrong-${randomUUID()}`;
  let sidecar: Sidecar | undefined;
  try {
    sidecar = await startSidecar(join(root, "graph"), token);
    const api = await apiFixture(context, {
      memoryGraph: { url: sidecar.origin, internalToken: token },
    });
    const created = await api.json("/api/projects", { name: "m07 memory contract" }, "POST");
    assert.equal(created.status, 201, await created.clone().text());
    const project = await created.json() as ProjectCreated;
    const sessionId = project.firstSession.id;
    const otherSession = `session-${randomUUID()}`;
    const fileId = `file-${randomUUID()}`;
    const seeded = await seedGraph(sidecar.origin, token, sessionId, fileId);

    // Input validation: empty lists / ids are 400.
    const noTypes = await api.json("/api/memory/query/by-node-type", { node_types: [] }, "POST");
    assert.equal(noTypes.status, 400);
    const noNode = await api.json("/api/memory/query/chain", { node_id: "", kind: "viewSourcePaper" }, "POST");
    assert.equal(noNode.status, 400);
    const emptyDelete = await api.json("/api/memory/delete/node", { node_id: "", node_type: "Evidence" }, "POST");
    assert.equal(emptyDelete.status, 400);
    const badSession = await api.json("/api/memory/delete/node", {
      node_id: seeded.evidenceA, node_type: "Evidence", session_id: "",
    }, "POST");
    assert.equal(badSession.status, 400);

    // Whitelist and unknown/wrong-scope deletes refuse without deleting.
    const claimDelete = await api.json("/api/memory/delete/node", {
      node_id: seeded.claimId, node_type: "Claim", session_id: sessionId,
    }, "POST");
    assert.equal(claimDelete.status, 400);
    assert.equal((await claimDelete.json() as { code?: string }).code, "node_type_not_deletable");
    const unknownNode = await api.json("/api/memory/delete/node", {
      node_id: "no-such-evidence", node_type: "Evidence", session_id: sessionId,
    }, "POST");
    assert.equal(unknownNode.status, 404);
    assert.equal((await unknownNode.json() as { code?: string }).code, "node_not_found");
    const wrongScope = await api.json("/api/memory/delete/node", {
      node_id: seeded.evidenceA, node_type: "Evidence", session_id: otherSession,
    }, "POST");
    assert.equal(wrongScope.status, 404);
    assert.equal((await wrongScope.json() as { code?: string }).code, "node_not_found");
    const stillThere = await api.json("/api/memory/query/by-node-type", {
      node_types: ["Evidence"], session_id: sessionId,
    }, "POST");
    assert.equal(stillThere.status, 200);
    const stillBody = await stillThere.json() as { hits: Array<{ id: string }> };
    assert.ok(stillBody.hits.some((hit) => hit.id === seeded.evidenceA));
    assert.ok(stillBody.hits.some((hit) => hit.id === seeded.evidenceB));

    // Disabled switch: reads degrade with a reason, deletes refuse with 409.
    const disabled = await api.json("/api/memory/settings", { enabled: false });
    assert.equal(disabled.status, 200);
    const readDisabled = await api.json("/api/memory/query/by-node-type", { node_types: ["Evidence"], session_id: sessionId }, "POST");
    assert.equal(readDisabled.status, 200);
    assert.equal((await readDisabled.json() as { reason?: string }).reason, "memory_graph_disabled");
    const deleteDisabled = await api.json("/api/memory/delete/node", {
      node_id: seeded.evidenceA, node_type: "Evidence", session_id: sessionId,
    }, "POST");
    assert.equal(deleteDisabled.status, 409);
    assert.equal((await deleteDisabled.json() as { code?: string }).code, "memory_graph_disabled");
    const enabled = await api.json("/api/memory/settings", { enabled: true });
    assert.equal(enabled.status, 200);

    // Correct delete removes only the requested Evidence and keeps the rest.
    const deleted = await api.json("/api/memory/delete/node", {
      node_id: seeded.evidenceA, node_type: "Evidence", session_id: sessionId,
    }, "POST");
    assert.equal(deleted.status, 200);
    const after = await api.json("/api/memory/query/by-node-type", { node_types: ["Evidence"], session_id: sessionId }, "POST");
    const afterBody = await after.json() as { hits: Array<{ id: string }> };
    assert.ok(!afterBody.hits.some((hit) => hit.id === seeded.evidenceA));
    assert.ok(afterBody.hits.some((hit) => hit.id === seeded.evidenceB));
    const claims = await api.json("/api/memory/query/by-node-type", { node_types: ["Claim"], session_id: sessionId }, "POST");
    const claimBody = await claims.json() as { hits: Array<{ id: string }> };
    assert.ok(claimBody.hits.some((hit) => hit.id === seeded.claimId));
    const files = await api.json("/api/memory/query/by-node-type", { node_types: ["SourceFile"], session_id: sessionId }, "POST");
    const fileBody = await files.json() as { hits: Array<{ id: string }> };
    assert.ok(fileBody.hits.length >= 1);

    // A wrong internal token degrades reads and answers 502 on delete without
    // echoing the token or the node's secret.
    const badApi = await apiFixture(context, {
      memoryGraph: { url: sidecar.origin, internalToken: wrongToken },
    });
    const authRead = await badApi.json("/api/memory/query/by-node-type", { node_types: ["Evidence"], session_id: sessionId }, "POST");
    assert.equal(authRead.status, 200);
    const authReadText = await authRead.clone().text();
    assert.equal(authReadText.includes(wrongToken), false);
    assert.equal(authReadText.includes(token), false);
    assert.equal((JSON.parse(authReadText) as { reason?: string }).reason, "memory_graph_unauthorized");
    const authDelete = await badApi.json("/api/memory/delete/node", {
      node_id: seeded.evidenceB, node_type: "Evidence", session_id: sessionId,
    }, "POST");
    assert.equal(authDelete.status, 502);
    const authDeleteText = await authDelete.clone().text();
    assert.equal(authDeleteText.includes(wrongToken), false);
    assert.equal(authDeleteText.includes(token), false);
    assert.equal((JSON.parse(authDeleteText) as { code?: string }).code, "memory_graph_unauthorized");

    // Unreachable sidecar: read degrades, delete is 502 unreachable.
    const deadApi = await apiFixture(context, {
      memoryGraph: { url: "http://127.0.0.1:1", internalToken: token },
    });
    const deadRead = await deadApi.json("/api/memory/query/by-node-type", { node_types: ["Evidence"], session_id: sessionId }, "POST");
    assert.equal(deadRead.status, 200);
    assert.equal((await deadRead.json() as { reason?: string }).reason, "memory_graph_unreachable");
    const deadDelete = await deadApi.json("/api/memory/delete/node", {
      node_id: seeded.evidenceB, node_type: "Evidence", session_id: sessionId,
    }, "POST");
    assert.equal(deadDelete.status, 502);
    const deadBody = await deadDelete.json() as { code?: string };
    assert.equal(deadBody.code, "memory_graph_unreachable");

    // Recovery: the healthy API still reads B after the failed deletes.
    const finalRead = await api.json("/api/memory/query/by-node-type", { node_types: ["Evidence"], session_id: sessionId }, "POST");
    const finalBody = await finalRead.json() as { hits: Array<{ id: string }> };
    assert.ok(finalBody.hits.some((hit) => hit.id === seeded.evidenceB));
  } finally {
    await stopSidecar(sidecar);
    await rm(root, { recursive: true, force: true });
  }
});
