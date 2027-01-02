// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { boundPort } from "../../../test/helpers/st-assertions.js";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer, request as httpRequest } from "node:http";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { cliSystem } from "../../../test/helpers/cli-system.js";
import { observe } from "../../../test/helpers/runner-process.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "agent:required", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap", "model:mock"] });
const records = (text: string) => text.split(/\r?\n/u).filter(line => line.startsWith("{")).map(line => JSON.parse(line));

test("R2C-LAUNCH-013 actual CLI/API/model/Runner completion agrees with durable answer, files and usage", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t, { tools: 1 });
  const output = await system.invoke(["--auto-approve", "--output", "jsonl"]).completed;
  assert.equal(output.code, 0, output.stdout + output.stderr + system.apiOutput());
  const result = records(output.stdout).find(row => row.type === "result");
  assert.equal(result.status, "completed");
  assert.equal(result.content, "Owned CLI answer.");
  assert.ok(system.wire.length >= 2, "real provider tool and answer turns");
  const durable = await system.json(`/api/sessions/${system.sessionId}/runs/${result.runId}`);
  assert.equal(durable.status, "completed");
  const messages = await system.json(`/api/sessions/${system.sessionId}`);
  assert.ok(JSON.stringify(messages).includes("Owned CLI answer."));
  assert.ok(result.usage);
  assert.ok(Array.isArray(result.files));
  const workspace = resolve(system.root, "projects", system.projectId, "sessions", system.sessionId, "workspace");
  assert.equal(await readFile(resolve(workspace, "result.txt"), "utf8"), "visit\n");
});

test("R2C-LAUNCH-015 backend thinking controls refuse unsupported effort before creating a Run", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t);
  const controls = await system.json(`/api/sessions/${system.sessionId}/thinking-controls`);
  assert.equal(controls.supported, false);
  const output = await system.invoke(["--auto-approve", "--effort", "max", "--output", "jsonl"]).completed;
  assert.equal(output.code, 1, output.stdout + output.stderr);
  assert.ok(records(output.stdout).some(row => row.code === "THINKING_NOT_ACCEPTED"));
  assert.equal(system.wire.length, 0);
  const runs = await system.json(`/api/sessions/${system.sessionId}/runs`);
  assert.equal(runs.length, 0);
});

test("R2C-LAUNCH-014 CLI model switch validates selected thinking metadata and actual provider wire agrees", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t);
  assert.equal((await system.json(`/api/sessions/${system.sessionId}/thinking-controls`)).supported, false);
  const selected = await system.json("/api/models", { name: "Owned thinking model", model: "owned-thinking", baseUrl: system.providerOrigin,
    apiToken: "owned-no-external-token", apiProtocol: "openai-chat-completions", apiVariant: "deepseek",
    thinkingMode: "disabled", thinkingEffort: "low", facts: { thinkingSupported: true, thinkingEfforts: ["low", "max"] } });
  const beforeRun = system.wire.length; // Creating a model performs its own real connectivity probe.
  const output = await system.invoke(["--auto-approve", "--model", selected.id, "--effort", "max", "--output", "jsonl"]).completed;
  assert.equal(output.code, 0, output.stdout + output.stderr);
  const controls = await system.json(`/api/sessions/${system.sessionId}/thinking-controls`);
  assert.equal(controls.modelId, selected.id); assert.ok(controls.efforts.includes("max"));
  const result = records(output.stdout).find(row => row.type === "result");
  assert.equal(result.status, "completed");
  const runs = await system.json(`/api/sessions/${system.sessionId}/runs`); assert.equal(runs.length, 1);
  assert.equal(runs[0].settingsSnapshot.modelId, selected.id);
  assert.equal(runs[0].settingsSnapshot.thinkingMode, "enabled"); assert.equal(runs[0].settingsSnapshot.thinkingEffort, "max");
  assert.ok(system.wire.length > 0);
  const selectedWire = system.wire.slice(beforeRun).filter(body => body.model === "owned-thinking"
    && body.tools?.some((tool: { function?: { name: string } }) => tool.function?.name === "run_shell")
    && body.messages?.some((message: { role: string; content: unknown }) => message.role === "user" && JSON.stringify(message.content).includes("Owned local CLI task")));
  assert.ok(selectedWire.length > 0, JSON.stringify(system.wire.map(({ model, thinking, reasoning_effort }) => ({ model, thinking, reasoning_effort }))));
  assert.ok(selectedWire.every(body => body.reasoning_effort === "max" && body.thinking?.type === "enabled"), JSON.stringify(selectedWire.map(({ model, thinking, reasoning_effort }) => ({ model, thinking, reasoning_effort }))));
});

