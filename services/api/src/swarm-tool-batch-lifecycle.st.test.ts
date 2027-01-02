// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { ScientificArtifact, SessionRun, SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { nativeArtifactFixture } from "./native-artifact.fixture.js";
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

test("invalid provider tool arguments withhold the batch and a corrected sibling read proceeds", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  const header = await f.upload("valid.txt", "Supported observation");
  const invalid: Tool = { ...readFile(header, "partial-json"), rawArguments: '{"path":' };
  f.planned.push([invalid, readFile(header, "valid-json")]);
  const { messages } = await batch(f, [readFile(header, "corrected-json")]);
  const recovery = JSON.stringify(f.modelRequests[1]?.messages);
  assert.match(recovery, /Tool argument recovery 1\/2/);
  assert.match(recovery, /no tools from that response were executed/i);
  assert.doesNotMatch(recovery, /Supported observation/);
  assert.deepEqual(messages.map(row => [row.tool_call_id, row.content]), [["corrected-json", "Supported observation"]]);
});

test("a legacy retired tool name gets migration guidance in the model response and does not run", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  const existing = await f.upload("notes.txt", "Ordinary project note");
  f.planned.push([call("run_python", { code: "2 + 2" }, "legacy"), readFile(existing, "normal")]);
  const { messages } = await batch(f, [readFile(existing, "replacement")]);
  const recovery = JSON.stringify(f.modelRequests[1]?.messages);
  assert.match(recovery, /run_python.*removed/);
  assert.match(recovery, /Use run_shell/);
  assert.deepEqual(messages.map(row => [row.tool_call_id, row.content]), [["replacement", "Ordinary project note"]]);
  assert.equal(f.modelRequests.length, 3);
});

test("duplicate provider tool IDs reject the full batch before either write can affect the workspace", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  const saved = await sourceArtifact(f, "matching-evidence.txt", "One durable value");
  f.planned.push([copy(saved, "blocked-copy.txt", "repeated-id"), copy(saved, "blocked-other.txt", "repeated-id")]);
  const recovered = await batch(f, [copy(saved, "corrected-copy.txt", "unique-id")], "Publish one report from the owned source.");
  assert.ok(f.modelRequests.some(request => /duplicate tool call ID/i.test(JSON.stringify(request.messages))));
  assert.equal((await file(f, "blocked-copy.txt")).status, 404);
  assert.equal((await file(f, "blocked-other.txt")).status, 404);
  assert.match(recovered.messages[0]!.content, /corrected-copy\.txt/);
  assert.equal(await (await file(f, "corrected-copy.txt")).text(), "One durable value");
});

test("repeated-file guidance progresses from a warning to an explicit stop while different arguments still work", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  const path = await f.upload("loop-input.txt", "Header\nSecond reading\nTail");
  const repeats = Array.from({ length: 20 }, (_, index) => call("read_file", { path, limit: 1 }, `reading-${index + 1}`));
  const { admitted, messages } = await batch(f, [...repeats, call("read_file", { path, offset: 3, limit: 1 }, "different-page")]);
  // Parallel bridge calls can reach the guard in a different order than the
  // provider's ordered receipts. The attempt counts still cover the same set.
  const { differentPage, repeated } = selectLoopGuardReceipts(messages);
  assert.ok(differentPage);
  assert.equal(repeated.filter(row => /Header/u.test(row.content)).length, 9);
  assert.deepEqual(warningCounts(repeated), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  const stops = repeated.filter(row => row.content.includes('"TOOL_LOOP_DETECTED"'));
  assert.equal(stops.length, 1);
  // Model-facing content may include guidance after the JSON receipt.
  // Assert machine fields on the structured event, never on display text.
  const runEvents = await body<SessionRunEvent[]>(await f.api.request(`/api/sessions/${f.sessionId}/runs/${admitted.id}/events`), 200);
  const stopAttempts = runEvents.flatMap(({ event }) => {
    if (event.type !== "tool.completed") return [];
    const details = event.trace.details as { error?: { code?: string; attempts?: number } } | undefined;
    return details?.error?.code === "TOOL_LOOP_DETECTED" ? [details.error.attempts] : [];
  });
  assert.deepEqual(stopAttempts, [20]);
  assert.match(differentPage.content, /Tail/);
});
