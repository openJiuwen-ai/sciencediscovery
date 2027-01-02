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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TestContext } from "node:test";

import type { PermissionEpoch } from "@sciencediscovery/schema";

import { EgressGatewayRegistry } from "./egress-gateway.js";
import { appendBounded, executeShell, truncateHeadTail } from "./executor.js";
import { HostNpuJobBroker } from "./npu-broker.js";

const CJK = "汉";
const REPLACEMENT = "�";

function epoch(): PermissionEpoch {
  return {
    createdAt: new Date().toISOString(),
    environmentRevisionId: "rev-output",
    id: "epoch-output",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-output",
  };
}

/** The none provider fails closed even for the "none" network policy, so every run needs a real registry. */
function gatewaysFor(context: TestContext, dataDir: string): EgressGatewayRegistry {
  const gateways = new EgressGatewayRegistry(dataDir, () => undefined);
  context.after(() => gateways.close());
  return gateways;
}

async function workspace(context: TestContext): Promise<{ dataDir: string; workspaceRoot: string }> {
  const dataDir = await mkdtemp(resolve(tmpdir(), "sd-output-encoding-"));
  context.after(() => rm(dataDir, { force: true, recursive: true }));
  const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  return { dataDir, workspaceRoot };
}

function noneConfig(dataDir: string, maxOutputBytes = 1_000_000) {
  return {
    bwrapPath: "unused", dataDir, execTimeoutMs: 30_000, maxOutputBytes, maxWorkspaceBytes: 0,
    sandboxProvider: "none" as const,
  };
}

/** A host command that writes `text` to stdout without a trailing newline. */
function writes(repeat: number): string {
  return `'${process.execPath}' -e 'process.stdout.write("汉".repeat(${repeat}))'`;
}

async function run(context: TestContext, code: string, maxOutputBytes?: number) {
  const { dataDir, workspaceRoot } = await workspace(context);
  return executeShell(noneConfig(dataDir, maxOutputBytes), {
    agentId: "main", code, executionId: "output-encoding", permissionEpoch: epoch(), workspaceRoot,
  }, undefined, undefined, gatewaysFor(context, dataDir));
}

// 95 bytes of marker leave 54 for output, split into nine characters on each side.
function truncated(repeat: number): string {
  return `${CJK.repeat(9)}\n...[output truncated: exceeded 150 bytes; set SCIENCE_AGENT_MAX_OUTPUT_BYTES=0 to disable]...\n${CJK.repeat(9)}`;
}

// #2215: a pipe can end a chunk inside a multi-byte code point. Decoding each
// chunk on its own turned both halves into U+FFFD, so the result the model reads
// disagreed with the streamed log of the same execution.
test("a code point split across two chunks reaches the result whole", () => {
  const bytes = Buffer.from(CJK.repeat(5));
  const decoder = new StringDecoder("utf8");
  const first = appendBounded("", decoder.write(bytes.subarray(0, 2)), 100, 0);
  assert.equal(first.text, "", "an unfinished code point waits for the rest of itself");
  assert.equal(first.truncated, false);
  const second = appendBounded(first.text, decoder.write(bytes.subarray(2)), 100, 0);
  assert.equal(second.text, CJK.repeat(5));
  assert.equal(second.truncated, false);
  // A stream that ends inside a code point leaves exactly one replacement character.
  const cut = new StringDecoder("utf8");
  cut.write(bytes.subarray(0, 2));
  assert.equal(cut.end(), REPLACEMENT);
});

