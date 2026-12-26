// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { SessionRunEvent } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;
type Message = { role: string; content: string; tool_call_id?: string };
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