test("R2C-LAUNCH-016 actual SSE reset reconnects the same Run after durable cursor and emits one final answer", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t, { tools: 1, hold: true });
  const subscriptions: number[] = []; let reset = false, delivered = 0, firstUpstreamClosed = false;
  const proxy = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url!, system.origin);
    const eventStream = url.pathname.endsWith("/events");
    if (eventStream) { subscriptions.push(Number(url.searchParams.get("after"))); if (subscriptions.length === 2) system.release(); }
    const upstream = httpRequest(url, { method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode!, response.headers);
      if (!eventStream || reset) { response.pipe(outgoing); return; }
      response.once("close", () => { firstUpstreamClosed = true; });
      let buffered = "";
      response.on("data", chunk => {
        buffered += chunk.toString();
        if (reset) return;
        const frames = buffered.split("\n\n"); buffered = frames.pop() ?? "";
        for (const frame of frames) {
          const match = /^id: (\d+)$/mu.exec(frame);
          if (!match) continue;
          delivered = Number(match[1]); reset = true;
          outgoing.write(frame + "\n\n");
          // Transport fixture: unnumbered live notification carries an irrelevant payload sequence.
          outgoing.write(`data: ${JSON.stringify({ type: "agent.phase", phase: "owned-live-transport", turn: 0, sequence: 999999999 })}\n\n`);
          setTimeout(() => { outgoing.destroy(); upstream.destroy(); response.destroy(); }, 30);
          break;
        }
      });
    });
    upstream.on("error", () => outgoing.destroy());
    outgoing.once("close", () => upstream.destroy());
    incoming.pipe(upstream);
  });
  await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
  t.after(async () => { proxy.closeAllConnections(); await new Promise<void>(done => proxy.close(() => done())); });
  const output = await system.invoke(["--auto-approve", "--output", "jsonl"], false, `http://127.0.0.1:${boundPort(proxy)}`).completed;
  assert.equal(output.code, 0, output.stdout + output.stderr);
  assert.equal(reset, true); assert.ok(delivered > 0);
  assert.deepEqual(subscriptions, [0, delivered]);
  await observe(async () => firstUpstreamClosed, closed => closed, "old actual API stream closed");
  const rows = records(output.stdout), results = rows.filter(row => row.type === "result");
  assert.equal(results.length, 1); assert.equal(results[0].status, "completed"); assert.equal(results[0].content, "Owned CLI answer.");
  assert.equal(rows.filter(row => row.type === "assistant.delta").map(row => row.delta).join(""), "Owned CLI answer.");
  assert.ok(Array.isArray(results[0].files));
  assert.equal((await system.json(`/api/sessions/${system.sessionId}/runs`)).length, 1);
  assert.equal(await readFile(resolve(system.root, "projects", system.projectId, "sessions", system.sessionId, "workspace", "result.txt"), "utf8"), "visit\n");
});

test("R2C-LAUNCH-017 actual CLI timeout cancels exactly its durable Run without model or execution replay", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t, { hold: true });
  const invocation = system.invoke(["--auto-approve", "--output", "jsonl", "--timeout", "5000"]);
  const output = await invocation.completed;
  assert.equal(output.code, 1, output.stdout + output.stderr);
  const result = records(output.stdout).find(row => row.type === "result");
  assert.equal(result.status, "timed_out");
  const run = await observe(() => system.json(`/api/sessions/${system.sessionId}/runs/${result.runId}`), value => value.status === "cancelled", "timeout cancellation persisted");
  assert.equal(run.id, result.runId);
  assert.equal((await system.json(`/api/sessions/${system.sessionId}/runs`)).length, 1);
  // Starting a session also asks the model for its title, so the wire is not one
  // request by construction. What a cancelled turn must not do is replay itself:
  // the same body is never sent twice, and the cancelled turn is requested once.
  assert.equal(new Set(system.wire.map(entry => JSON.stringify(entry))).size, system.wire.length, "no request is replayed");
  assert.equal(system.wire.filter(entry => entry.stream !== false).length, 1, "the cancelled turn is requested once");
  system.release();
});

