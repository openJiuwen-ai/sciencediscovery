// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock", "isolation:fresh"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve, sep } from "node:path";
import type { TestContext } from "node:test";
import { gunzipSync } from "node:zlib";

import { NativeWebProviderClient } from "@sciencediscovery/data-source";
import type { ModelProfile, Project, PromptManifest, Session, SessionRun, SessionUsageSummary } from "@sciencediscovery/schema";

import { closeApiServer, createApiServer } from "../http/index.js";
import { offlineMcpTransport } from "../mcp/offline-transport.fixture.js";
import type { ServerConfig } from "../bootstrap/config.js";
import { cleanupTempDir } from "../testing/temp-dir.js";

/**
 * Issue #3167 — per-run inference endpoint override.
 *
 * A training harness fans out concurrent rollouts and gives each one its own
 * gateway path (`/sessions/A/v1`, `/sessions/B/v1`) and credential. The
 * override travels on the run request only: it must not be written back to
 * Session settings, the model catalog, or the global default, and it must
 * survive a tool call (the model is asked twice, and every model call of that
 * run has to hit the same override endpoint with the same credential).
 */

type ModelRequest = {
  stream?: boolean;
  tools?: Array<{ function?: { name?: string } }>;
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
}

async function readBody(request: IncomingMessage): Promise<ModelRequest> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(Buffer.from(part));
  return parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) as ModelRequest : {};
}

