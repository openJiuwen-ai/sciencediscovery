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
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRequestError, type ModelEndpoint } from "@sciencediscovery/model";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { SessionStore } from "../store.js";
import { handlePlatformCompletion } from "./platform-completion.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("background completions resolve the current default and credentials without a run, including after reload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "platform-model-"));
  let store = new SessionStore(dir);
  await store.load();
  const firstKey = randomUUID(), secondKey = randomUUID();
  const first = await store.createModel({ name: "First", model: "first", baseUrl: "https://first.example/v1", apiToken: firstKey });
  const second = await store.createModel({ name: "Second", model: "second", baseUrl: "https://second.example/v1",
    apiProtocol: "anthropic-messages", apiToken: secondKey });
  const seen: ModelEndpoint[] = [];
  const server = createServer((request, response) => {
    void handlePlatformCompletion(request, response, store, async (endpoint, _prompt, _history, _tools, _policy, _signal, callbacks) => {
      seen.push(endpoint);
      callbacks?.onTextDelta?.("Scheduled work completed.");
      return { assistantMessage: { role: "assistant", content: "Scheduled work completed." }, toolCalls: [] };
    }).catch(error => { response.writeHead(500); response.end(String(error)); });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/chat/completions`;
  const invoke = (stream = false) => fetch(url, { method: "POST", body: JSON.stringify({
    model: "sciencediscovery-default", messages: [{ role: "user", content: "Scheduled task" }], stream,
  }) });
  try {
    await store.replaceGlobalSettings({ modelId: first.id });
    const json = await invoke();
    assert.equal(json.status, 200);
    assert.equal(((await json.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content, "Scheduled work completed.");
    await store.replaceGlobalSettings({ modelId: second.id });
    const sse = await invoke(true);
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
    const chunks = await sse.text();
    assert.match(chunks, /Scheduled work completed/);
    assert.match(chunks, /data: \[DONE\]/);
    await store.whenWritesSettle();
    store.close();
    store = new SessionStore(dir);
    await store.load();
    const reloaded = await invoke();
    assert.equal(reloaded.status, 200);
    await reloaded.text();
    assert.deepEqual(seen.map(endpoint => [endpoint.model, endpoint.apiToken, endpoint.apiProtocol]), [
      ["first", firstKey, "openai-chat-completions"], ["second", secondKey, "anthropic-messages"], ["second", secondKey, "anthropic-messages"],
    ]);
  } finally {
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    await store.whenWritesSettle();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a scheduled call that meets a rotated credential retries with the token the client wrote", async () => {
  const dir = await mkdtemp(join(tmpdir(), "platform-rotated-"));
  const store = new SessionStore(dir);
  await store.load();
  const original = "scheduled-original-key", renewed = "scheduled-renewed-key";
  const model = await store.createModel({ name: "Credits", model: "credits", baseUrl: "https://credits.example/v1", apiToken: original });
  await store.replaceGlobalSettings({ modelId: model.id });
  const seen: string[] = [];
  const server = createServer((request, response) => {
    void handlePlatformCompletion(request, response, store, async (endpoint) => {
      seen.push(String((endpoint as { apiToken?: string }).apiToken ?? ""));
      if (seen.length === 1) {
        // The browser writes the renewed token while this call is in flight.
        await store.updateModel(model.id, {
          name: model.name, model: model.model, baseUrl: model.baseUrl, apiToken: renewed,
        });
        throw new ModelRequestError('Model request failed with status 401: {"error":{"code":"invalid_token"}}', 401);
      }
      return { assistantMessage: { role: "assistant", content: "Scheduled work completed." }, toolCalls: [] };
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "sciencediscovery-default", messages: [{ role: "user", content: "Scheduled task" }] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(seen, [original, renewed],
      "the retry must present the credential the client just rotated in");
  } finally {
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    await store.whenWritesSettle();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unavailable global default returns 503 without a provider request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "platform-unconfigured-"));
  const store = new SessionStore(dir);
  await store.load();
  const server = createServer((request, response) => {
    void handlePlatformCompletion(request, response, store, async () => {
      assert.fail("an unconfigured model must not be called");
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}`, { method: "POST", body: "{}" });
    assert.equal(response.status, 503);
    assert.match(await response.text(), /global default model/);
  } finally {
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    await store.whenWritesSettle();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
