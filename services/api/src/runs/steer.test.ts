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

import type { ChatMessage, SessionRun } from "@sciencediscovery/schema";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ApiStatusError } from "../http/api-status-error.js";
import type { SessionStore } from "../store.js";
import { steerSessionRun } from "./index.js";
import { getSteerInbox, registerSteerInbox, releaseSteerInbox, SteerInbox } from "./steer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });

const message = (id: string): ChatMessage => ({
  content: `steer ${id}`,
  createdAt: new Date().toISOString(),
  id,
  kind: "steer",
  role: "user",
  runId: "run-1",
});

test("an inbox marks a steer delivered once and keeps the rest pending", () => {
  const applied: ChatMessage[] = [];
  const inbox = new SteerInbox((messages) => applied.push(...messages));
  inbox.push(message("s1"));
  inbox.push(message("s2"));
  assert.equal(inbox.pending().length, 2);

  inbox.applied(["s1"]);
  assert.deepEqual(applied.map((entry) => entry.id), ["s1"]);
  assert.equal(inbox.pending().length, 1);
  assert.notEqual(inbox.all().find((entry) => entry.message.id === "s1")?.deliveredAt, undefined);

  // The same request may be retried; the run's stream reports the steer once.
  inbox.applied(["s1"]);
  assert.equal(applied.length, 1);
});

test("releasing an inbox stops accepting it and returns the undelivered steers", () => {
  const inbox = new SteerInbox(() => {});
  inbox.push(message("s1"));
  inbox.push(message("s2"));
  inbox.applied(["s1"]);
  registerSteerInbox("run-release", inbox);
  assert.equal(getSteerInbox("run-release"), inbox);

  const pending = releaseSteerInbox("run-release");
  assert.deepEqual(pending.map((entry) => entry.message.id), ["s2"]);
  assert.equal(getSteerInbox("run-release"), undefined);
});

function fakeStore(run: Partial<SessionRun>, options: { archived?: boolean; pendingPermission?: boolean } = {}) {
  const appended: unknown[][] = [];
  const published: unknown[] = [];
  const store = {
    dataDir: "/tmp/steer-test",
    assertSessionWritable: () => ({ archivedAt: options.archived ? "2026-12-14T00:00:00.000Z" : undefined }),
    getSessionRun: async () => ({ id: "run-1", sessionId: "session-1", status: "running", ...run }),
    listPermissionRequests: () => options.pendingPermission
      ? [{ id: "permission-1", state: "pending", sessionId: "session-1" }]
      : [],
    appendMessage: async (...args: unknown[]) => {
      appended.push(args);
      return {
        content: String(args[2]),
        createdAt: new Date().toISOString(),
        id: "steer-message",
        kind: args[6] as ChatMessage["kind"],
        role: "user",
        runId: args[9] as string | undefined,
      } satisfies ChatMessage;
    },
    appendSessionRunEvent: async (sessionId: string, runId: string, event: unknown) => {
      published.push(event);
      return { createdAt: new Date().toISOString(), event, runId, sequence: 1, sessionId };
    },
  };
  return { store: store as unknown as SessionStore, appended, published };
}

test("a steer is persisted, put on the run stream, and handed to the live inbox", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const { store, appended, published } = fakeStore({});
  try {
    const persisted = await steerSessionRun(store, "session-1", "run-1", "  correct the direction  ");
    assert.equal(persisted.content, "correct the direction");
    assert.equal(appended[0]?.[6], "steer");
    assert.equal(appended[0]?.[9], "run-1");
    assert.deepEqual(published, [{ message: persisted, type: "run.steered" }]);
    assert.deepEqual(inbox.all().map((entry) => entry.message.id), ["steer-message"]);
    assert.equal(inbox.pending().length, 1, "an accepted steer starts undelivered");
  } finally {
    releaseSteerInbox("run-1");
  }
});

async function refusal(promise: Promise<unknown>): Promise<ApiStatusError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ApiStatusError, "a refusal is an ApiStatusError");
    return error;
  }
  assert.fail("expected the steer to be refused");
}

test("a steer is refused when the run cannot take one", async () => {
  const cases: Array<{ options: { archived?: boolean; pendingPermission?: boolean }; reason: string; run: Partial<SessionRun>; status: number }> = [
    { run: { status: "completed" }, reason: "not_running", status: 409, options: {} },
    { run: { status: "running", configurationWait: true }, reason: "waiting", status: 409, options: {} },
    { run: { status: "running", blockedReason: { kind: "permission", requestId: "permission-1" } }, reason: "waiting", status: 409, options: {} },
    { run: { status: "running" }, reason: "session_read_only", status: 409, options: { archived: true } },
  ];
  for (const item of cases) {
    const { store } = fakeStore(item.run, item.options);
    const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "steer"));
    assert.equal(failure.statusCode, item.status);
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, item.reason);
  }
});

test("a steer is refused when the executor has no live inbox", async () => {
  const { store } = fakeStore({});
  const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "steer"));
  assert.equal(failure.code, "STEER_NOT_ACCEPTED");
  assert.equal((failure.details as { reason?: string } | undefined)?.reason, "unsupported_backend");
});

test("a steer is refused when empty or too long", async () => {
  const { store } = fakeStore({});
  assert.equal((await refusal(steerSessionRun(store, "session-1", "run-1", "  "))).code, "STEER_INVALID");
  assert.equal((await refusal(steerSessionRun(store, "session-1", "run-1", "x".repeat(2_001)))).code, "STEER_INVALID");
});
