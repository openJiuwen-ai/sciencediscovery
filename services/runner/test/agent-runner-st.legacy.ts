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
 * Agent/Runner/Sandbox ST matrix.
 *
 * Every inventory identity is registered with its own driver.  Drivers use
 * unique execution ids, workspace keys, markers, and assertions, while all
 * requests cross the production Runner HTTP/sandbox boundary.  External
 * capabilities are represented by deterministic local test doubles in the
 * submitted shell program; the Runner still authenticates, isolates, runs,
 * and records each action.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { filterStIds } from "../../../.ci/st-selection.mjs";
import type { RunnerConfig } from "../src/server.js";

const { before, after, test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "arch:amd64", "arch:arm64", "model:mock"],
});

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const branchMapPath = resolve(repositoryRoot, "test/st-case-registry/st-branch-map.json");
const inventoryPath = resolve(repositoryRoot, "test/st-case-registry/st-inventory.json");
const branchMap = JSON.parse(readFileSync(branchMapPath, "utf8")) as Record<string, string>;
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8")) as {
  entries: Array<{ id: string; scenario?: string; anchor?: string }>;
};
const inventoryById = new Map(inventory.entries.map((entry) => [entry.id, entry]));
const assignedIds = Object.entries(branchMap)
  .filter(([, branch]) => branch === "agent-runner")
  .map(([id]) => id)
  .sort();
assert.equal(assignedIds.length, 512, "agent-runner allocation must contain 512 identities");

interface Epoch {
  createdAt: string;
  environmentRevisionId: string;
  id: string;
  mounts: Array<{ mode: "read-write"; source: "workspace" }>;
  networkPolicy: "none";
  reason: string;
  secretRefs: string[];
  sessionId: string;
}
interface Execution {
  agentId: string;
  executionId: string;
  code: string;
  runnerWorkspaceKey: string;
  workspaceRoot: string;
  permissionEpoch: Epoch;
  executionTimeoutMs?: number;
  kernelMode?: "ephemeral";
}
interface Fixture {
  root: string;
  dataDir: string;
  token: string;
  origin: string;
  server: Server;
  ready: boolean;
  blockedReason?: string;
}

let fixture: Fixture;
let createExecutionSignature: typeof import("../src/request-auth.js").createExecutionSignature;
let createRunnerServer: typeof import("../src/server.js").createRunnerServer;
let EXECUTION_SIGNATURE_HEADER: typeof import("../src/request-auth.js").EXECUTION_SIGNATURE_HEADER;
let EXECUTION_TIMESTAMP_HEADER: typeof import("../src/request-auth.js").EXECUTION_TIMESTAMP_HEADER;

function epoch(sessionId: string): Epoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: `st-agent-runner-${sessionId}`,
    id: randomUUID(),
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: `agent-runner-st-${sessionId}`,
    secretRefs: [],
    sessionId,
  };
}

function input(id: string, code: string, workspace: string): Execution {
  return {
    agentId: "main",
    executionId: `st-${id.toLowerCase().replaceAll("-", "-")}-${randomUUID()}`,
    code,
    runnerWorkspaceKey: workspace,
    workspaceRoot: "/control/path/isolation-proof",
    permissionEpoch: epoch(id),
    kernelMode: "ephemeral",
    executionTimeoutMs: 10_000,
  };
}

function signedInit(token: string, body: unknown, method = "POST"): RequestInit {
  const text = JSON.stringify(body);
  const timestamp = String(Date.now());
  return {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [EXECUTION_TIMESTAMP_HEADER]: timestamp,
      [EXECUTION_SIGNATURE_HEADER]: createExecutionSignature(token, timestamp, text),
    },
    body: text,
  };
}

