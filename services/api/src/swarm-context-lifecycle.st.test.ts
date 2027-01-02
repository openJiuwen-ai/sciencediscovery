// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";
import { nativeArtifactFixture } from "./native-artifact.fixture.js";
import { modelToolText } from "../../../test/helpers/swarm-model-result.fixture.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;
type Message = { role: string; content: string; tool_call_id?: string };
const cutoff = { text: "An unfinished arithmetic fragment", finishReason: "length" };
const messages = (request: Record<string, unknown>) => request.messages as Message[];

async function runEvents(f: Fixture, runId: string) {
  const response = await f.api.request(`/api/sessions/${f.sessionId}/runs/${runId}/events?after=0`);
  assert.equal(response.status, 200);
  return (await response.json() as SessionRunEvent[]).map(entry => entry.event);
}

test("a provider authorization failure with overflow wording fails without resending the turn", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  f.wireReplies.set(0, { status: 401, text: "context_length_exceeded for the requested input" });
  const run = await f.settle(await f.start("Verify refusal of the owned provider credential."));
  assert.equal(run.status, "failed");
  assert.equal(f.modelRequests.length, 1);
  const events = await runEvents(f, run.id);
  assert.equal(events.filter(event => event.type === "run.failed").length, 1);
  assert.ok(!events.some(event => event.type === "run.completed"));
});

test("a final response without a tool call completes on Swarm without a synthetic next turn", { tags: ["agent:required"] }, async t => {
  const f = await agentArtifactFixture(t);
  const announcement = "Let me inspect the measurement file.";
  f.wireReplies.set(0, { text: announcement });
  const run = await f.settle(await f.start("Give an initial response about the setup."));
  assert.equal(run.status, "completed", run.error ?? "");
  assert.equal(f.modelRequests.length, 1);
  const events = await runEvents(f, run.id);
  assert.ok(!events.some(event => event.type === "turn.continued" || event.type === "tool.completed"));
  assert.ok(events.some(event => event.type === "run.completed" && event.message?.content.includes(announcement)));
});

test("Swarm returns an unfinished answer as recovery input and publishes only the completed answer", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  f.wireReplies.set(0, cutoff);
  f.wireReplies.set(1, { text: "The calibrated measurements total 26." });
  const run = await f.settle(await f.start("Summarize the independent measurements."));
  assert.equal(run.status, "completed", run.error ?? "");
  assert.equal(f.modelRequests.length, 2);
  const retry = messages(f.modelRequests[1]!);
  const feedback = retry.find(row => row.role === "user" && row.content.includes("[Output limit recovery 1/2;"));
  assert.ok(feedback?.content.includes(cutoff.text));
  assert.ok(!retry.some(row => row.role === "assistant" && row.content.includes(cutoff.text)));
  const completions = (await runEvents(f, run.id)).filter(event => event.type === "run.completed");
  assert.equal(completions.length, 1);
  assert.match(completions[0]?.message?.content ?? "", /total 26/);
});

test("a Swarm run that exhausts both output recovery attempts has no completed event", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  for (const index of [0, 1, 2]) f.wireReplies.set(index, cutoff);
  const run = await f.settle(await f.start("Try all bounded output continuations."));
  assert.equal(run.status, "failed");
  assert.match(run.error ?? "", /unrecovered output limit|max_tokens|output_recovery_exhausted/i);
  assert.equal(f.modelRequests.length, 3);
  assert.ok(messages(f.modelRequests[2]!).some(row => row.role === "user" && row.content.includes("[Output limit recovery 2/2;")));
  assert.ok(!(await runEvents(f, run.id)).some(event => event.type === "run.completed"));
});

test("Swarm output recovery carries the prior tool result and never repeats the completed read", { tags: ["swarm:required"] }, async t => {
  const f = await nativeArtifactFixture(t);
  const path = await f.upload("owned-read-before-recovery.txt", "Recorded amount 26");
  f.planned.push({ name: "read_file", arguments: { path }, id: "retained-read-result" });
  f.wireReplies.set(1, cutoff);
  f.wireReplies.set(2, { text: "The provided measurement is 26." });
  const run = await f.settle(await f.start("Return the measurement from the owned file."));
  assert.equal(run.status, "completed", run.error ?? "");
  assert.equal(f.modelRequests.length, 3);
  const receipt = messages(f.modelRequests[2]!).find(row => row.role === "tool" && row.tool_call_id === "retained-read-result");
  assert.ok(receipt);
  assert.equal(await modelToolText(receipt.content), "Recorded amount 26");
  const completed = (await runEvents(f, run.id)).filter(event => event.type === "tool.completed");
  assert.equal(completed.length, 1);
  assert.equal(completed[0]?.trace.id, "retained-read-result");
});
