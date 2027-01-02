// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import type { RunnerConfig } from "../../services/runner/src/server.js";
import { observe, runnerProcess, runnerToken } from "./runner-process.js";
import { repositoryPath, repositoryRoot, repositoryUrl } from "./repository.js";
import { verifySwarmRuntime } from "../api/swarm-runtime.fixture.js";
import { discoverOwnedModelTool } from "../../services/api/src/http.fixture.js";
import { modelToolText } from "./swarm-model-result.fixture.js";
import { currentTest, recordAgentBackend } from "../support/tagged/context.mjs";
import { prepareHyperbotRuntime } from "./hyperbot-runtime.mjs";

const taskPrompt = "Owned local CLI task";

export async function cliSystem(t: TestContext, options: { tools?: number; hold?: boolean; model?: string;
  nextTool?: (input: Record<string, any>) => { name: string; arguments: Record<string, unknown> } | undefined | Promise<{ name: string; arguments: Record<string, unknown> } | undefined> } = {}) {
  const backend = currentTest()?.entry.backend;
  if (backend !== "hyperbot") await verifySwarmRuntime();
  const runner = await runnerProcess(t);
  const wire: Array<Record<string, any>> = [];
  const discoveryAttempts = new WeakSet<object>();
  let pendingTool: { name: string; arguments: Record<string, unknown> } | undefined;
  let release!: () => void;
  const released = new Promise<void>(done => { release = done; });
  const provider = createServer(async (request, response) => {
    try {
      let text = ""; for await (const chunk of request) text += chunk;
      const input = JSON.parse(text); wire.push(input);
      if (options.hold) await released;
      if (response.destroyed) return;
      const lastUser = input.messages.findLastIndex((message: any) =>
        message.role === "user" && /\bOwned\b/u.test(JSON.stringify(message.content) ?? ""));
      const history = input.messages.slice(lastUser + 1);
      const called = history.flatMap((message: any) => message.tool_calls ?? []).filter((call: any) => call.function?.name === "run_shell").length;
      const denied = history.some((message: any) => message.role !== "system"
        && /permission denied|denied by the user/iu.test(JSON.stringify(message.content) ?? ""));
      let next: { name: string; arguments: Record<string, unknown> } | undefined;
      if (options.nextTool && input.tools?.some((tool: any) => tool.function?.name === "run_shell")) {
        if (pendingTool) {
          next = pendingTool;
          pendingTool = undefined;
        } else {
          const planned = await options.nextTool({ ...input, messages: await Promise.all(input.messages.map(async (message: any) =>
            message.role === "tool" && typeof message.content === "string"
              ? { ...message, content: await modelToolText(message.content) } : message)) });
          if (planned) {
            const discovery = discoverOwnedModelTool(input, planned, discoveryAttempts);
            if (discovery) { pendingTool = planned; next = discovery; }
            else next = planned;
          }
        }
      }
      const tool = options.nextTool ? Boolean(next) : !denied && called < (options.tools ?? 0);
      const callIndex = options.nextTool ? history.flatMap((message: any) => message.tool_calls ?? []).length : called;
      const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `owned-call-${callIndex}`, type: "function",
        function: { name: next?.name ?? "run_shell", arguments: JSON.stringify(next?.arguments ?? { command: "printf 'visit\\n' >> result.txt; cat result.txt" }) } }] }
        : { role: "assistant", content: denied ? "Governed refusal recorded." : "Owned CLI answer." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      const frame = (value: unknown, finish_reason: string | null) => ({ id: "owned-response", object: "chat.completion.chunk", created: 1,
        model: options.model ?? "owned-model", choices: [{ index: 0, delta: value, finish_reason }] });
      response.write(`data: ${JSON.stringify(frame(delta, null))}\n\n`);
      response.write(`data: ${JSON.stringify(frame({}, tool ? "tool_calls" : "stop"))}\n\n`);
      response.write(`data: ${JSON.stringify({ ...frame({}, null), choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    } catch (error) { response.writeHead(500); response.end(String(error)); }
  });
  await new Promise<void>(done => provider.listen(0, "127.0.0.1", done));
  t.after(async () => { release(); provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done())); });
  const apiSource = `import { startApiServer,closeApiServer } from ${JSON.stringify(repositoryUrl("services/api/src/server.ts"))};
const server=await startApiServer();console.log('API_ORIGIN=http://127.0.0.1:'+server.address().port);
process.once('SIGTERM',()=>{void closeApiServer(server).then(()=>process.exit(0));});`;
  const extensions = resolve(runner.root, "owned-empty-extensions.json");
  await writeFile(extensions, JSON.stringify({ mcpServers: {} }));
  const reservation = createServer();
  await new Promise<void>(done => reservation.listen(0, "127.0.0.1", done));
  const apiPort = (reservation.address() as AddressInfo).port;
  const modelName = options.model ?? "owned-model";
  const modelToken = "owned-no-external-token";
  let agentEnvironment: NodeJS.ProcessEnv = {};
  try {
    if (backend === "hyperbot") {
      const runtime = await prepareHyperbotRuntime(resolve(runner.root, "agent"),
        { tools: true, dynamicPort: true, dataDir: runner.root });
      const sidecar = await runtime.start(`http://127.0.0.1:${apiPort}`, {
        url: "http://127.0.0.1:1/v1", token: modelToken, model: modelName,
      });
      runner.beforeStop.push(() => sidecar.close());
      await sidecar.checkWorker();
      agentEnvironment = runtime.env;
    }
  } finally {
    await new Promise<void>(done => reservation.close(() => done()));
  }
  const api = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", apiSource], {
    cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...agentEnvironment, SCIENCE_AGENT_DATA_DIR: runner.root,
      SCIENCE_AGENT_AUTH_TOKEN: runnerToken, SCIENCE_AGENT_HOST: "127.0.0.1", SCIENCE_AGENT_PORT: String(apiPort),
      SCIENCE_AGENT_JIUWENSWARM_TOOLS: "ours",
      SCIENCE_AGENT_RUNNER_URL: runner.origin, SCIENCE_AGENT_RUNNER_TOKEN: runnerToken, SCIENTIFIC_ENVS: "0",
      SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE: "0", SCIENCE_AGENT_MEMORY_GRAPH_URL: "", SCIENCE_AGENT_EVOLVE_URL: "",
      SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH: extensions,
      SCIENCE_AGENT_MODEL_CATALOG_PATH: resolve(runner.root, "absent-model-catalog.json"), SCIENCE_AGENT_SSH_CONFIG_PATH: resolve(runner.root, "empty-ssh") },
  });
  let apiOutput = "";
  api.stdout.on("data", chunk => { apiOutput += chunk; }); api.stderr.on("data", chunk => { apiOutput += chunk; });
  // Stop the API before the Runner/root cleanup, including when an assertion fails.
  runner.beforeStop.unshift(async () => {
    if (api.exitCode !== null || api.signalCode !== null) return;
    const ended = once(api, "exit"); api.kill("SIGTERM");
    const timer = setTimeout(() => api.kill("SIGKILL"), 5_000);
    try { await ended; } finally { clearTimeout(timer); }
  });
  await observe(async () => apiOutput, text => text.includes("API_ORIGIN=") || api.exitCode !== null, "production API starts", 90_000);
  const origin = /API_ORIGIN=(http:\/\/127\.0\.0\.1:\d+)/u.exec(apiOutput)?.[1];
  assert.ok(origin, apiOutput);
  const json = async <T = any>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> => {
    const response = await fetch(origin + path, { method, headers: { authorization: `Bearer ${runnerToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json(); assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(result)}`); return result as T;
  };
  if (backend) {
    const health = await json("/api/health");
    if (backend === "hyperbot") assert.equal(health.hyperbotConfigured, true);
    recordAgentBackend(health.agentExecutor);
  }
  const model = await json("/api/models", { name: "Owned protocol fixture", model: modelName,
    baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, apiToken: modelToken });
  const project = await json("/api/projects", { name: "Owned CLI integration" });
  const sessionId = project.firstSession.id as string;
  await json(`/api/sessions/${sessionId}/settings`, { modelId: model.id, enabledConnectorIds: [], skillSelectionMode: "selected", enabledSkillIds: [] }, "PUT");
  const children = new Set<ReturnType<typeof spawn>>();
  runner.beforeStop.unshift(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, "exit"); child.kill("SIGKILL"); await ended;
    }
  });
  const invoke = (arguments_: string[] = [], pty = false, target = origin, token = runnerToken) => {
    const args = ["--import", "tsx", repositoryPath("services/launcher/src/main.ts"), "run", "--host", "127.0.0.1", "--port", new URL(target).port,
      "--data-dir", runner.root, "--token", token, "--session", sessionId, ...arguments_, taskPrompt];
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const child = pty ? spawn("script", ["-q", "-e", "-c", [process.execPath, ...args].map(quote).join(" "), "/dev/null"],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TERM: "xterm" } }) : spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
    children.add(child);
    let stdout = "", stderr = "";
    child.stdout!.on("data", chunk => { stdout += chunk; }); child.stderr!.on("data", chunk => { stderr += chunk; });
    const completed = once(child, "exit").then(([code, signal]) => { children.delete(child); return { code, signal, stdout, stderr }; });
    return { child, completed, output: () => stdout + stderr, input: (text: string) => child.stdin!.write(text) };
  };
  const replaceRunner = async (overrides: Partial<RunnerConfig>) => {
    const exited = once(runner.child, "exit"); runner.child.kill("SIGTERM"); await exited;
    const replacement = await runnerProcess(t, { ...overrides, port: Number(new URL(runner.origin).port) }, runner.root, undefined, { SD_ST_RECORD_HTTP: "1" });
    runner.beforeStop.push(() => replacement.stop()); return replacement;
  };
  return { ...runner, origin, json, sessionId, projectId: project.project.id as string, modelId: model.id as string,
    runnerOrigin: runner.origin, replaceRunner, providerOrigin: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, wire, release, invoke, apiOutput: () => apiOutput };
}