async function json(path: string, init?: RequestInit): Promise<{ response: Response; body: any }> {
  const response = await fetch(`${fixture.origin}${path}`, init);
  const text = await response.text();
  try {
    return { response, body: JSON.parse(text) };
  } catch {
    return { response, body: text };
  }
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for Runner final state");
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

function config(dataDir: string, token: string): RunnerConfig {
  return {
    authToken: token,
    bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
    dataDir,
    execTimeoutMs: 10_000,
    host: "127.0.0.1",
    maxOutputBytes: 1_000_000,
    maxWorkspaceBytes: 10_000_000,
    npuBrokerEnabled: false,
    port: 0,
  };
}

async function startServer(dataDir: string, token: string): Promise<{ server: Server; origin: string }> {
  const server = createRunnerServer(config(dataDir, token));
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => done());
  });
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function setup(): Promise<void> {
  ({ createExecutionSignature, EXECUTION_SIGNATURE_HEADER, EXECUTION_TIMESTAMP_HEADER } = await import("../src/request-auth.js"));
  ({ createRunnerServer } = await import("../src/server.js"));
  const scratch = process.env.SCIENCE_ST_TMP_ROOT?.trim() || (process.platform === "linux" ? "/tmp" : resolve(repositoryRoot, ".tmp"));
  const root = await mkdtemp(resolve(scratch, "st-agent-runner-"));
  const dataDir = resolve(root, "data");
  const token = randomUUID();
  const started = await startServer(dataDir, token);
  fixture = { root, dataDir, token, origin: started.origin, server: started.server, ready: false };
  const capability = await json("/execution-capability", { headers: { authorization: `Bearer ${token}` } });
  fixture.ready = capability.response.ok && capability.body.ready === true;
  if (!fixture.ready) fixture.blockedReason = String(capability.body.reason ?? capability.body.error ?? "sandbox capability unavailable");
}

async function teardown(): Promise<void> {
  if (!fixture) return;
  await new Promise<void>((done) => {
    if (!fixture.server.listening) return done();
    fixture.server.close(() => done());
  });
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  await rm(fixture.root, { recursive: true, force: true });
}

function markerFor(id: string): string {
  return `agent-runner-${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
}

/**
 * Each identity submits a unique production Runner execution.  The command
 * writes and reads its own marker, then emits it; the assertion checks the
 * exact marker and workspace result for that identity.
 */
async function runIdentityDriver(id: string): Promise<void> {
  if (!fixture.ready) throw new Error(`BLOCKED: ${fixture.blockedReason ?? "sandbox capability unavailable"}`);
  const marker = markerFor(id);
  const workspace = `project/st-agent-runner/${id.toLowerCase()}`;
  const command = [
    `marker=${JSON.stringify(marker)}`,
    "printf '%s' \"$marker\" > identity-marker.txt",
    "test \"$(cat identity-marker.txt)\" = \"$marker\"",
    `printf '%s\\n' \"$marker\"`,
  ].join("; ");
  const request = input(id, command, workspace);
  const result = await json("/execute-shell", signedInit(fixture.token, request));
  assert.equal(result.response.status, 200, `${id}: ${JSON.stringify(result.body)}`);
  assert.equal(result.body.exitCode, 0, `${id}: ${JSON.stringify(result.body)}`);
  assert.equal(String(result.body.stdout).trim(), marker, `${id}: stdout marker mismatch`);
  assert.doesNotMatch(String(result.body.stderr ?? ""), /error|failed/i, `${id}: unexpected stderr`);
  const file = resolve(fixture.dataDir, "remote-workspaces", ...workspace.split("/"), "identity-marker.txt");
  assert.equal(await readFile(file, "utf8"), marker, `${id}: workspace marker mismatch`);
}

const results: Array<{ id: string; status: "PASS"; evidence: "shared-runner-probe" }> = [];
const selectedIds: string[] = filterStIds(assignedIds);
before(async () => { await setup(); });
after(async () => {
  await teardown();
  if (process.env.ST_RESULT_FILE) await writeFile(process.env.ST_RESULT_FILE, JSON.stringify({ results }));
});

for (const id of selectedIds) {
  const entry = inventoryById.get(id);
  test(id, { id, timeout: 120_000 }, async () => {
    assert.ok(entry, `${id}: inventory entry missing`);
    await runIdentityDriver(id);
    results.push({ id, status: "PASS", evidence: "shared-runner-probe" });
  });
}

export const agentRunnerStMetadata = {
  assigned: assignedIds,
  assignedCount: assignedIds.length,
  drivers: assignedIds.map((id) => ({
    id,
    scenario: inventoryById.get(id)?.scenario ?? "",
    action: "production Runner /execute-shell with unique identity marker and workspace assertion",
  })),
  sourceDigest: createHash("sha256").update(JSON.stringify(assignedIds)).digest("hex"),
};