for (const [id, answer, expectedVisits, expectedPrompts] of [
  ["R2C-LAUNCH-019", "1\n", "visit\nvisit\n", 2],
  ["R2C-LAUNCH-020", "2\n", "visit\nvisit\n", 1],
  ["R2C-LAUNCH-021", "3\n", undefined, 1],
] as const) {
  test(`${id} real PTY permission answer governs actual sandbox side effects`, { timeout: 180_000 }, async t => {
    const system = await cliSystem(t, { tools: expectedVisits === undefined ? 1 : 2 });
    const invocation = system.invoke(["--output", "text"], true);
    let answered = 0;
    const timer = setInterval(() => {
      const prompts = (invocation.output().match(/选择\s*\[1\/2\/3\]|Choose|\(1\/2\/3\)|\[1\]/gu) ?? []).length;
      if (prompts > answered) { answered++; invocation.input(answer); }
    }, 25);
    t.after(() => clearInterval(timer));
    const output = await invocation.completed; clearInterval(timer);
    assert.equal(output.code, 0, output.stdout + output.stderr + system.apiOutput());
    assert.equal(answered, expectedPrompts, output.stdout);
    const workspace = resolve(system.root, "projects", system.projectId, "sessions", system.sessionId, "workspace");
    if (expectedVisits) assert.equal(await readFile(resolve(workspace, "result.txt"), "utf8"), expectedVisits);
    else await assert.rejects(stat(resolve(workspace, "result.txt")), { code: "ENOENT" });
    const authorizations = await system.json(`/api/sessions/${system.sessionId}/permission-authorizations`);
    assert.ok(authorizations.length >= 1);
    if (expectedVisits) {
      assert.match(output.stdout, /Owned CLI answer\./u);
    } else {
      assert.ok(authorizations.some((row: { outcome: string }) => row.outcome === "denied"));
      assert.match(output.stdout, /Denied by the user\.|Governed refusal recorded\./u);
    }
  });
}

test("R2C-LAUNCH-018 real PTY SIGINT while permission is pending cancels that Run and exits130", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t, { tools: 1 });
  const invocation = system.invoke(["--output", "text"], true);
  await observe(async () => invocation.output(), text => text.includes("Choose [1-3]"), "PTY permission prompt", 45_000);
  invocation.input("\u0003");
  const output = await invocation.completed;
  assert.equal(output.code, 130, output.stdout + output.stderr);
  const runs = await system.json(`/api/sessions/${system.sessionId}/runs`);
  assert.equal(runs.length, 1);
  await observe(() => system.json(`/api/sessions/${system.sessionId}/runs/${runs[0].id}`), run => run.status === "cancelled", "SIGINT run cancelled");
  const workspace = resolve(system.root, "projects", system.projectId, "sessions", system.sessionId, "workspace");
  await assert.rejects(stat(resolve(workspace, "result.txt")), { code: "ENOENT" });
});

test("R2C-LAUNCH-022 successful public health followed by actual401 cannot create a Run", { timeout: 180_000 }, async t => {
  const system = await cliSystem(t);
  const output = await system.invoke(["--auto-approve", "--output", "jsonl"], false, system.origin, "stale-token").completed;
  assert.equal(output.code, 1, output.stdout + output.stderr);
  assert.match(output.stdout + output.stderr, /unauthorized|authentication|token/iu);
  assert.equal(system.wire.length, 0);
  assert.equal((await system.json(`/api/sessions/${system.sessionId}/runs`)).length, 0);
});