async function within(promise: Promise<void>, timeoutMs: number, message: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_done, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function respond(
  response: import("node:http").ServerResponse,
  input: ModelRequest,
  message: Record<string, unknown>,
  finish: "stop" | "tool_calls",
): void {
  if (!input.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "override-fixture",
      choices: [{ message, finish_reason: finish }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    return;
  }
  const chunk = (delta: Record<string, unknown>, reason: string | null) => ({
    id: "override-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model: "override-fixture",
    choices: [{ index: 0, delta, finish_reason: reason }],
  });
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify(chunk(message, null))}\n\n`);
  response.write(`data: ${JSON.stringify(chunk({}, finish))}\n\n`);
  response.end("data: [DONE]\n\n");
}

test("two concurrent runs each keep their own inference path and credential for every model call", async (context: TestContext) => {
  const tmp = resolve(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "inference-override-"));
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "native";

  // One provider server, two gateway paths. Everything a run asks the model is
  // recorded against the path it arrived on, so an override leak shows up as
  // a request on the wrong path or with the wrong credential.
  const observations: Array<{ path: string; authorization: string | undefined; model: string; tools: boolean }> = [];
  const provider = createServer(async (request, response) => {
    const input = await readBody(request);
    observations.push({
      path: request.url ?? "",
      authorization: request.headers.authorization,
      model: typeof (input as { model?: string }).model === "string" ? (input as { model: string }).model : "",
      tools: Boolean(input.tools?.length),
    });
    if (!input.tools?.length) {
      // A title or summary call; it does not consume a task turn.
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "override-title",
        choices: [{ message: { role: "assistant", content: "Override fixture" }, finish_reason: "stop" }],
      }));
      return;
    }
    // Every override run turns once, gets a web_search tool call, then answers.
    // A run without an override keeps the session model's endpoint and token,
    // so its answer needs no extra branch here: it lands on the default path
    // with the session credential, which the assertions below treat as the
    // "not overridden" control.
    const token = request.headers.authorization;
    const previous = observations.filter((entry) => entry.authorization === token && entry.tools && entry !== observations[observations.length - 1]).length;
    if (previous === 0) {
      respond(response, input, {
        role: "assistant",
        tool_calls: [{
          index: 0,
          id: "override-search",
          type: "function",
          function: { name: "web_search", arguments: JSON.stringify({ query: "override" }) },
        }],
      }, "tool_calls");
      return;
    }
    respond(response, input, { role: "assistant", content: "done" }, "stop");
  });
  const runner = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.url === "/health"
      ? { npuBroker: { enabled: false }, scientificEnvs: { available: false, enabled: false }, sandbox: { available: false } }
      : {}));
  });

  const webProvider = new NativeWebProviderClient();
  webProvider.invoke = async () => ({ content: JSON.stringify({ results: [] }), durationMs: 1, isError: false });

  let api: Server | undefined;
  context.after(async () => {
    try {
      if (api) await closeApiServer(api);
    } finally {
      await close(provider);
      await close(runner);
      if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
      else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
      assert.ok(root.startsWith(tmp + sep));
      await cleanupTempDir(root, { label: "inference-override dataDir" });
    }
  });

  const providerOrigin = await listen(provider);
  const runnerOrigin = await listen(runner);
  const config: ServerConfig = {
    authToken: "inference-override-token",
    dataDir: root,
    host: "127.0.0.1",
    port: 0,
    gatewayIdleTimeoutMs: 60_000,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent-models.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: runnerOrigin,
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" },
    evolve: { url: "", internalToken: "" },
  };
  api = createApiServer(config, { mcpTransport: offlineMcpTransport, webProvider });
  const origin = await listen(api);

  async function call(path: string, input?: unknown, method = input === undefined ? "GET" : "POST") {
    let response: Response;
    try {
      response = await fetch(origin + path, {
        method,
        headers: { authorization: "Bearer inference-override-token", "content-type": "application/json", "Idempotency-Key": randomUUID() },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new Error(`Fixture HTTP timeout: ${method} ${path}`);
    }
    const text = await response.text();
    return { status: response.status, value: JSON.parse(text) as unknown, text };
  }
  async function ok<T>(path: string, input?: unknown, method?: string, status = input === undefined ? 200 : 201): Promise<T> {
    const result = await call(path, input, method);
    assert.equal(result.status, status, `${path}: ${result.text}`);
    return result.value as T;
  }
  async function waitRun(path: string, id: string, status: SessionRun["status"], timeoutMs = 60_000): Promise<SessionRun> {
    const deadline = Date.now() + timeoutMs;
    let last: SessionRun | undefined;
    while (Date.now() < deadline) {
      last = (await ok<SessionRun[]>(`${path}/runs`)).find((item) => item.id === id);
      if (last?.status === status) return last;
      if (last && ["failed", "cancelled", "completed"].includes(last.status)) {
        throw new Error(`Run ended as ${last.status}: ${last.error ?? ""}`);
      }
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`Timed out waiting for ${status}; latest=${JSON.stringify(last)}`);
  }

  // The session model points at the provider's default path. A run that does
  // not carry an override must still be able to use it.
  const modelBody = {
    name: "Override fixture",
    model: "override-fixture",
    baseUrl: `${providerOrigin}/default/v1`,
  };
  const model = await ok<ModelProfile>("/api/models", { ...modelBody, apiToken: "fixture-token" });
  await ok("/api/settings", { modelId: model.id, enabledConnectorIds: ["web"], semanticReviewEnabled: false }, "PUT", 200);
  const project = await ok<Project>("/api/projects", { name: "Override", settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" } });
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, { title: "Override", approvalMode: "always_allow" });
  const path = `/api/sessions/${session.id}`;

  // Two concurrent rollouts with their own gateway paths and credentials.
  const runA = await ok<SessionRun>(`${path}/runs`, {
    content: "Rollout A.",
    inferenceOverride: { baseUrl: `${providerOrigin}/sessions/A/v1`, model: "model-A", apiToken: "token-A" },
  });
  const runB = await ok<SessionRun>(`${path}/runs`, {
    content: "Rollout B.",
    inferenceOverride: { baseUrl: `${providerOrigin}/sessions/B/v1`, model: "model-B", apiToken: "token-B" },
  });
  const finishedA = await waitRun(path, runA.id, "completed");
  const finishedB = await waitRun(path, runB.id, "completed");
  assert.equal(finishedA.status, "completed", finishedA.error ?? "");
  assert.equal(finishedB.status, "completed", finishedB.error ?? "");

  // The override is run-scoped: it was persisted on the run record, not on the
  // session settings or the model catalog. The credential is NOT on the record:
  // only its presence flag is, so a run read carries no secret.
  assert.deepEqual(finishedA.inferenceOverride, {
    baseUrl: `${providerOrigin}/sessions/A/v1`, model: "model-A", hasApiToken: true,
  });
  assert.deepEqual(finishedB.inferenceOverride, {
    baseUrl: `${providerOrigin}/sessions/B/v1`, model: "model-B", hasApiToken: true,
  });
  // The credential never appears in the run reads: not in the list, not in the
  // single-run read, and not in the stored record file.
  const listed = await ok<SessionRun[]>(`${path}/runs`);
  const listedA = listed.find((item) => item.id === runA.id);
  const listedB = listed.find((item) => item.id === runB.id);
  assert.equal(listedA?.inferenceOverride?.hasApiToken, true);
  assert.equal(listedB?.inferenceOverride?.hasApiToken, true);
  const singleA = await ok<SessionRun>(`${path}/runs/${runA.id}`);
  assert.equal(singleA.inferenceOverride?.hasApiToken, true);
  for (const [label, value] of [["list", JSON.stringify(listed)], ["single", JSON.stringify(singleA)]] as const) {
    assert.equal(value.includes("token-A"), false, `token-A leaked into the ${label} run read`);
    assert.equal(value.includes("token-B"), false, `token-B leaked into the ${label} run read`);
  }
  const runsFile = await readFile(resolve(root, "session-runs", `${session.id}.json`), "utf8");
  assert.equal(runsFile.includes("token-A"), false, "token-A is persisted in plaintext on the run record");
  assert.equal(runsFile.includes("token-B"), false, "token-B is persisted in plaintext on the run record");
  const settingsAfter = await ok<{ effective: { modelId?: string } }>("/api/settings");
  assert.equal(settingsAfter.effective.modelId, model.id);
  const modelsAfter = await ok<ModelProfile[]>("/api/models");
  const savedModel = modelsAfter.find((item) => item.id === model.id);
  assert.equal(savedModel?.baseUrl, `${providerOrigin}/default/v1`);
  assert.equal(savedModel?.model, "override-fixture");

  // Every model call of each run landed on that run's own path with that run's
  // own credential, before and after the tool call.
  const pathSetA = new Set(observations.filter((entry) => entry.authorization === "Bearer token-A").map((entry) => entry.path));
  const pathSetB = new Set(observations.filter((entry) => entry.authorization === "Bearer token-B").map((entry) => entry.path));
  assert.ok(pathSetA.size > 0, "no model call carried token-A");
  assert.ok(pathSetB.size > 0, "no model call carried token-B");
  for (const entry of observations) {
    if (entry.authorization === "Bearer token-A") {
      assert.ok(entry.path.startsWith("/sessions/A/v1/"), `token-A leaked to ${entry.path}`);
    }
    if (entry.authorization === "Bearer token-B") {
      assert.ok(entry.path.startsWith("/sessions/B/v1/"), `token-B leaked to ${entry.path}`);
    }
  }
  // The model name of the override is sent, not the session model's name.
  const namesA = new Set(observations.filter((entry) => entry.authorization === "Bearer token-A").map((entry) => entry.model));
  const namesB = new Set(observations.filter((entry) => entry.authorization === "Bearer token-B").map((entry) => entry.model));
  assert.ok(namesA.has("model-A"), `token-A calls sent ${JSON.stringify([...namesA])}`);
  assert.ok(namesB.has("model-B"), `token-B calls sent ${JSON.stringify([...namesB])}`);
  // The override runs never touched the session model's default path.
  const defaultHitsByOverride = observations.filter((entry) => entry.path.startsWith("/default/")
    && (entry.authorization === "Bearer token-A" || entry.authorization === "Bearer token-B"));
  assert.equal(defaultHitsByOverride.length, 0, "an override run fell back to the session model's path");

  // Provenance records the effective (overridden) model name and endpoint host,
  // never the session model's identity and never the credential.
  const providerHost = new URL(providerOrigin).host;
  const manifests = await ok<PromptManifest[]>(`${path}/prompt-manifests`);
  const manifestA = manifests.find((item) => item.model === "model-A");
  const manifestB = manifests.find((item) => item.model === "model-B");
  assert.ok(manifestA, `no prompt manifest recorded model-A: ${JSON.stringify(manifests.map((item) => item.model))}`);
  assert.equal(manifestA.endpointHost, providerHost, "manifest A did not record the override endpoint host");
  assert.ok(manifestB, `no prompt manifest recorded model-B: ${JSON.stringify(manifests.map((item) => item.model))}`);
  assert.equal(manifestB.endpointHost, providerHost, "manifest B did not record the override endpoint host");
  assert.equal(JSON.stringify(manifests).includes("token-A"), false, "token-A leaked into the prompt manifests");
  assert.equal(JSON.stringify(manifests).includes("token-B"), false, "token-B leaked into the prompt manifests");

  const usage = await ok<SessionUsageSummary>(`${path}/usage`);
  const invokedModels = new Set(usage.invocations.map((item) => item.model));
  assert.ok(invokedModels.has("model-A"), `usage did not attribute model-A: ${JSON.stringify([...invokedModels])}`);
  assert.ok(invokedModels.has("model-B"), `usage did not attribute model-B: ${JSON.stringify([...invokedModels])}`);
  assert.equal(JSON.stringify(usage).includes("token-A"), false, "token-A leaked into the usage records");
  assert.equal(JSON.stringify(usage).includes("token-B"), false, "token-B leaked into the usage records");

  // One run without an override keeps the session model's endpoint.
  const runPlain = await ok<SessionRun>(`${path}/runs`, { content: "Plain." });
  const finishedPlain = await waitRun(path, runPlain.id, "completed");
  assert.equal(finishedPlain.status, "completed", finishedPlain.error ?? "");
  assert.equal(finishedPlain.inferenceOverride, undefined);
  const plainHits = observations.filter((entry) => entry.authorization === "Bearer fixture-token");
  assert.ok(plainHits.length > 0, "the control run never reached the session model");
  for (const entry of plainHits) {
    assert.ok(entry.path.startsWith("/default/v1/"), `the control run leaked to ${entry.path}`);
    assert.equal(entry.model, "override-fixture");
  }

  // A exported research package carries the run records (with the override's
  // baseUrl/model/hasApiToken marker) but never the credential: the archive is
  // a shareable file, so no member may contain the plaintext tokens.
  const previewed = await ok<{ revision: string }>(`/api/projects/${project.id}/research-package/preview?sessionId=${session.id}&level=complete`);
  const exportTask = await ok<{ id: string }>(`/api/projects/${project.id}/research-package/exports`, {
    sessionId: session.id, level: "complete", revision: previewed.revision,
  }, "POST", 202);
  let exportStatus = "";
  const exportDeadline = Date.now() + 60_000;
  while (Date.now() < exportDeadline) {
    const task = await ok<{ status: string; error?: string }>(`/api/projects/${project.id}/research-package/exports/${exportTask.id}`);
    exportStatus = task.status;
    if (!["queued", "running"].includes(exportStatus)) {
      assert.equal(exportStatus, "completed", `the export failed: ${task.error ?? ""}`);
      break;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.equal(exportStatus, "completed", "the export task did not settle");
  const download = await fetch(`${origin}/api/projects/${project.id}/research-package/exports/${exportTask.id}/download`, {
    headers: { authorization: "Bearer inference-override-token" }, signal: AbortSignal.timeout(60_000),
  });
  assert.equal(download.status, 200, "the completed export serves an archive");
  const archive = gunzipSync(Buffer.from(await download.arrayBuffer()));
  const archiveText = archive.toString("latin1");
  assert.equal(archiveText.includes("token-A"), false, "token-A leaked into the exported research package");
  assert.equal(archiveText.includes("token-B"), false, "token-B leaked into the exported research package");
  // The package still describes the override (minus the credential), so the
  // export carries provenance without the secret.
  assert.ok(archiveText.includes(`${providerOrigin}/sessions/A/v1`), "the exported runs lost the override endpoint");
});

test("a malformed inference override fails the enqueue instead of the model call", async (context: TestContext) => {
  const tmp = resolve(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(resolve(tmp, "inference-override-invalid-"));
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  process.env.SCIENCE_AGENT_EXECUTOR = "native";

  const runner = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({}));
  });

  let api: Server | undefined;
  context.after(async () => {
    try {
      if (api) await closeApiServer(api);
    } finally {
      await close(runner);
      if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
      else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
      assert.ok(root.startsWith(tmp + sep));
      await cleanupTempDir(root, { label: "inference-override-invalid dataDir" });
    }
  });

  const runnerOrigin = await listen(runner);
  const config: ServerConfig = {
    authToken: "inference-override-token",
    dataDir: root,
    host: "127.0.0.1",
    port: 0,
    gatewayIdleTimeoutMs: 60_000,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    modelCatalogPath: resolve(root, "absent-models.json"),
    paperPythonPath: resolve(root, "no-python"),
    paperWorkerPath: resolve(root, "no-worker"),
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-token",
    runnerUrl: runnerOrigin,
    sshConfigPath: resolve(root, "ssh-config"),
    staticDir: resolve(root, "no-web"),
    workspaceUpload: { maxFileBytes: 1_000_000, maxRequestBytes: 10_000_000, maxWorkspaceBytes: 10_737_418_240 },
    memoryGraph: { url: "", internalToken: "" },
    evolve: { url: "", internalToken: "" },
  };
  api = createApiServer(config, { mcpTransport: offlineMcpTransport });
  const origin = await listen(api);

  async function call(path: string, input?: unknown, method = input === undefined ? "GET" : "POST") {
    let response: Response;
    try {
      response = await fetch(origin + path, {
        method,
        headers: { authorization: "Bearer inference-override-token", "content-type": "application/json", "Idempotency-Key": randomUUID() },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new Error(`Fixture HTTP timeout: ${method} ${path}`);
    }
    const text = await response.text();
    return { status: response.status, value: JSON.parse(text) as unknown, text };
  }
  async function ok<T>(path: string, input?: unknown, method?: string, status = input === undefined ? 200 : 201): Promise<T> {
    const result = await call(path, input, method);
    assert.equal(result.status, status, `${path}: ${result.text}`);
    return result.value as T;
  }

  const model = await ok<ModelProfile>("/api/models", {
    name: "Override fixture", model: "override-fixture",
    baseUrl: "http://127.0.0.1:1/default/v1", apiToken: "fixture-token",
  });
  await ok("/api/settings", { modelId: model.id, enabledConnectorIds: [], semanticReviewEnabled: false }, "PUT", 200);
  const project = await ok<Project>("/api/projects", { name: "Invalid override", settingsOverrides: { enabledSkillIds: [], skillSelectionMode: "selected" } });
  const session = await ok<Session>(`/api/projects/${project.id}/sessions`, { title: "Invalid override", approvalMode: "always_allow" });
  const path = `/api/sessions/${session.id}`;

  for (const [label, override] of [
    ["empty base URL", { baseUrl: "" }],
    ["non-URL base URL", { baseUrl: "not a url" }],
    ["non-http scheme", { baseUrl: "ftp://127.0.0.1/v1" }],
    ["array instead of object", []],
  ] as const) {
    const rejected = await call(`${path}/runs`, { content: "Bad override.", inferenceOverride: override });
    assert.equal(rejected.status, 400, `${label}: ${rejected.text}`);
    assert.match(rejected.text, /INFERENCE_OVERRIDE_INVALID/, label);
  }
});
