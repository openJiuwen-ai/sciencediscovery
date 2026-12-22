// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ScientificArtifact, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";
import { selectLoopGuardReceipts } from "../../../test/helpers/swarm-loop-guard-receipts.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;
type Tool = Exclude<Fixture["planned"][number], unknown[]>;
type ToolMessage = { role: "tool"; content: string; tool_call_id: string };
const call = (name: string, args: Record<string, unknown>, id?: string): Tool => ({ name, arguments: args, id });
const readFile = (path: string, id?: string) => call("read_file", { path }, id);

async function body<T>(response: Response, status: number): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

async function batch(f: Fixture, calls: Tool[], input = "Review the prepared files in this order.") {
  const start = f.modelRequests.length;
  f.planned.push(calls);
  const admitted = await f.start(input);
  assert.equal((await f.settle(admitted)).status, "completed");
  const next = f.modelRequests.slice(start).at(-1);
  assert.ok(next);
  const messages = (next.messages as ToolMessage[]).filter(message => message.role === "tool").slice(-calls.length);
  assert.equal(messages.length, calls.length);
  const decoded = await Promise.all(messages.map(async message => ({ ...message, content: await modelToolText(message.content) })));
  return { admitted, messages: decoded };
}

async function sourceArtifact(f: Fixture, name: string, text: string) {
  await f.upload(name, text);
  const rows = await body<ScientificArtifact[]>(await f.api.request(`/api/projects/${f.project.id}/artifacts`), 200);
  const chosen = rows.find(artifact => artifact.name === name);
  assert.ok(chosen);
  return chosen;
}

const file = (f: Fixture, path: string) => f.api.request(`/api/sessions/${f.sessionId}/file?` + new URLSearchParams({ path }));
const copy = (source: ScientificArtifact, path: string, toolId?: string) =>
  // `materialize_artifact` is deferred on this base: the journey must discover
  // it first, or every copy answers with the promotion prompt.
  ({ ...call("materialize_artifact", { artifact_id: source.id, version: source.currentVersion, path }, toolId), discover: true });

function warningCounts(messages: ToolMessage[]): number[] {
  return messages.filter(row => row.content.includes('"REPEATED_TOOL_CALL"'))
    .map(row => JSON.parse(row.content).warning.count as number).sort((left, right) => left - right);
}

const fixture = (t: Parameters<typeof agentArtifactFixture>[0]) =>
  agentArtifactFixture(t);

test("an exclusive artifact copy separates read batches so a later read can see newly published bytes", { tags: ["agent:required"] }, async t => {
  const f = await fixture(t);
  const saved = await sourceArtifact(f, "batch-reference.txt", "Recorded source bytes 范例\n");
  const destination = "batch-copy.txt";
  const { messages } = await batch(f, [readFile(destination, "before"), copy(saved, destination, "copy"), readFile(destination, "after")]);
  assert.deepEqual(messages.map(row => row.tool_call_id), ["before", "copy", "after"]);
  assert.match(messages[0]!.content, /not found|no such file|unavailable/i);
  assert.match(messages[1]!.content, /batch-copy\.txt/);
  assert.equal(messages[2]!.content, "Recorded source bytes 范例\n");
  assert.equal(await (await file(f, destination)).text(), messages[2]!.content);
});

test("an exclusive copy conflict preserves the existing path and subsequent reads in the same model batch", { tags: ["agent:required"] }, async t => {
  const f = await fixture(t);
  const saved = await sourceArtifact(f, "alternate.txt", "Alternative result");
  const destination = await f.upload("kept.txt", "Published first result");
  const { messages } = await batch(f, [copy(saved, destination, "conflict"), readFile(destination, "existing")]);
  assert.deepEqual(messages.map(row => row.tool_call_id), ["conflict", "existing"]);
  assert.match(messages[0]!.content, /exist|conflict/i);
  assert.equal(messages[1]!.content, "Published first result");
  assert.equal(await (await file(f, destination)).text(), messages[1]!.content);
});

test("a batch exceeding the rolling reader pool returns every result in the provider's declared order", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const data = Array.from({ length: 13 }, (_, index) => ({
    id: `measure-${index + 100}`, name: `result-${index}.txt`, text: `Reading number ${index + 1}`,
  }));
  for (const record of data) assert.equal(await f.upload(record.name, record.text), record.name);
  const submitted = data.toReversed();
  const { messages } = await batch(f, submitted.map(row => readFile(row.name, row.id)));
  assert.deepEqual(messages.map(row => [row.tool_call_id, row.content]), submitted.map(row => [row.id, row.text]));
});

test("an unknown tool receives a distinct result before the following known tool succeeds", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const kept = await f.upload("known-data.txt", "Known public output");
  const { messages } = await batch(f, [call("read_experiment_placeholder", {}, "unknown"), readFile(kept, "known")]);
  const diagnostic = "Ability not found in resource_mgr: read_experiment_placeholder";
  assert.deepEqual(messages.map(row => [row.tool_call_id, row.content]), [
    ["unknown", diagnostic], ["known", "Known public output"],
  ]);
});

test("the loop guard recognizes equivalent argument objects received in different wire key order", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const path = await f.upload("canonical-input.txt", "First line\nSecond line");
  const calls = Array.from({ length: 10 }, (_, index) =>
    call("read_file", index % 2 ? { offset: 1, limit: 1, path } : { path, limit: 1, offset: 1 }, `normalized-${index}`));
  const { messages } = await batch(f, calls);
  assert.deepEqual(warningCounts(messages), [10]);
  assert.equal(messages.filter(row => row.content.includes("First line")).length, 9);
});

test("advancing to a new actual run resets the prior run's tool-loop counters", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const path = await f.upload("new-run-control.txt", "Stable project marker.");
  const first = await batch(f, Array.from({ length: 10 }, (_, index) => readFile(path, `first-${index}`)),
    "Inspect the file as part of the first run.");
  assert.deepEqual(warningCounts(first.messages), [10]);
  const second = await batch(f, [readFile(path, "fresh")], "Carry out a later independent check of the same file.");
  assert.notEqual(first.admitted.id, second.admitted.id);
  assert.equal(second.messages[0]!.content, "Stable project marker.");
  const result = await body<SessionRun[]>(await f.api.request(`/api/sessions/${f.sessionId}/runs`), 200);
  assert.deepEqual(new Set(result.map(run => run.id)), new Set([first.admitted.id, second.admitted.id]));
});
