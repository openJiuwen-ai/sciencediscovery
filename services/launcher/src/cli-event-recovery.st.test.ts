// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { repositoryPath } from "../../../test/helpers/repository.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:windows", "os:linux", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const session = "d7726714-b592-45c8-8539-21ce5804070b";
const run = "3a6d3605-b07f-4d40-8c46-6d7c96415276";
const sessionPath = "/api/sessions/" + encodeURIComponent(session);
const runPath = sessionPath + "/runs/" + encodeURIComponent(run);
const solution = "Calibrated result 🧪";
type Line = { type: string; [field: string]: unknown };
type Stream = (response: ServerResponse, count: number) => void;
type ControlOptions = { stream: Stream; persisted?: string; usageFails?: boolean };

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function events(response: ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
}

function frame(id: number | string | undefined, payload: Line) {
  return (id === undefined ? "" : `id: ${id}\n`) + `data: ${JSON.stringify(payload)}\n\n`;
}

function complete(id = 2, text = solution) {
  return frame(id, { type: "run.completed", message: { content: text }, files: [{ path: "result.csv" }] });
}

async function lab(t: TestContext, config: ControlOptions) {
  const directory = await mkdtemp(join(tmpdir(), "owned-cli-wire-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const requests: { method: string | undefined; path: string; authorization: string | undefined; after: string | null }[] = [];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume the body sent by the real CLI. */ }
    const url = new URL(request.url!, "http://127.0.0.1");
    const path = url.pathname;
    requests.push({ method: request.method, path, authorization: request.headers.authorization, after: url.searchParams.get("after") });
    if (path === "/api/health") return json(response, 200, { status: "ok" });
    if (request.headers.authorization !== "Bearer owned-cli-wire") return json(response, 401, { error: "Incorrect fixture credential" });
    if (path === sessionPath && request.method === "PATCH") return json(response, 200, { id: session });
    if (path === sessionPath + "/runs" && request.method === "POST") return json(response, 201, { id: run, status: "queued", sessionId: session });
    if (path === runPath + "/events") return config.stream(response, requests.filter(entry => entry.path === path).length);
    if (path === runPath) return json(response, 200, { id: run, sessionId: session, status: config.persisted ?? "completed",
      error: config.persisted === "interrupted" ? "Owned run interrupted during restart" : undefined });
    if (path === sessionPath + "/usage") {
      return config.usageFails ? json(response, 503, { error: "Usage unavailable" }) : json(response, 200, { totalTokens: 13 });
    }
    return json(response, 404, { error: "Unexpected test entry " + path });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const port = (server.address() as AddressInfo).port;
  const invoke = (output = "jsonl") => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SCIENCE_|SCIENTIFIC_ENVS$|NODE_OPTIONS$)/iu.test(name)));
    execFile(process.execPath, ["--import", import.meta.resolve("tsx"), repositoryPath("services/launcher/src/main.ts"),
      "run", "--host", "127.0.0.1", "--port", String(port), "--token", "owned-cli-wire", "--data-dir", directory,
      "--session", session, "--auto-approve", "--output", output, "Calculate temperature."],
    { cwd: directory, env, timeout: 20_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
  const cursors = () => requests.filter(entry => entry.path === runPath + "/events").map(entry => entry.after);
  return { invoke, requests, cursors };
}

type Output = Awaited<ReturnType<Awaited<ReturnType<typeof lab>>["invoke"]>>;

function lines(output: Output): Line[] {
  return output.stdout.trim().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Line);
}

function result(output: Output) {
  const final = lines(output).filter(line => line.type === "result");
  assert.equal(final.length, 1, output.stdout + output.stderr);
  assert.equal(final[0]?.runId, run);
  assert.equal(final[0]?.sessionId, session);
  return final[0]!;
}

test("fragmented UTF-8 inside an SSE data frame reaches the launched CLI as one complete Unicode event", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    const bytes = Buffer.from(frame(1, { type: "assistant.delta", delta: solution }));
    const split = bytes.indexOf(Buffer.from("🧪")) + 2;
    response.write(bytes.subarray(0, split));
    setTimeout(() => response.end(Buffer.concat([bytes.subarray(split), Buffer.from(complete())])), 35);
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(lines(output).filter(line => line.type === "assistant.delta").map(line => line.delta), [solution]);
  assert.equal(result(output).content, solution);
});

test("comment heartbeats and multiline JSON in one event produce only the intended CLI payload", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    response.end(': first heartbeat\n\nid: 1\ndata: {"type":"assistant.delta",\ndata: "delta":"Numerical note"}\n\n: second heartbeat\n\n' + complete());
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(lines(output).filter(line => line.type === "assistant.delta"), [{ type: "assistant.delta", delta: "Numerical note" }]);
  assert.equal(fixture.requests.filter(entry => entry.path === runPath).length, 0);
});

