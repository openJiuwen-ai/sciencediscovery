// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Recover an uploaded Python calculation from an invalid Bash-only scriptPath without executing Python as Shell.
 * Steps: Start isolated production API/Runner CLIs; upload Python/Bash files; reject Python scriptPath without an execution; explicitly run Python; verify Bash arguments and workspace boundaries.
 * Environment: Committed/built worktree, ephemeral loopback ports and isolated data. Linux requires bubblewrap; macOS requires Seatbelt. Python 3 must be on PATH. No environment installs are performed.
 * Type: mocked
 * LLM: journey-owned scripted OpenAI-compatible endpoint.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: local Bash/Python only.
 * Credentials: random local tokens only.
 * CostSideEffects: temporary local files/processes; reports retained, services stopped in finally.
 * Run: node test/api/script-execution-journey.mjs
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { replyWithDiscovery } from "../helpers/tool-discovery.mjs";

const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim(), "", "Commit candidate before E2E");
const root = resolve(".tmp", `script-execution-${randomUUID()}`);
await mkdir(root, { recursive: true });
const token = randomUUID(), children = [], steps = [], receipts = [];
let api, pending, logs = "", modelError;
const redact = value => String(value).replaceAll(token, "[redacted]").replaceAll(process.cwd(), "<worktree>");
const model = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
  try {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (pending && replyWithDiscovery(input, [pending.name], response)) return;
    const call = input.tools?.length ? pending : undefined;
    if (call) pending = undefined;
    if (!call && input.tools?.length) receipts.push(input.messages.filter(message => message.role === "tool").at(-1)?.content ?? "");
    response.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (delta, finish_reason) => ({ id: "script-journey", object: "chat.completion.chunk", created: 1, model: "script-journey", choices: [{ index: 0, delta, finish_reason }] });
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${randomUUID()}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
      : { role: "assistant", content: "Calculation outcome received." };
    response.write(`data: ${JSON.stringify(frame(delta, null))}\n\n`);
    response.write(`data: ${JSON.stringify(frame({}, call ? "tool_calls" : "stop"))}\n\n`);
    response.end("data: [DONE]\n\n");
  } catch (error) { modelError = error; response.writeHead(500).end("Journey model failed"); }
});
async function until(read, accept = Boolean) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (modelError) throw modelError;
    const value = await read(); if (accept(value)) return value;
    await new Promise(done => setTimeout(done, 50));
  }
  throw new Error(`Timed out: ${logs.slice(-3000)}`);
}
async function start(kind, extra = {}) {
  let origin;
  const child = spawn(process.execPath, [`services/${kind}/dist/server.js`], { stdio: ["ignore", "pipe", "pipe"], env: {
    ...process.env, SCIENCE_AGENT_DATA_DIR: resolve(root, "data"), SCIENCE_AGENT_AUTH_TOKEN: token, SCIENCE_AGENT_RUNNER_TOKEN: token,
    SCIENCE_AGENT_HOST: "127.0.0.1", SCIENCE_AGENT_PORT: "0", SCIENCE_AGENT_RUNNER_HOST: "127.0.0.1", SCIENCE_AGENT_RUNNER_PORT: "0",
    SCIENCE_AGENT_EXECUTOR: "native", SCIENCE_AGENT_SANDBOX_PROVIDER: process.platform === "linux" ? "bubblewrap" : process.platform === "darwin" ? "seatbelt" : "none",
    SCIENTIFIC_ENVS: "0", SCIENCE_AGENT_NPU_BROKER: "0",
    SCIENCE_AGENT_MODEL_CATALOG_PATH: resolve(root, "absent-models"), SCIENCE_AGENT_SSH_CONFIG_PATH: resolve(root, "absent-ssh"),
    SCIENCE_AGENT_MEMORY_GRAPH_URL: `http://127.0.0.1:${model.address().port}/unused`, SCIENCE_AGENT_EVOLVE_URL: `http://127.0.0.1:${model.address().port}/unused`, ...extra,
  } });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
    logs += redact(chunk);
    const match = chunk.toString().match(/listening on (http:\/\/127\.0\.0\.1:\d+)/); if (match) origin = match[1];
  });
  return until(() => { assert.equal(child.exitCode, null, logs.slice(-3000)); return origin; });
}
async function json(path, body, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`${api}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
  const text = await response.text(); assert.ok(response.ok, `${path}: ${response.status}: ${redact(text)}`); return JSON.parse(text);
}
async function step(name, action) {
  try { await action(); steps.push({ name, status: "PASS" }); console.log(`PASS: ${name}`); }
  catch (error) { steps.push({ name, status: /RUNNER_UNAVAILABLE|BLOCKED:/.test(String(error)) ? "BLOCKED" : "FAIL", error: redact(error.stack) }); throw error; }
}
let session, outcome = "FAIL";
try {
  assert.ok(["linux", "darwin"].includes(process.platform), "BLOCKED: this isolated Shell journey requires Linux/bubblewrap or macOS/Seatbelt");
  await new Promise(done => model.listen(0, "127.0.0.1", done));
  await step("1. Start isolated product CLIs and create a calculation Session", async () => {
    const runner = await start("runner"); api = await start("api", { SCIENCE_AGENT_RUNNER_URL: runner });
    const profile = await json("/api/models", { name: "Script calculation", model: "script-journey", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: token, baseUrl: `http://127.0.0.1:${model.address().port}/v1` });
    const project = await json("/api/projects", { name: "Script calculation" });
    session = await json(`/api/projects/${project.id}/sessions`, { title: "GC calculation", modelId: profile.id, approvalMode: "always_allow", semanticReviewEnabled: false });
    await json(`/api/sessions/${session.id}/files`, { path: "sample data.py", content: "s = 'ACCG'\ns = s.upper()\nprint(f'GC={sum(c in \"GC\" for c in s)}/{len(s)}')\n" });
    await json(`/api/sessions/${session.id}/files`, { path: "control.sh", content: "printf '<%s>\\n' \"$@\"\n" });
  });
  async function run(prompt, args) {
    pending = { name: "run_shell", arguments: args };
    const initial = await json(`/api/sessions/${session.id}/runs`, { content: prompt });
    await until(() => json(`/api/sessions/${session.id}/runs/${initial.id}`), value => {
      assert.ok(!["failed", "cancelled"].includes(value.status), JSON.stringify(value)); return value.status === "completed";
    });
    assert.equal(pending, undefined); return String(receipts.at(-1));
  }
  await step("2. Reject Python scriptPath with actionable feedback and no Runner execution", async () => {
    const feedback = await run("Calculate GC using the uploaded script.", { scriptPath: "sample data.py" });
    assert.match(feedback, /INVALID_TOOL_ARGUMENTS/); assert.match(feedback, /Bash/); assert.match(feedback, /python/);
    assert.equal((await json(`/api/sessions/${session.id}/execution-runs`)).length, 0);
  });
  await step("3. Explicit Python command executes the same file successfully", async () => {
    const feedback = await run("Use an explicit Python interpreter for this calculation.", { command: "python3", arguments: ["sample data.py"] });
    assert.match(feedback, /GC=3\/4/);
    const executions = await json(`/api/sessions/${session.id}/execution-runs`); assert.equal(executions.length, 1); assert.equal(executions[0].exitCode, 0);
  });
  await step("4. Bash script preserves quoted arguments", async () => {
    const feedback = await run("Check the Bash control script.", { scriptPath: "control.sh", arguments: ["two words", "quote'value", ""] });
    assert.ok(feedback.includes("<two words>")); assert.ok(feedback.includes("<quote'value>")); assert.ok(feedback.includes("<>"));
    assert.equal((await json(`/api/sessions/${session.id}/execution-runs`)).length, 2);
  });
  await step("5. An escaping script path remains rejected without another execution", async () => {
    const feedback = await run("Check the workspace boundary.", { scriptPath: "../outside.sh" });
    assert.match(feedback, /escapes the workspace/);
    assert.equal((await json(`/api/sessions/${session.id}/execution-runs`)).length, 2);
  });
  outcome = "PASS";
} catch (error) {
  const message = redact(error.stack);
  outcome = /RUNNER_UNAVAILABLE|BLOCKED:/.test(message) ? "BLOCKED" : "FAIL";
  console.error(message); process.exitCode = outcome === "BLOCKED" ? 2 : 1;
}
finally {
  for (const child of children.reverse()) {
    if (child.exitCode === null) { child.kill("SIGTERM"); await Promise.race([once(child, "exit"), new Promise(done => setTimeout(done, 5000))]); if (child.exitCode === null) child.kill("SIGKILL"); }
  }
  await new Promise(done => model.close(done));
  await writeFile(resolve(root, "report.md"), `# Script execution journey\n\nSHA: ${sha}\nOutcome: ${outcome}\n\n${steps.map(step => `- ${step.status}: ${step.name}${step.error ? `\n\n${step.error}` : ""}`).join("\n")}\n`);
  await writeFile(resolve(root, "services.log"), logs);
  console.log(`Report: ${root}/report.md`);
}
