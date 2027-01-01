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

/**
 * `run` must tell its caller whether the backend really stopped a Run after a
 * timeout or Ctrl-C. The API answers `POST /cancel` with 202 while the Run is
 * still running, so the CLI polls the Run until it is terminal and reports the
 * outcome in the `result` record. These scenarios drive the real CLI binary
 * against a scripted control plane that decides when, if ever, that happens.
 */

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:windows", "os:linux", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const session = "9c4a3a1e-5a0b-4a2e-9c9c-1a2b3c4d5e6f";
const run = "7d1f0c2b-5e4a-4b3c-8f2d-2c3d4e5f6a7b";
const sessionPath = "/api/sessions/" + encodeURIComponent(session);
const runPath = sessionPath + "/runs/" + encodeURIComponent(run);
type Line = { type: string; [field: string]: unknown };

/** What the scripted control plane does once the CLI asks it to cancel. */
type CancelBehaviour =
  /** `POST /cancel` answers 200 with an already-terminal Run: the stop was synchronous. */
  | { kind: "sync"; status: string }
  /** `POST /cancel` answers 202 (Run still `running`); `GET /runs/:id` reports the terminal status after `polls` reads. */
  | { kind: "async"; status: string; polls: number }
  /** `GET /runs/:id` never leaves `running`: the backend never confirms the stop. */
  | { kind: "never" }
  /** `POST /cancel` itself fails on the wire. */
  | { kind: "refused" };

type Options = { cancel: CancelBehaviour; interrupt?: "timeout" };

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

const runRecord = (status: string) => ({ id: run, sessionId: session, status });

async function lab(t: TestContext, options: Options) {
  const directory = await mkdtemp(join(tmpdir(), "owned-cli-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const requests: { method: string | undefined; path: string }[] = [];
  let cancelled = false;
  let readsAfterCancel = 0;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume the body sent by the real CLI. */ }
    const path = new URL(request.url!, "http://127.0.0.1").pathname;
    requests.push({ method: request.method, path });
    if (path === "/api/health") return json(response, 200, { status: "ok" });
    if (request.headers.authorization !== "Bearer owned-cli-cancel") return json(response, 401, { error: "Incorrect fixture credential" });
    if (path === sessionPath && request.method === "PATCH") return json(response, 200, { id: session });
    if (path === sessionPath + "/runs" && request.method === "POST") return json(response, 201, runRecord("queued"));
    if (path === runPath + "/events") {
      // The Run is "in flight" for as long as the test needs: the stream stays open
      // with a started frame and nothing terminal, so only the timeout or SIGINT ends it.
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write(`id: 1\ndata: ${JSON.stringify({ type: "run.started", runId: run, sessionId: session })}\n\n`);
      return;
    }
    if (path === runPath + "/cancel" && request.method === "POST") {
      cancelled = true;
      switch (options.cancel.kind) {
        case "sync": return json(response, 200, runRecord(options.cancel.status));
        case "async": return json(response, 202, runRecord("running"));
        case "never": return json(response, 202, runRecord("running"));
        case "refused": return json(response, 503, { error: "Cancel worker unavailable" });
      }
    }
    if (path === runPath && request.method === "GET") {
      if (cancelled) readsAfterCancel += 1;
      const status = !cancelled ? "running"
        : options.cancel.kind === "sync" ? options.cancel.status
        : options.cancel.kind === "async" && readsAfterCancel >= options.cancel.polls ? options.cancel.status
        : "running";
      return json(response, 200, runRecord(status));
    }
    if (path === sessionPath + "/usage") return json(response, 200, { totalTokens: 0 });
    return json(response, 404, { error: "Unexpected test entry " + path });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const port = (server.address() as AddressInfo).port;
  const invoke = () => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SCIENCE_|SCIENTIFIC_ENVS$|NODE_OPTIONS$)/iu.test(name)));
    const args = ["--import", import.meta.resolve("tsx"), repositoryPath("services/launcher/src/main.ts"),
      "run", "--host", "127.0.0.1", "--port", String(port), "--token", "owned-cli-cancel", "--data-dir", directory,
      "--session", session, "--auto-approve", "--output", "jsonl", "Calculate temperature."];
    if (options.interrupt === "timeout") args.push("--timeout", "400");
    const child = execFile(process.execPath, args, { cwd: directory, env, timeout: 30_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
  const cancelRequests = () => requests.filter(entry => entry.path === runPath + "/cancel");
  const runReads = () => requests.filter(entry => entry.path === runPath && entry.method === "GET");
  return { invoke, requests, cancelRequests, runReads };
}

function lines(output: { stdout: string }): Line[] {
  return output.stdout.trim().split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as Line);
}

function result(output: { stdout: string; stderr: string }) {
  const final = lines(output).filter(line => line.type === "result");
  assert.equal(final.length, 1, output.stdout + output.stderr);
  return final[0]!;
}

