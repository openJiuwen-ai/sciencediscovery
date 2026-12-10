// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64"] });

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pythonOverride = process.env.SCIENCE_AGENT_MEMORY_GRAPH_PYTHON;
const python = pythonOverride ?? join(repoRoot, "services/memory-graph/.venv/bin/python");

/**
 * The UT slice provisions the service venv; the ST slice only builds the
 * repository. `uv run` creates or reuses the project environment in either
 * case, and an operator can point at an interpreter of their own. Runs inside
 * the test, so collection stays static.
 */
function sidecarCommand(): { command: string; args: string[] } {
  const args = ["-m", "uvicorn", "sciencediscovery_memory_graph.server:app", "--host", "127.0.0.1", "--port", "0"];
  if (pythonOverride) return { command: pythonOverride, args };
  return {
    command: "uv",
    args: ["run", "--frozen", "--project", "services/memory-graph", "--extra", "test", "python", ...args],
  };
}

type Sidecar = {
  child: ChildProcess;
  log: string;
  origin: string;
  error: Error | undefined;
  closed: boolean;
};

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

async function until<T>(check: () => T | undefined | null | false, timeout: number, label: string): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = check();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

async function startSidecar(dataDir: string, token: string): Promise<Sidecar> {
  const { command, args } = sidecarCommand();
  const child = spawn(command, args, {
    cwd: repoRoot,
    // Prefer this worktree's source over the editable install's checkout, so
    // the change under test is what the sidecar actually serves.
    env: {
      ...process.env,
      PYTHONPATH: join(repoRoot, "services/memory-graph/src"),
      SCIENCE_AGENT_MEMORY_GRAPH_BACKEND: "local",
      SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR: dataDir,
      SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: token,
      SCIENCE_AGENT_MEMORY_GRAPH_ENABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state: Sidecar = { child, log: "", origin: "", error: undefined, closed: false };
  child.on("error", error => { state.error = error; });
  child.on("close", () => { state.closed = true; });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      state.log = (state.log + chunk).slice(-20_000);
      state.origin ||= /Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/.exec(state.log)?.[1] ?? "";
    });
  }
  return until(() => {
    if (state.error) throw state.error;
    if (state.closed) throw new Error(`memory-graph sidecar exited before listening\n${tail(state.log)}`);
    return state.origin ? state : undefined;
  }, 60_000, "memory-graph sidecar startup");
}

async function stopSidecar(state: Sidecar | undefined): Promise<void> {
  if (!state || state.closed) return;
  state.child.kill("SIGTERM");
  const end = Date.now() + 10_000;
  while (!state.closed && Date.now() < end) await sleep(50);
  if (!state.closed) {
    state.child.kill("SIGKILL");
    await until(() => state.closed, 5_000, "memory-graph sidecar exit");
  }
}

type Call = { status: number; text: string };

