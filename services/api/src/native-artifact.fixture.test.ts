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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { nativeArtifactFixture, waitFor } from "./native-artifact.fixture.js";

const tools = [{ type: "function", function: { name: "tool_search" } }];
const messages = (prompt: string, receipt?: { id: string; content: string }) => [
  { role: "user", content: prompt },
  ...(receipt ? [
    { role: "assistant", content: "", tool_calls: [{ id: receipt.id, type: "function", function: { name: "declare_artifact", arguments: "{}" } }] },
    { role: "tool", tool_call_id: receipt.id, content: receipt.content },
  ] : []),
];

async function completion(modelUrl: string, prompt: string, receipt?: { id: string; content: string }) {
  const response = await fetch(`${modelUrl}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "owned-native", stream: true, messages: messages(prompt, receipt), tools }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.text();
}

test("concurrent sessions keep planned turns, discovery attempts and model receipts isolated", async t => {
  const f = await nativeArtifactFixture(t, {}, undefined, undefined, { discoverDeferredTools: true });
  const leftPrompt = "Declare the first owned calibration artifact.";
  const rightPrompt = "Declare the second owned calibration artifact.";
  f.planned.push(
    { id: "left-declaration", name: "declare_artifact", arguments: { path: "left.txt", name: "left.md" }, prompt: leftPrompt, session: "session-left" },
    { id: "right-declaration", name: "declare_artifact", arguments: { path: "right.txt", name: "right.md" }, prompt: rightPrompt, session: "session-right" },
  );
  f.control.hold = true;
  const leftFirst = completion(f.modelUrl, leftPrompt);
  const rightFirst = completion(f.modelUrl, rightPrompt);
  try {
    await waitFor(async () => f.pending.length, count => count === 2);
  } finally {
    f.control.hold = false;
    f.release();
  }
  const [leftDiscovery, rightDiscovery] = await Promise.all([leftFirst, rightFirst]);
  assert.match(leftDiscovery, /"name":"tool_search"/u);
  assert.match(leftDiscovery, /select:declare_artifact/u);
  assert.match(rightDiscovery, /"name":"tool_search"/u);
  assert.match(rightDiscovery, /select:declare_artifact/u);
  assert.equal(f.planned.length, 2, "discovery must not consume either session's planned turn");

  const leftCall = await completion(f.modelUrl, leftPrompt);
  assert.match(leftCall, /"id":"left-declaration"/u);
  assert.doesNotMatch(leftCall, /right-declaration/u);
  assert.equal(f.planned.length, 1, "session-right's planned turn must still be queued");

  // Session-left's final receipt-bearing request arrives while session-right's
  // planned turn is still pending. It must stay in session-left's log instead
  // of borrowing session-right's queued plan and session identity.
  await completion(f.modelUrl, leftPrompt, { id: "left-declaration", content: "left receipt" });
  const leftRequests = f.modelRequestsFor("session-left");
  const rightRequests = f.modelRequestsFor("session-right");
  assert.equal(leftRequests.length, 3);
  assert.equal(rightRequests.length, 1);
  assert.ok(leftRequests.every(request => JSON.stringify(request.messages).includes(leftPrompt)));
  assert.match(JSON.stringify(leftRequests.at(-1)?.messages), /left receipt/u);
  assert.doesNotMatch(JSON.stringify(rightRequests.at(-1)?.messages), /left receipt/u);
  assert.equal(f.planned.length, 1, "the unmatched receipt must not consume session-right's plan");

  const rightCall = await completion(f.modelUrl, rightPrompt);
  assert.match(rightCall, /"id":"right-declaration"/u);
  assert.doesNotMatch(rightCall, /left-declaration/u);
  assert.deepEqual(f.planned, []);
  await completion(f.modelUrl, rightPrompt, { id: "right-declaration", content: "right receipt" });
  assert.equal(leftRequests.length, 3);
  assert.equal(rightRequests.length, 3);
  assert.ok(rightRequests.every(request => JSON.stringify(request.messages).includes(rightPrompt)));
  assert.match(JSON.stringify(rightRequests.at(-1)?.messages), /right receipt/u);
  assert.doesNotMatch(JSON.stringify(rightRequests.at(-1)?.messages), /left receipt/u);
  assert.equal(f.modelRequests.length, 6, "the legacy global request log remains chronological");
});