test("a timeout followed by a synchronous cancel reports the stop as confirmed with the backend's terminal status", async t => {
  const fixture = await lab(t, { interrupt: "timeout", cancel: { kind: "sync", status: "cancelled" } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  const record = result(output);
  assert.equal(record.status, "timed_out");
  assert.equal(record.stopConfirmed, true);
  assert.equal(record.finalStatus, "cancelled");
  // #3171 owns `stopReason` on every result; this PR only adds the confirmation fields.
  assert.equal(record.stopReason, "timeout");
  assert.equal(record.stopConfirmReason, undefined);
  assert.equal(fixture.cancelRequests().length, 1);
  // A terminal cancel response is proof on its own; the CLI does not poll.
  assert.equal(fixture.runReads().length, 0);
});

test("a timeout answered 202 is confirmed by polling the Run until the backend reports it cancelled", async t => {
  const fixture = await lab(t, { interrupt: "timeout", cancel: { kind: "async", status: "cancelled", polls: 3 } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  const record = result(output);
  assert.equal(record.status, "timed_out");
  assert.equal(record.stopConfirmed, true);
  assert.equal(record.finalStatus, "cancelled");
  assert.equal(fixture.cancelRequests().length, 1);
  assert.ok(fixture.runReads().length >= 3, `expected at least 3 Run reads, saw ${fixture.runReads().length}`);
});

test("a backend that never confirms the stop is reported honestly, with the exit code unchanged", async t => {
  // The CLI's confirmation budget is 10s; the scripted backend keeps the Run `running` throughout.
  const fixture = await lab(t, { interrupt: "timeout", cancel: { kind: "never" } });
  const started = Date.now();
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  const record = result(output);
  assert.equal(record.status, "timed_out");
  assert.equal(record.stopConfirmed, false);
  assert.equal(record.finalStatus, null);
  // The polling gets the budget the cancel request left over, so the figure is
  // a few milliseconds under the 10s window, never a second full window.
  const stopConfirmReason = String(record.stopConfirmReason);
  const within = /did not reach a terminal state within (\d+)ms/.exec(stopConfirmReason);
  assert.ok(within, `stopConfirmReason names the budget: ${stopConfirmReason}`);
  const reported = Number(within[1]);
  assert.ok(reported > 9_000 && reported <= 10_000, `polling budget was ${reported}ms for a 10s window`);
  assert.ok(fixture.runReads().length > 1, "the CLI keeps asking until its budget runs out");
  assert.ok(Date.now() - started >= 10_000, "the CLI waits out its confirmation budget before giving up");
});

test("a cancel request that fails on the wire is reported as unconfirmed instead of being swallowed", async t => {
  const fixture = await lab(t, { interrupt: "timeout", cancel: { kind: "refused" } });
  const output = await fixture.invoke();
  assert.equal(output.code, 1, output.stderr);
  const record = result(output);
  assert.equal(record.stopConfirmed, false);
  assert.equal(record.finalStatus, null);
  assert.match(String(record.stopConfirmReason), /Cancel worker unavailable/);
});

test("a Run that ends normally carries no stop-confirmation fields", async t => {
  // Control: without a cancel request the `result` record must not mention stopping at all.
  const directory = await mkdtemp(join(tmpdir(), "owned-cli-nocancel-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    const path = new URL(request.url!, "http://127.0.0.1").pathname;
    if (path === "/api/health") return json(response, 200, { status: "ok" });
    if (request.headers.authorization !== "Bearer owned-cli-cancel") return json(response, 401, { error: "Incorrect fixture credential" });
    if (path === sessionPath && request.method === "PATCH") return json(response, 200, { id: session });
    if (path === sessionPath + "/runs" && request.method === "POST") return json(response, 201, runRecord("queued"));
    if (path === runPath + "/events") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.end(`id: 1\ndata: ${JSON.stringify({ type: "run.completed", runId: run, sessionId: session, message: { content: "42" }, files: [] })}\n\n`);
      return;
    }
    if (path === sessionPath + "/usage") return json(response, 200, { totalTokens: 0 });
    return json(response, 404, { error: "Unexpected test entry " + path });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const port = (server.address() as AddressInfo).port;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SCIENCE_|SCIENTIFIC_ENVS$|NODE_OPTIONS$)/iu.test(name)));
  const output = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, ["--import", import.meta.resolve("tsx"), repositoryPath("services/launcher/src/main.ts"),
      "run", "--host", "127.0.0.1", "--port", String(port), "--token", "owned-cli-cancel", "--data-dir", directory,
      "--session", session, "--auto-approve", "--output", "jsonl", "Answer."],
    { cwd: directory, env, timeout: 20_000, windowsHide: true }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
  assert.equal(output.code, 0, output.stderr);
  const record = result(output);
  assert.equal(record.status, "completed");
  assert.equal("stopConfirmed" in record, false);
  assert.equal("finalStatus" in record, false);
  assert.equal("stopConfirmReason" in record, false);
  // #3171's own field is still there: the two never share a name.
  assert.equal(record.stopReason, "completed");
});