test("truncation keeps whole code points and stays within the byte budget", () => {
  const text = CJK.repeat(2000);
  const kept = truncateHeadTail(text, 150);
  assert.equal(kept, truncated(2000));
  assert.equal(kept.includes(REPLACEMENT), false);
  assert.equal(Buffer.byteLength(kept), 149);
  assert.ok(kept.startsWith(CJK.repeat(9)), kept.slice(0, 12));
  assert.ok(kept.endsWith(CJK.repeat(9)), kept.slice(-12));
  assert.match(kept, /output truncated: exceeded 150 bytes/u);

  // A budget too small for a single character keeps the marker alone rather
  // than a half of one, which used to decode to U+FFFD and exceed the budget.
  const narrow = truncateHeadTail(text, 100);
  assert.equal(narrow.includes(REPLACEMENT), false);
  assert.ok(Buffer.byteLength(narrow) <= 100, `${Buffer.byteLength(narrow)} bytes`);
  assert.match(narrow, /output truncated/u);

  // A cut that lands inside a four-byte sequence moves back to its start: 94
  // bytes of marker leave 11, which would split the second character of each side.
  const faces = truncateHeadTail("😀".repeat(50), 105);
  assert.equal(faces, `😀\n...[output truncated: exceeded 105 bytes; set SCIENCE_AGENT_MAX_OUTPUT_BYTES=0 to disable]...\n😀`);
  assert.equal(faces.includes(REPLACEMENT), false);

  // Text that already contains U+FFFD is passed through, not removed.
  assert.equal(truncateHeadTail(`a${REPLACEMENT}b`, 100), `a${REPLACEMENT}b`);
});

test("truncation of ASCII text is unchanged", () => {
  const text = "0123456789".repeat(30);
  const maxBytes = 200;
  const marker = "\n...[output truncated: exceeded 200 bytes; set SCIENCE_AGENT_MAX_OUTPUT_BYTES=0 to disable]...\n";
  const budget = maxBytes - Buffer.byteLength(marker);
  const head = Math.floor(budget / 2);
  const tail = budget - head;
  assert.equal(truncateHeadTail(text, maxBytes), text.slice(0, head) + marker + text.slice(text.length - tail));
  assert.equal(truncateHeadTail("short", 100), "short");
  assert.equal(truncateHeadTail("anything", 0), "anything");

  // The head used to end in the first two bytes of the character that follows.
  const mixed = `${"a".repeat(30)}${CJK}${"b".repeat(200)}`;
  const cut = truncateHeadTail(mixed, 160);
  const markerBytes = Buffer.byteLength("\n...[output truncated: exceeded 160 bytes; set SCIENCE_AGENT_MAX_OUTPUT_BYTES=0 to disable]...\n");
  const headBudget = Math.floor((160 - markerBytes) / 2);
  assert.equal(cut.includes(REPLACEMENT), false);
  assert.ok(cut.startsWith("a".repeat(Math.min(30, headBudget))), cut.slice(0, 40));
  assert.ok(Buffer.byteLength(cut) <= 160);
});

test("a long non-ASCII output reaches the result exactly as it was written", async (context) => {
  // 600 KB in three-byte characters: every 64 KiB pipe read ends inside one.
  const result = await run(context, writes(200_000));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, CJK.repeat(200_000));
});

test("an output over its byte budget is cut on code-point boundaries", async (context) => {
  const result = await run(context, writes(2000), 150);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, truncated(2000));
});

test("output that ends inside a code point is reported as one replacement character", async (context) => {
  const result = await run(context, "printf '\\346\\261'");
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.stdout, REPLACEMENT);
});

// The NPU broker keeps job logs through the same budget, with the same decoder.
test("an NPU job log keeps a long non-ASCII output whole", async (context) => {
  const { dataDir, workspaceRoot } = await workspace(context);
  const workloadConfigPath = resolve(dataDir, "workloads.json");
  await writeFile(workloadConfigPath, JSON.stringify({ workloads: [{
    // The character is spelled as an escape so the argument stays short enough
    // for Linux, which limits one argument to 128 KB.
    command: { args: ["-e", 'process.stdout.write("\\u6c49".repeat(200000))'], program: process.execPath },
    description: "Writes a long non-ASCII line to its log.",
    id: "test.utf8_log",
    label: "UTF-8 log",
    phase: "builtin",
  }] }));
  const broker = new HostNpuJobBroker({ dataDir, enabled: true, maxOutputBytes: 1_000_000, workloadConfigPath });
  await broker.submit({ jobId: "utf8-log", sessionId: "session-output", workloadId: "test.utf8_log", workspaceRoot });
  const deadline = Date.now() + 20_000;
  let job = broker.getJob("utf8-log");
  while (job?.state !== "succeeded" && job?.state !== "failed" && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 20));
    job = broker.getJob("utf8-log");
  }
  assert.equal(job?.state, "succeeded", String(job?.logs.stderr || job?.error || ""));
  assert.equal(job?.logs.stdout, CJK.repeat(200_000));
});