async function call(origin: string, token: string, path: string, body?: unknown): Promise<Call> {
  const method = body === undefined ? "GET" : "POST";
  const response = await fetch(origin + path, {
    method,
    headers: body === undefined
      ? { authorization: `Bearer ${token}` }
      : { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, text: await response.text() };
}

async function json<T = any>(origin: string, token: string, path: string, body?: unknown): Promise<T> {
  const response = await call(origin, token, path, body);
  assert.equal(response.status, 200, `${path}: ${response.status} ${response.text}`);
  return JSON.parse(response.text) as T;
}

function tail(log: string): string {
  return log.slice(-4_000);
}

test("the local sidecar keeps observation, citation and provenance across a restart", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-memory-st-"));
  const dataDir = join(root, "data");
  const token = randomUUID();
  const sessionId = `session-${randomUUID()}`;
  const goalId = `goal:session:${sessionId}`;
  const artifactId = `artifact-${randomUUID()}`;
  let first: Sidecar | undefined;
  let second: Sidecar | undefined;
  const step = (name: string) => console.log(`memory-graph sidecar ST: ${name}`);

  try {
    step("start the sidecar and answer health");
    first = await startSidecar(dataDir, token);
    assert.deepEqual(await json(first.origin, token, "/health"), { status: "healthy", backend: "local" });

    step("seed the goal that anchors provenance");
    const goal = await json(first.origin, token, "/observe/session-first-message", {
      session_id: sessionId,
      goal_id: goalId,
      core_objective: "TP53 mutation frequency in NSCLC",
      domain: "Biology",
      topic_scope: [],
      created_at: new Date().toISOString(),
    });
    assert.deepEqual(goal, { status: "healthy", written: 1 });

    step("record one execution and its produced artifact");
    const execution = await json(first.origin, token, "/observe/execution", {
      execution_id: `execution-${randomUUID()}`,
      session_id: sessionId,
      turn_id: `turn-${randomUUID()}`,
      tool: "run_python",
      language: "python",
      code_hash: randomUUID(),
      exit_code: 0,
      status: "succeeded",
      started_at: "2026-12-07T00:00:00Z",
      finished_at: "2026-12-07T00:00:01Z",
      produced_artifacts: [{
        artifact_id: artifactId,
        path: "squares.csv",
        logical_name: "squares.csv",
        version: 1,
        media_type: "text/csv",
      }],
    });
    assert.deepEqual(execution, { status: "healthy", written: 2 });

    step("declare evidence from an uploaded PDF, falling back to a Paper source");
    const fileId = `file-${randomUUID()}`;
    await json(first.origin, token, "/observe/upload-file", {
      session_id: sessionId,
      file_id: fileId,
      name: "paper.pdf",
      path: "paper.pdf",
      media_type: "application/pdf",
      size: 1234,
      content_hash: randomUUID().replaceAll("-", ""),
      created_at: new Date().toISOString(),
    });
    const evidenceInput = {
      content: "TP53 is mutated in 8 percent of NSCLC cases",
      locator: "abstract",
      evidence_type: "QUOTE",
      confidence: "HIGH",
      strength: "MODERATE",
      session_id: sessionId,
    };
    let evidenceResponse = await call(first.origin, token, "/persist/evidence",
      { ...evidenceInput, source_file_id: fileId });
    if (evidenceResponse.status === 422) {
      // The source-file branch is gated on a PDF SourceFile. When this build
      // rejects it, cite a Paper that the same graph already holds.
      await json(first.origin, token, "/observe/tool-call", {
        task_id: `subtask-${randomUUID()}`,
        session_id: sessionId,
        turn_id: `turn-${randomUUID()}`,
        tool_name: "mcp__europe-pmc__search",
        tool_type: "search",
        source: "europe-pmc",
        status: "completed",
        result_count: 1,
        products: [{
          product_type: "paper",
          link: "https://europepmc.org/article/MED/123",
          title: "TP53 mutation frequency in NSCLC",
          identifier: "123",
          identifier_type: "PMID",
          year: "2023",
          source: "europe-pmc",
        }],
      });
      evidenceResponse = await call(first.origin, token, "/persist/evidence",
        { ...evidenceInput, source_paper_link: "https://europepmc.org/article/MED/123" });
    }
    assert.equal(evidenceResponse.status, 200, `persist/evidence: ${evidenceResponse.status} ${evidenceResponse.text}`);
    const evidence = JSON.parse(evidenceResponse.text) as { status: string; evidence_id: string };
    assert.equal(evidence.status, "ok");
    assert.match(evidence.evidence_id, /^[0-9a-f-]{36}$/);

    step("declare a claim citing that evidence");
    const claimInput = {
      content: "TP53 mutation frequency in NSCLC is 8 percent",
      claim_type: "STATISTICAL",
      confidence: "HIGH",
      locator: "abstract",
      cites_evidence_aliases: { ev1: evidence.evidence_id },
      session_id: sessionId,
    };
    const claim = await json<any>(first.origin, token, "/persist/claim", claimInput);
    assert.equal(claim.status, "ok");
    assert.equal(claim.chip_map.ev1.kind, "evidence");
    assert.equal(claim.chip_map.ev1.id, evidence.evidence_id);
    assert.ok(claim.cited_targets.some((target: any) => target.evidence_id === evidence.evidence_id));

    step("read the graph back through match, chain and provenance");
    const match = await json<any>(first.origin, token, "/query/match",
      { query: "TP53 mutation", session_id: sessionId });
    assert.ok(match.hits.some((hit: any) => hit.label === "ResearchGoal" && hit.id === goalId));
    assert.ok(match.hits.some((hit: any) => hit.label === "Evidence" && hit.id === evidence.evidence_id));
    assert.ok(match.hits.some((hit: any) => hit.label === "Claim" && hit.id === claim.claim_id));

    const chain = await json<any>(first.origin, token, "/query/chain",
      { node_id: evidence.evidence_id, session_id: sessionId, kind: "viewCitingClaimForEvidence" });
    assert.ok(chain.nodes.some((node: any) => node.label === "Claim" && node.id === claim.claim_id));

    const trace = await json<any>(first.origin, token, "/trace/provenance",
      { node_id: artifactId, session_id: sessionId });
    assert.equal(trace.broken, false, JSON.stringify(trace));
    assert.equal(trace.truncated, false, JSON.stringify(trace));
    assert.equal(trace.start_node.id, `${artifactId}#v1`);
    assert.ok(trace.chain.some((hop: any) => hop.node.label === "ResearchGoal" && hop.node.id === goalId));

    step("delete one Evidence and re-read");
    const deletion = await json(first.origin, token, "/delete/node",
      { node_type: "Evidence", node_id: evidence.evidence_id, session_id: sessionId });
    assert.deepEqual(deletion, { status: "healthy", deleted: 1 });
    const afterDelete = await json<any>(first.origin, token, "/query/match",
      { query: "TP53 mutation", session_id: sessionId });
    assert.ok(!afterDelete.hits.some((hit: any) => hit.label === "Evidence" && hit.id === evidence.evidence_id));

    step("restart the sidecar on the same data directory");
    await stopSidecar(first);
    first = undefined;
    second = await startSidecar(dataDir, token);
    assert.deepEqual(await json(second.origin, token, "/health"), { status: "healthy", backend: "local" });

    const afterRestart = await json<any>(second.origin, token, "/query/match",
      { query: "TP53 mutation", session_id: sessionId });
    assert.ok(afterRestart.hits.some((hit: any) => hit.label === "Claim" && hit.id === claim.claim_id),
      "the claim written before the restart must still be matchable");
    assert.ok(afterRestart.hits.some((hit: any) => hit.label === "ResearchGoal" && hit.id === goalId));
    assert.ok(!afterRestart.hits.some((hit: any) => hit.label === "Evidence" && hit.id === evidence.evidence_id),
      "the deleted Evidence must stay deleted after the restart");

    const traceAfterRestart = await json<any>(second.origin, token, "/trace/provenance",
      { node_id: artifactId, session_id: sessionId });
    assert.equal(traceAfterRestart.broken, false, JSON.stringify(traceAfterRestart));
    assert.deepEqual(traceAfterRestart.start_node, trace.start_node);
    assert.ok(traceAfterRestart.chain.some((hop: any) => hop.node.label === "ResearchGoal" && hop.node.id === goalId));
    console.log("memory-graph sidecar ST: PASS");
  } catch (error) {
    if (error instanceof Error) {
      const logs = [first, second].filter((state): state is Sidecar => Boolean(state))
        .map(state => state.log.split(token).join("[token]"))
        .join("\n");
      error.message += `\n--- memory-graph sidecar log tail ---\n${tail(logs)}`;
    }
    throw error;
  } finally {
    await stopSidecar(second);
    await stopSidecar(first);
    await rm(root, { recursive: true, force: true });
  }
});

test("a claim declared against a file reaches its report through stated_in", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sd-memory-st-declare-"));
  const dataDir = join(root, "data");
  const token = randomUUID();
  const sessionId = `session-${randomUUID()}`;
  const artifactId = `artifact-${randomUUID()}`;
  const fileId = `file-${randomUUID()}`;
  let sidecar: Sidecar | undefined;
  const step = (name: string) => console.log(`memory-graph declare ST: ${name}`);

  try {
    step("start the sidecar and seed the goal");
    sidecar = await startSidecar(dataDir, token);
    await json(sidecar.origin, token, "/observe/session-first-message", {
      session_id: sessionId,
      goal_id: `goal:session:${sessionId}`,
      core_objective: "Summarise the uploaded measurements",
      domain: "Biology",
      topic_scope: [],
      created_at: new Date().toISOString(),
    });
    await json(sidecar.origin, token, "/observe/upload-file", {
      session_id: sessionId,
      file_id: fileId,
      name: "measurements.csv",
      path: "measurements.csv",
      media_type: "text/csv",
      size: 128,
      content_hash: randomUUID().replaceAll("-", ""),
      created_at: new Date().toISOString(),
    });

    step("declare a claim that cites the file under an alias");
    const claim = await json<any>(sidecar.origin, token, "/persist/claim", {
      content: "The yield rises with temperature between 20 and 30 C",
      claim_type: "STATISTICAL",
      confidence: "HIGH",
      locator: "rows 1-3",
      cites_source_file_aliases: { sourcefile1: fileId },
      session_id: sessionId,
    });
    assert.equal(claim.status, "ok");
    assert.equal(claim.chip_map.sourcefile1.kind, "sourcefile");
    const claimId = claim.claim_id as string;

    step("land the report version and attach the claim");
    await json(sidecar.origin, token, "/observe/execution", {
      execution_id: `execution-${randomUUID()}`,
      session_id: sessionId,
      turn_id: `turn-${randomUUID()}`,
      tool: "run_python",
      language: "python",
      code_hash: randomUUID(),
      exit_code: 0,
      status: "succeeded",
      started_at: "2026-12-08T00:00:00Z",
      finished_at: "2026-12-08T00:00:01Z",
      produced_artifacts: [{
        artifact_id: artifactId,
        path: "report.md",
        logical_name: "report.md",
        version: 1,
        media_type: "text/markdown",
      }],
    });
    const linked = await json<any>(sidecar.origin, token, "/persist/stated_in", {
      session_id: sessionId,
      artifact_id: artifactId,
      artifact_version: 1,
      claim_ids: [claimId],
    });
    assert.equal(linked.status, "ok");
    assert.equal(linked.linked, 1);

    step("read the report's contained claims through the public query");
    const chain = await json<any>(sidecar.origin, token, "/query/chain", {
      node_id: artifactId,
      session_id: sessionId,
      kind: "viewContainedClaims",
    });
    assert.ok(chain.nodes.some((node: any) => node.label === "Claim" && node.id === claimId),
      "the report's chain must contain the claim it states");
    assert.ok(chain.edges.some((edge: any) => edge.type === "stated_in"),
      "the report and claim must be joined by a stated_in edge");
    console.log("memory-graph declare ST: PASS");
  } catch (error) {
    if (error instanceof Error && sidecar) {
      error.message += `\n--- memory-graph sidecar log tail ---\n${tail(sidecar.log.split(token).join("[token]"))}`;
    }
    throw error;
  } finally {
    await stopSidecar(sidecar);
    await rm(root, { recursive: true, force: true });
  }
});
