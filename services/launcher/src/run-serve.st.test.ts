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
 * `run --serve` owns a child API for the whole invocation, so every exit path
 * must stop it: a setup error, Ctrl-C during startup, SIGTERM while a cancel is
 * being confirmed. Otherwise the orphan keeps the port and the CLI never exits.
 *
 * The child here is a real process standing in at the API boundary; the real
 * launcher spawns and signals it. Linux only: Windows delivers no POSIX
 * signals to children and `child.kill("SIGINT")` there kills outright.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { repositoryPath } from "../../../test/helpers/repository.js";
import { createTest } from "../../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:none"] });

const session = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const missing = "00000000-0000-4000-8000-000000000000";
const runId = "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e";

/**
 * The child API. It is a real process so the tests can prove it is gone: it
 * records its pid and cwd, answers health, and fails or holds the routes a
 * test names through the environment the launcher passes it.
 */
const childApi = `
const http = require('node:http');
const fs = require('node:fs');
const { resolve } = require('node:path');
const data = process.env.SCIENCE_AGENT_DATA_DIR;
const mode = process.env.OWNED_SERVE_MODE || 'healthy';
const hold = new Set((process.env.OWNED_SERVE_HOLD || '').split(',').filter(Boolean));
const session = process.env.OWNED_SERVE_SESSION;
fs.writeFileSync(resolve(data, 'api.pid'), String(process.pid));
fs.writeFileSync(resolve(data, 'api-cwd'), process.cwd());
function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}
const server = http.createServer(async (request, response) => {
  for await (const _chunk of request) { /* drain the body the real CLI sends */ }
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  fs.appendFileSync(resolve(data, 'api-requests'), request.method + ' ' + path + '\\n');
  if (hold.has(path)) return; /* never answer: the request hangs, health included */
  if (path === '/api/health') return json(response, 200, { status: 'ok' });
  if (path.endsWith('/thinking-controls')) {
    return mode === 'fail-setup'
      ? json(response, 404, { error: 'Session not found' })
      : json(response, 200, { modelId: 'm', supported: true, modes: ['enabled'], efforts: [] });
  }
  if (path.endsWith('/runs') && request.method === 'POST') return json(response, 201, { id: process.env.OWNED_SERVE_RUN, sessionId: session, status: 'queued' });
  if (path.endsWith('/events')) { response.writeHead(200, { 'content-type': 'text/event-stream' }); return; }
  if (path.endsWith('/cancel') && request.method === 'POST') return json(response, 202, { id: process.env.OWNED_SERVE_RUN, status: 'running' });
  if (path.endsWith('/usage')) return json(response, 200, { totalTokens: 0 });
  if (path === '/api/projects' && request.method === 'GET') return json(response, 200, []);
  if (path === '/api/projects' && request.method === 'POST') return json(response, 201, { id: 'p', firstSession: { id: session } });
  if (path === '/api/sessions/' + session && request.method === 'PATCH') return json(response, 200, { id: session });
  return json(response, 404, { error: 'Unexpected ' + request.method + ' ' + path });
});
server.listen(Number(process.env.SCIENCE_AGENT_PORT), '127.0.0.1');
process.on('SIGTERM', () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`;

async function freePort(): Promise<number> {
  const socket = createServer();
  return new Promise<number>((done) => {
    socket.listen(0, "127.0.0.1", () => {
      const port = (socket.address() as AddressInfo).port;
      socket.close(() => done(port));
    });
  });
}

/** True while a process with this pid can still be signalled. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when nothing accepts connections on the port any more. */
async function portFree(port: number): Promise<boolean> {
  const socket = createServer();
  return new Promise<boolean>((done) => {
    socket.once("error", () => done(false));
    socket.listen(port, "127.0.0.1", () => socket.close(() => done(true)));
  });
}

type Outcome = { code: number; stdout: string; stderr: string };

type LabOptions = {
  /** `fail-setup` makes the session lookup answer 404 after the API is up. */
  mode?: "fail-setup";
  /** Path suffixes the child never answers, so the CLI waits on them. */
  hold?: string[];
  signal?: "SIGINT" | "SIGTERM";
  /** `startup` sends the signal once the child listens but before the CLI proceeds; `confirm` once it polls the Run after cancelling. */
  when?: "startup" | "confirm";
};

