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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "swarm:required"] });
import assert from "node:assert/strict";
import { importResearchPackage } from "@sciencediscovery/research-package";
import type { ChatMessage, SessionDetail, SessionRun } from "@sciencediscovery/schema";

import { nativeArtifactFixture } from "./native-artifact.fixture.js";

/** The desktop's own evolve continuation: the sentence it sends to carry a
 *  design past an automatic card. It is not something a person typed, and the
 *  whole point of the origin is that the stored turn says so. */
const CONTINUATION = "继续步骤 1/4。";

async function startTurn(
  fixture: Awaited<ReturnType<typeof nativeArtifactFixture>>,
  body: Record<string, unknown>,
): Promise<void> {
  const response = await fixture.api.request(`/api/sessions/${fixture.sessionId}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, await response.clone().text());
  // The response is the run's event stream and closes on its terminal frame;
  // reading it to the end is what guarantees the message was persisted.
  await response.text();
}

async function detail(fixture: Awaited<ReturnType<typeof nativeArtifactFixture>>): Promise<SessionDetail> {
  return await (await fixture.api.request(`/api/sessions/${fixture.sessionId}`)).json() as SessionDetail;
}

function userRows(messages: readonly ChatMessage[], content: string): ChatMessage[] {
  return messages.filter((message) => message.role === "user" && message.content === content);
}

test("a client continuation is stored with its own kind and still reaches the model", async (t) => {
  const fixture = await nativeArtifactFixture(t);
  await startTurn(fixture, { clientOrigin: "auto_continue", content: CONTINUATION });

  // The transcript records the turn, its content untouched, as the client's
  // own: no ordinary user message carries the sentence.
  const rows = userRows((await detail(fixture)).messages, CONTINUATION);
  assert.equal(rows.length, 1, "the turn is recorded once");
  assert.equal(rows[0]!.kind, "auto_continue_notice");

  // The turn the model reads is byte-identical to what it was before the
  // marker existed: the origin changes who the message belongs to, not the
  // prompt. Without this the design would stop advancing.
  const prompt = JSON.stringify(fixture.modelRequests.at(-1)?.messages ?? []);
  assert.ok(prompt.includes(CONTINUATION), "the model still receives the continuation sentence");

  // The queued run carries the origin too. The scheduler rebuilds the request
  // it executes from this record, so this is what makes the persisted kind
  // above possible; and the transcript reads it to know the question it leads
  // with is not the reader's own.
  const runs = await (await fixture.api.request(`/api/sessions/${fixture.sessionId}/runs`)).json() as SessionRun[];
  const run = runs.find((candidate) => candidate.prompt === CONTINUATION);
  assert.ok(run, "the run that carried the continuation is recorded");
  assert.equal(run.clientOrigin, "auto_continue");
});

test("the stalled-design origin is recorded as the same client turn", async (t) => {
  const fixture = await nativeArtifactFixture(t);
  await startTurn(fixture, { clientOrigin: "auto_resume", content: CONTINUATION });
  const rows = userRows((await detail(fixture)).messages, CONTINUATION);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "auto_continue_notice");
});

test("an unknown origin cannot hide a typed message from the transcript", async (t) => {
  // Only the two evolve endings are whitelisted. A request that claims some
  // other origin — or a near miss of a real one — is a person's message, so a
  // bug (or a hand-written request) cannot turn the reader's own turn into a
  // client notice, and cannot camouflage it as one either.
  const fixture = await nativeArtifactFixture(t);
  await startTurn(fixture, { clientOrigin: "auto_continue ", content: CONTINUATION });
  const rows = userRows((await detail(fixture)).messages, CONTINUATION);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "message");
});

test("the conversation export names the client's own turn instead of the reader", async (t) => {
  const fixture = await nativeArtifactFixture(t);
  await startTurn(fixture, { clientOrigin: "auto_continue", content: CONTINUATION });

  const response = await fixture.api.request(
    `/api/sessions/${fixture.sessionId}/conversation-export?format=markdown`,
  );
  assert.equal(response.status, 200);
  const markdown = await response.text();
  assert.ok(markdown.includes(`## Client (auto-continue)\n\n`), "the continuation has its own heading");
  assert.ok(markdown.includes(CONTINUATION), "the continuation is not silently dropped from the export");
  // The only user-role row in this conversation is the continuation: if the
  // export still printed a `User` section, it would be impersonating the reader.
  assert.ok(!markdown.includes("## User\n"), "the continuation is not exported as the reader's own turn");

  // It is not a Prompt, so a custom export cannot be scoped to it alone: that
  // selection would claim the reader asked for a sentence they never wrote.
  const session = await detail(fixture);
  const continuation = userRows(session.messages, CONTINUATION)[0]!;
  const custom = await fixture.api.request(
    `/api/sessions/${fixture.sessionId}/conversation-export?format=markdown&scope=custom&messageId=${encodeURIComponent(continuation.id)}`,
  );
  assert.equal(custom.status, 400);
});

test("the research package carries the marked turn with its kind", async (t) => {
  const fixture = await nativeArtifactFixture(t);
  await startTurn(fixture, { clientOrigin: "auto_continue", content: CONTINUATION });

  // `remapMessages` copies every field of a message, so the kind set at the
  // write is expected to travel into the package; this pins it rather than
  // assuming it.
  const exported = await fixture.api.request(
    `/api/projects/${fixture.project.id}/research-package?sessionId=${fixture.sessionId}&level=complete`,
  );
  assert.equal(exported.status, 200, await exported.clone().text());
  const records = importResearchPackage(Buffer.from(await exported.arrayBuffer())).records as {
    sessions: Array<{ messages: ChatMessage[] }>;
  };
  const restored = records.sessions.flatMap((session) => userRows(session.messages, CONTINUATION));
  assert.equal(restored.length, 1, "the marked turn is in the package once");
  assert.equal(restored[0]!.kind, "auto_continue_notice");
});