test("live data without a durable ID is printed but reconnects after the previous persisted event", async t => {
  const fixture = await lab(t, { stream(response, count) {
    events(response);
    if (count === 1) response.end(frame(5, { type: "run.started" }) + frame(undefined, { type: "tool.output", chunk: "live note" }));
    else response.end(complete(6));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(fixture.cursors(), ["0", "5"]);
  assert.equal(lines(output).find(line => line.type === "tool.output")?.chunk, "live note");
  assert.equal(result(output).status, "completed");
});

test("a lower or nonnumeric received event ID does not rewind the launched CLI recovery cursor", async t => {
  const fixture = await lab(t, { stream(response, count) {
    events(response);
    if (count === 1) response.end(frame(9, { type: "run.started" })
      + frame(3, { type: "run.status", status: "running" }) + frame("live", { type: "agent.phase", phase: "analysis", turn: 1 }));
    else response.end(complete(10));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  assert.deepEqual(fixture.cursors(), ["0", "9"]);
  assert.equal(result(output).status, "completed");
});

test("an interrupted durable run settles through the status endpoint after an empty stream", async t => {
  // The first subscription delivered no frame, which is also what an SSE
  // request that failed outright looks like, so the persisted history is
  // replayed from its own cursor all the same; it holds no terminal frame
  // here, and the synthetic failure is printed exactly once.
  const fixture = await lab(t, { persisted: "interrupted", stream(response) { events(response); response.end(); } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  assert.deepEqual(fixture.cursors(), ["0", "0"]);
  assert.equal(fixture.requests.filter(entry => entry.path === runPath).length, 1);
  assert.equal(result(output).status, "failed");
  assert.equal(result(output).error, "Owned run interrupted during restart");
  assert.equal(lines(output).filter(line => line.type === "error").length, 1);
});

test("#3171 a failed run whose first stream delivered no frame is settled by the replayed failure, not a synthetic one", async t => {
  const fixture = await lab(t, { persisted: "failed", stream(response, count) {
    events(response);
    if (count === 1) { response.end(); return; }
    response.end(frame(1, { type: "run.failed", error: "Unrecovered output limit", errorCode: "semantic-error", finalReply: null, stopReason: "token_truncated" }));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  assert.deepEqual(fixture.cursors(), ["0", "0"]);
  const record = result(output);
  assert.equal(record.status, "failed");
  assert.equal(record.error, "Unrecovered output limit");
  assert.equal(record.stopReason, "token_truncated", "the synthetic fallback could only have said failure");
  assert.equal(lines(output).filter(line => line.type === "error").length, 1);
});

test("a stored cancellation after stream disconnect replays the persisted cancellation and keeps the reply produced before the cancel", async t => {
  // A cancellation is replayed like every other terminal status: the synthetic
  // event carries no reply, and only the replayed frame has the text the model
  // produced before the cancel.
  const fixture = await lab(t, { persisted: "cancelled", stream(response, count) {
    events(response);
    response.end(frame(1, { type: "run.started" }) + (count === 1 ? "" : frame(2, { type: "run.cancelled", reason: "Run cancelled", runId: run,
      finalReply: { text: "Stopped mid-way.", turn: 1 }, stopReason: "cancelled" })));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 130, output.stderr);
  assert.deepEqual(fixture.cursors(), ["0", "1"], "the replay starts after the frame the live stream delivered");
  const record = result(output);
  assert.equal(record.status, "cancelled");
  assert.equal(record.stopReason, "cancelled");
  assert.equal(record.finalReply, "Stopped mid-way.");
  assert.equal(lines(output).filter(line => line.type === "run.cancelled").length, 1);
});

test("a completed status with no replayable final event returns one diagnosable CLI failure", async t => {
  const fixture = await lab(t, { stream(response) { events(response); response.end(); } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  assert.deepEqual(fixture.cursors(), ["0", "0"]);
  assert.equal(result(output).status, "failed");
  assert.match(String(result(output).error), /event stream ended without a final result \(last known status: completed\)/);
});

test("recovering from an initial event HTTP refusal succeeds with the original run and no second admission", async t => {
  const fixture = await lab(t, { stream(response, count) {
    if (count === 1) json(response, 503, { error: "Stream worker unavailable" });
    else { events(response); response.end(complete()); }
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  assert.equal(lines(output).filter(line => line.type === "error").length, 0);
  assert.deepEqual(fixture.cursors(), ["0", "0"]);
  assert.equal(fixture.requests.filter(entry => entry.method === "POST" && entry.path === sessionPath + "/runs").length, 1);
  assert.equal(result(output).content, solution);
});

test("when replay also fails the initial diagnostic is preserved in the user's result", async t => {
  const fixture = await lab(t, { stream(response, count) {
    json(response, 503, { error: count === 1 ? "Original stream worker unavailable" : "Replay worker unavailable" });
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  assert.equal(result(output).error, "Original stream worker unavailable");
  assert.equal(lines(output).find(line => line.type === "error")?.message, "Original stream worker unavailable");
  assert.deepEqual(fixture.cursors(), ["0", "0"]);
});

test("a successful streamed result remains successful if post-run context usage is unavailable", async t => {
  const fixture = await lab(t, { usageFails: true, stream(response) { events(response); response.end(complete()); } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  assert.equal(result(output).content, solution);
  assert.deepEqual(result(output).files, [{ path: "result.csv" }]);
  assert.equal(result(output).usage, null);
  assert.equal(fixture.requests.filter(entry => entry.path === sessionPath + "/usage").length, 1);
});

test("text mode falls back to the completed message when no assistant delta ever arrives", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    response.end(frame(1, { type: "assistant.snapshot", content: solution }) + complete());
  } });
  const output = await fixture.invoke("text");
  assert.equal(output.code, 0, output.stderr);
  assert.equal(output.stdout.trim(), solution);
  assert.match(output.stderr, /\[run\] completed/);
});

test("text mode emits final tool output on stderr while suppressing repeated progress chunks", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    response.end(frame(1, { type: "tool.output", chunk: "Progress scratch\n", progress: true })
      + frame(2, { type: "tool.output", chunk: "Final tool summary\n" }) + complete(3));
  } });
  const output = await fixture.invoke("text");
  assert.equal(output.code, 0, output.stderr);
  assert.equal(output.stdout.trim(), solution);
  assert.ok(!output.stderr.includes("Progress scratch"));
  assert.ok(output.stderr.includes("Final tool summary"));
});

test("the result record carries the final reply and stop reason from the terminal event", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    response.end(frame(1, { type: "assistant.delta", delta: "I suggest A. " })
      + frame(2, { type: "assistant.delta", delta: "I choose B." })
      + frame(3, { type: "run.completed", message: { content: "I suggest A. I choose B." }, files: [],
        finalReply: { text: "I choose B.", turn: 2 }, stopReason: "completed" }));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  const record = result(output);
  assert.equal(record.stopReason, "completed");
  assert.equal(record.finalReply, "I choose B.");
  // `content` is unchanged: still the whole run's text, for display.
  assert.equal(record.content, "I suggest A. I choose B.");
});

test("an older backend that sends no stop fields still yields a result with a mapped stop reason", async t => {
  const fixture = await lab(t, { stream(response) { events(response); response.end(complete()); } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  const record = result(output);
  assert.equal(record.stopReason, "completed");
  assert.equal(record.finalReply, null);
  assert.equal(record.content, solution);
});

test("a run that completed without an answer reports no_answer and a null final reply next to the system notice", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    response.end(frame(1, { type: "run.completed", message: { content: "The run completed without a text response." }, files: [],
      finalReply: null, stopReason: "no_answer" }));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 0, output.stderr);
  const record = result(output);
  assert.equal(record.status, "completed");
  assert.equal(record.stopReason, "no_answer");
  assert.equal(record.finalReply, null);
  assert.equal(record.content, "The run completed without a text response.");
});

test("a run that ran out of turns reports turn_limit rather than a generic failure", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    response.end(frame(1, { type: "run.failed", error: "Agent exceeded maxTurns=24", errorCode: "semantic-error",
      finalReply: { text: "Partial answer.", turn: 24 }, stopReason: "turn_limit" }));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  const record = result(output);
  assert.equal(record.status, "failed");
  assert.equal(record.stopReason, "turn_limit");
  assert.equal(record.finalReply, "Partial answer.");
});

test("a cancelled run reports the reply produced before the cancel", async t => {
  const fixture = await lab(t, { stream(response) {
    events(response);
    response.end(frame(1, { type: "run.cancelled", reason: "Run cancelled", finalReply: { text: "Stopped mid-way.", turn: 1 }, stopReason: "cancelled" }));
  } });
  const output = await fixture.invoke();
  assert.equal(output.code, 130, output.stderr);
  const record = result(output);
  assert.equal(record.stopReason, "cancelled");
  assert.equal(record.finalReply, "Stopped mid-way.");
});