async function lab(t: TestContext, options: LabOptions = {}) {
  const port = await freePort();
  const directory = await mkdtemp(join(tmpdir(), "owned-run-serve-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  await writeFile(join(directory, "api.cjs"), childApi);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(SCIENCE_|SCIENTIFIC_ENVS$|NODE_OPTIONS$|OWNED_)/u.test(name)));
  const invoke = (extra: string[] = []) => new Promise<Outcome>((resolve, reject) => {
    const args = ["--import", import.meta.resolve("tsx"), repositoryPath("services/launcher/src/main.ts"),
      "run", "--host", "127.0.0.1", "--port", String(port), "--token", "owned-run-serve", "--data-dir", directory,
      "--serve", "--auto-approve", "--output", "jsonl", ...extra, "Calculate temperature."];
    const child = execFile(process.execPath, args, {
      cwd: directory, env: {
        ...env, SCIENCE_AGENT_API_ENTRYPOINT: join(directory, "api.cjs"),
        OWNED_SERVE_MODE: options.mode ?? "healthy", OWNED_SERVE_HOLD: (options.hold ?? []).join(","), OWNED_SERVE_SESSION: session, OWNED_SERVE_RUN: runId,
      }, timeout: 30_000, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
    if (!options.signal) return;
    // Send the signal once the CLI is in the phase under test, never before.
    const poll = setInterval(async () => {
      let fired = false;
      try {
        const requests = await readFile(join(directory, "api-requests"), "utf8");
        if (options.when === "startup") fired = requests.includes("GET /api/health");
        else fired = requests.includes("POST /api/sessions/" + session + "/runs/" + runId + "/cancel");
      } catch { /* the child has not written yet */ }
      if (!fired) return;
      clearInterval(poll);
      child.kill(options.signal!);
    }, 20);
    child.on("exit", () => clearInterval(poll));
  });
  const childPid = async () => Number(await readFile(join(directory, "api.pid"), "utf8"));
  const requests = async () => (await readFile(join(directory, "api-requests"), "utf8")).split("\n").filter(Boolean);
  return { port, directory, invoke, childPid, requests };
}

function lines(output: Outcome) {
  return output.stdout.trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as { type: string; [field: string]: unknown });
}

test("an API error during session setup stops the child API and exits 1", async (t) => {
  const fixture = await lab(t);
  const output = await fixture.invoke(["--session", missing]);
  assert.equal(output.code, 1, output.stderr);
  const error = lines(output).find((line) => line.type === "error");
  assert.equal(error?.code, "API_404", output.stdout);
  assert.equal(error?.sessionId, missing);
  const pid = await fixture.childPid();
  assert.equal(alive(pid), false, "the child API must be stopped on a setup error");
  assert.equal(await portFree(fixture.port), true, "the port must be released");
});

test("SIGINT during startup stops the child API and exits 130", async (t) => {
  const fixture = await lab(t, { signal: "SIGINT", when: "startup", hold: ["/api/projects"] });
  const output = await fixture.invoke();
  assert.equal(output.code, 130, output.stderr + output.stdout);
  const error = lines(output).find((line) => line.type === "error");
  assert.equal(error?.code, "INTERRUPTED", output.stdout);
  const pid = await fixture.childPid();
  assert.equal(alive(pid), false, "the child API must be stopped after Ctrl-C during startup");
  assert.equal(await portFree(fixture.port), true, "the port must be released");
});

test("SIGTERM during startup stops the child API and exits 143", async (t) => {
  const fixture = await lab(t, { signal: "SIGTERM", when: "startup", hold: ["/api/projects"] });
  const output = await fixture.invoke();
  assert.equal(output.code, 143, output.stderr);
  const pid = await fixture.childPid();
  assert.equal(alive(pid), false, "the child API must be stopped after SIGTERM during startup");
  assert.equal(await portFree(fixture.port), true, "the port must be released");
});

test("SIGINT while the child API holds /api/health stops the child API and exits 130", async (t) => {
  // The child listens but never answers the health probe. The early signal
  // handlers own that wait too: the probe is aborted, nothing else is started,
  // and the child is stopped on the way out instead of outliving the CLI.
  const fixture = await lab(t, { signal: "SIGINT", when: "startup", hold: ["/api/health"] });
  const output = await fixture.invoke();
  assert.equal(output.code, 130, output.stderr + output.stdout);
  const error = lines(output).find((line) => line.type === "error");
  assert.equal(error?.code, "INTERRUPTED", output.stdout);
  const pid = await fixture.childPid();
  assert.equal(alive(pid), false, "the child API must be stopped after Ctrl-C during a held health probe");
  assert.equal(await portFree(fixture.port), true, "the port must be released");
});

test("SIGTERM while a cancel is being confirmed stops the child API", async (t) => {
  // `--timeout` makes the CLI cancel on its own; the held status poll keeps it in
  // the confirmation phase, where the SIGTERM must still reach the cleanup.
  const fixture = await lab(t, { signal: "SIGTERM", when: "confirm", hold: ["/api/sessions/" + session + "/runs/" + runId] });
  const output = await fixture.invoke(["--timeout", "1500"]);
  // Whether the SIGTERM lands before or after the held poll times out, the Run
  // was asked to stop and the backend never confirmed it; the exit code is the
  // interrupt's (130) when the signal is seen, the timeout's (1) otherwise.
  assert.ok(output.code === 130 || output.code === 1, `unexpected exit code ${output.code}\n${output.stderr}${output.stdout}`);
  const record = lines(output).find((line) => line.type === "result");
  assert.ok(record?.status === "cancelled" || record?.status === "timed_out", output.stdout);
  assert.equal(record?.stopConfirmed, false, "the held poll never confirms the stop");
  assert.match(String(record?.stopConfirmReason), /poll failed/u, "the held status poll is cut off by its own request timeout");
  const pid = await fixture.childPid();
  assert.equal(alive(pid), false, "the child API must be stopped after SIGTERM during confirmation");
  assert.equal(await portFree(fixture.port), true, "the port must be released");
});
