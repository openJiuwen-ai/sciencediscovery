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
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChatMessage, SessionRun } from "@sciencediscovery/schema";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";

import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ApiStatusError } from "../http/api-status-error.js";
import { isRunnableQueuedRun, SessionStore, SessionStoreHttpError, type SessionStore as SteerStore } from "../store.js";
import { deliverSessionRunBySteer, isSteerReplayable, RECOVERY_INTERRUPTION_REASON, recoverSessionRuns, rejectUndeliveredSteers, replayableMessages, steerManifestMessages, steerSessionRun, type EvolveRuntimeFactory } from "./index.js";
import { getSteerInbox, MAX_STEER_CHARS_PER_RUN, registerSteerInbox, releaseSteerInbox, SteerInbox, type SteerEntry } from "./steer.js";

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

function fakeStore(run: Partial<SessionRun>, options: {
  annotations?: Array<{ artifactLogicalName: string; artifactVersionId: string; createdAt: string; id: string; note: string; sessionId: string; status: "attached" | "pending"; x: number; y: number }>;
  archived?: boolean;
  appendGate?: { at: number; entered: () => void; release: Promise<void> };
  closeInboxOnAppend?: boolean;
  failEventPublish?: boolean;
  markRejects?: boolean;
  pendingPermission?: boolean;
  runs?: SessionRun[];
} = {}) {
  const appended: unknown[][] = [];
  const published: unknown[] = [];
  const rejected: string[] = [];
  const session = { archivedAt: options.archived ? "2026-12-14T00:00:00.000Z" : undefined };
  const store = {
    dataDir: "/tmp/steer-test",
    getSession: () => session,
    assertSessionWritable: () => {
      // The real store throws this bare 409 for an archived Session; the route
      // must answer its own coded refusal before reaching it.
      if (options.archived) throw new SessionStoreHttpError("Session is archived and read-only", 409);
      return session;
    },
    getSessionRun: async () => ({ id: "run-1", sessionId: "session-1", status: "running", ...run }),
    listPermissionRequests: () => options.pendingPermission
      ? [{ id: "permission-1", state: "pending", sessionId: "session-1" }]
      : [],
    appendMessage: async (...args: unknown[]) => {
      appended.push(args);
      if (options.appendGate?.at === appended.length) {
        options.appendGate.entered();
        await options.appendGate.release;
      }
      if (options.closeInboxOnAppend) releaseSteerInbox("run-1");
      const references = Array.isArray(args[4]) ? args[4] as ChatMessage["references"] : undefined;
      const annotationIds = Array.isArray(args[5]) ? args[5] as string[] : undefined;
      const attached = annotationIds?.length
        ? (options.annotations ?? []).filter((annotation) => annotationIds.includes(annotation.id))
          .map((annotation) => ({ ...annotation, status: "attached" as const }))
        : undefined;
      return {
        content: String(args[2]),
        createdAt: new Date().toISOString(),
        id: `steer-message-${appended.length}`,
        kind: args[6] as ChatMessage["kind"],
        ...(attached?.length ? { annotations: attached } : {}),
        ...(references?.length ? { references: structuredClone(references) } : {}),
        role: "user",
        runId: args[9] as string | undefined,
      } satisfies ChatMessage;
    },
    appendSessionRunEvent: async (sessionId: string, runId: string, event: unknown) => {
      if (options.failEventPublish) throw new Error("run event store unavailable");
      published.push(event);
      return { createdAt: new Date().toISOString(), event, runId, sequence: 1, sessionId };
    },
    markSteerRejected: async (_sessionId: string, messageId: string) => {
      if (options.markRejects) throw new Error("message store unavailable");
      rejected.push(messageId);
    },
    listArtifactAnnotations: () => structuredClone(options.annotations ?? []),
    listSessionRuns: async () => options.runs ?? [],
    updateSessionRun: async (_sessionId: string, runId: string, changes: Partial<SessionRun>) => {
      const current = (options.runs ?? []).find((entry) => entry.id === runId);
      return { ...(current ?? { id: runId, sessionId: "session-1" }), ...changes } as SessionRun;
    },
  };
  return { appended, published, rejected, store: store as unknown as SteerStore };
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
    assert.deepEqual(inbox.all().map((entry) => entry.message.id), ["steer-message-1"]);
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

test("a steer is refused when empty", async () => {
  const { store } = fakeStore({});
  assert.equal((await refusal(steerSessionRun(store, "session-1", "run-1", "  "))).code, "STEER_INVALID");
});

test("a long steer is accepted while the run's budget allows it", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const { store } = fakeStore({});
  try {
    const text = "x".repeat(5_000);
    const persisted = await steerSessionRun(store, "session-1", "run-1", text);
    assert.equal(persisted.content.length, 5_000);
  } finally {
    releaseSteerInbox("run-1");
  }
});

test("the run refuses a ninth steer", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const { appended, store } = fakeStore({});
  try {
    for (let index = 0; index < 8; index += 1) {
      await steerSessionRun(store, "session-1", "run-1", `steer ${index}`);
    }
    const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "one too many"));
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "too_many");
    assert.equal(appended.length, 8, "the refusal happens before the message is stored");
  } finally {
    releaseSteerInbox("run-1");
  }
});

test("the run refuses a steer that would overflow its character budget", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const { appended, store } = fakeStore({});
  try {
    await steerSessionRun(store, "session-1", "run-1", "x".repeat(12_000));
    const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "y".repeat(5_000)));
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "too_large");
    assert.equal(appended.length, 1);
  } finally {
    releaseSteerInbox("run-1");
  }
});

test("the steer budget counts model-facing promptContent and sums it across entries", () => {
  const inbox = new SteerInbox(() => {});
  const expanded = "x".repeat(MAX_STEER_CHARS_PER_RUN - 10);
  const first = { ...message("s1"), content: "short" };
  assert.equal(inbox.acceptance("short", expanded), undefined, "the expanded text fits when it is the only steer");
  assert.equal(inbox.push(first, expanded), true);
  assert.equal(inbox.acceptance("short", "y".repeat(11)), "too_large",
    "the budget sums the stored model-facing text, not the short body");
  assert.equal(inbox.push({ ...message("s2"), content: "short" }, "y".repeat(11)), false);
  assert.equal(inbox.pending().length, 1, "the over-budget steer is not accepted");
});

test("a steer with expanded references is refused before writing when its model-facing text exceeds the budget", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const { appended, store } = fakeStore({});
  const references = [{ id: "long-file", kind: "workspace_file" as const, label: "long.txt", path: "x".repeat(20_000) }];
  try {
    const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "short", { references }));
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "too_large");
    assert.equal(appended.length, 0, "an over-budget steer is refused before the message is persisted");
    assert.equal(inbox.all().length, 0);
  } finally {
    releaseSteerInbox("run-1");
  }
});

test("a budget filled while a steer with expanded references is being written reports too_large, not run-ended", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const existing = { ...message("existing"), content: "short" };
  assert.equal(inbox.push(existing, "e".repeat(10_000)), true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { appended, published, rejected, store } = fakeStore({}, {
    appendGate: { at: 1, entered: entered.resolve, release: release.promise },
  });
  const references = [{ id: "long-file", kind: "workspace_file" as const, label: "long.txt", path: "x".repeat(3_000) }];
  try {
    const pending = steerSessionRun(store, "session-1", "run-1", "short", { references });
    await entered.promise;
    // Another steer fills the model-facing budget while this one is being
    // persisted. The incoming body is still short, so only the expanded text
    // crosses the limit when push re-checks it.
    const raced = { ...message("raced"), content: "short" };
    assert.equal(inbox.push(raced, "r".repeat(4_000)), true);
    release.resolve();
    const failure = await refusal(pending);
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "too_large");
    assert.equal(appended.length, 1, "the attempt was persisted before the race was discovered");
    assert.deepEqual(rejected, ["steer-message-1"], "the refused attempt is marked rejected, not delivered");
    assert.deepEqual(published, [], "a refused steer is not announced on the run stream");
  } finally {
    release.resolve();
    releaseSteerInbox("run-1");
  }
});

test("a failed run.steered write still answers with the accepted steer", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const { published, store } = fakeStore({}, { failEventPublish: true });
  try {
    const persisted = await steerSessionRun(store, "session-1", "run-1", "steer");
    assert.equal(persisted.content, "steer");
    assert.deepEqual(published, []);
    assert.equal(inbox.pending().length, 1, "the live inbox still carries it");
  } finally {
    releaseSteerInbox("run-1");
  }
});

test("a steer is refused when the inbox closes while the message is written", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const { rejected, store, published } = fakeStore({}, { closeInboxOnAppend: true });
  const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "late steer"));
  assert.equal(failure.code, "STEER_NOT_ACCEPTED");
  assert.equal((failure.details as { reason?: string } | undefined)?.reason, "not_deliverable");
  assert.deepEqual(rejected, ["steer-message-1"]);
  assert.deepEqual(published, [], "a rejected steer is not announced as steered");
});

test("a real archived store answers the stable STEER_NOT_ACCEPTED reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "steer-store-"));
  const store = new SessionStore(root);
  await store.load();
  try {
    const project = await store.createProject("Steer store");
    const session = await store.createSession(project.id, "Archived", {}, {}, { allowUnconfiguredModel: true });
    await store.archiveSession(session.id);
    const failure = await refusal(steerSessionRun(store, session.id, "run-1", "steer"));
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "session_read_only");
  } finally {
    store.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("a rejected steer is not replayed into the next run's prompt", () => {
  const rejected = { ...message("steer-1"), kind: "steer" as const, steerStatus: "rejected" as const };
  const delivered = { ...message("steer-2"), kind: "steer" as const };
  const question = { ...message("question"), kind: "message" as const };
  assert.equal(isSteerReplayable(rejected), false);
  assert.equal(isSteerReplayable(delivered), true);
  assert.equal(isSteerReplayable(question), true);
  assert.deepEqual(replayableMessages([rejected, delivered, question]).map((entry) => entry.id),
    [delivered.id, question.id], "both history readers use the same filtered list");
  assert.deepEqual(replayableMessages([question]).map((entry) => entry.id), [question.id]);
});

test("a failed rejection mark does not abort teardown or ask for a queue fallback", async () => {
  const { published, store } = fakeStore({}, { markRejects: true });
  const entry: SteerEntry = { message: message("steer-1") };
  await rejectUndeliveredSteers(store, "session-1", "run-1", [entry]);
  assert.deepEqual(published, [], "no rejection notice when the mark failed");
});

test("a rejected steer survives the message store round trip", async () => {
  const root = await mkdtemp(join(tmpdir(), "steer-replay-store-"));
  const store = new SessionStore(root);
  await store.load();
  try {
    const project = await store.createProject("Steer replay");
    const session = await store.createSession(project.id, "Steer", {}, {}, { allowUnconfiguredModel: true });
    const stored = await store.appendMessage(session.id, "user", "steer text", undefined, undefined,
      undefined, "steer", undefined, undefined, "run-1");
    await store.markSteerRejected(session.id, stored.id);
    const reread = (await store.readMessages(session.id)).find((message) => message.id === stored.id);
    assert.equal(reread?.steerStatus, "rejected", "the flag is durable, not just in memory");
  } finally {
    store.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("a delivered rejection marks the message and publishes the notice", async () => {
  const { published, rejected, store } = fakeStore({});
  const entry: SteerEntry = { message: message("steer-1") };
  await rejectUndeliveredSteers(store, "session-1", "run-1", [entry]);
  assert.deepEqual(rejected, ["steer-1"]);
  assert.deepEqual(published, [{
    content: "steer steer-1",
    messageId: "steer-1",
    reason: "run_ended",
    type: "run.steer.rejected",
  }]);
});

test("a consumed queued row is requeued when its steer never reached a model request", async () => {
  const entry: SteerEntry = { message: message("steer-queued-1") };
  const queued = {
    id: "queued-run",
    queueOrder: 1,
    sessionId: "session-1",
    status: "cancelled",
    consumedByRunId: "run-1",
    finishedAt: "2026-12-27T00:00:00.000Z",
    userMessageId: "steer-queued-1",
  } as unknown as SessionRun;
  const { published, rejected, store } = fakeStore({}, { runs: [queued] });
  await rejectUndeliveredSteers(store, "session-1", "run-1", [entry]);
  assert.deepEqual(rejected, ["steer-queued-1"]);
  assert.ok(published.some((event) => {
    const record = event as { run?: SessionRun; status?: string; type?: string };
    return record.type === "run.status"
      && record.status === "queued"
      && record.run?.id === "queued-run"
      && record.run.consumedByRunId === undefined
      && record.run.userMessageId === undefined
      && record.run.deliveryMessageId === undefined
      && record.run.sendNowRequestedAt === undefined
      && record.run.directSend === true;
  }), "the row is put back in the queue as a fresh message that runs even after Stop");
  assert.ok(published.some((event) => (event as { type?: string }).type === "run.steer.rejected"));
});

test("a budget taken during appendMessage reports too_many, not run-ended", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { store } = fakeStore({}, { appendGate: { at: 8, entered: entered.resolve, release: release.promise } });
  try {
    for (let index = 0; index < 7; index += 1) {
      await steerSessionRun(store, "session-1", "run-1", `steer ${index}`);
    }
    const eighth = steerSessionRun(store, "session-1", "run-1", "eighth");
    await entered.promise;
    // The ninth reaches the inbox while the eighth is still being written and
    // takes the last slot. The eighth's own push then fails on the count.
    await steerSessionRun(store, "session-1", "run-1", "ninth");
    release.resolve();
    const failure = await refusal(eighth);
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "too_many");
    assert.equal(inbox.isClosed(), false, "the run is still alive");
  } finally {
    release.resolve();
    releaseSteerInbox("run-1");
  }
});


/** A minimal stateful store for the steer-delivery race cases: the run rows
 *  and messages are real records the test can inspect between awaits, and the
 *  hooks let a case make the running turn end or the scheduler start the row
 *  at the worst moment. */
function steerDeliveryRaceStore(hooks: {
  onAppend?: (runs: Map<string, SessionRun>, messages: ChatMessage[]) => Promise<void> | void;
  onEvent?: (event: { type?: string }, runs: Map<string, SessionRun>, messages: ChatMessage[], store: SteerStore) => Promise<void> | void;
} = {}) {
  const now = new Date().toISOString();
  const active = {
    annotationIds: [],
    createdAt: now,
    id: "active-run",
    prompt: "Active turn",
    queueOrder: 1,
    references: [],
    sessionId: "session-1",
    settingsSnapshot: {},
    status: "running",
  } as unknown as SessionRun;
  const target = {
    annotationIds: [],
    createdAt: now,
    id: "queued-run",
    prompt: "Requeue after rejected steer",
    queueOrder: 2,
    references: [],
    sessionId: "session-1",
    settingsSnapshot: {},
    status: "queued",
  } as unknown as SessionRun;
  const runs = new Map<string, SessionRun>([[active.id, active], [target.id, target]]);
  const messages: ChatMessage[] = [];
  const events: unknown[] = [];
  const session = { id: "session-1" };
  const store = {
    dataDir: "/tmp/steer-delivery-race",
    getSession: (sessionId: string) => sessionId === "session-1" ? session : undefined,
    assertSessionWritable: () => session,
    getSessionRun: async (_sessionId: string, runId: string) => {
      const run = runs.get(runId);
      return run === undefined ? undefined : structuredClone(run);
    },
    listSessionRuns: async () => [...runs.values()].map((run) => structuredClone(run)),
    listPermissionRequests: () => [],
    appendMessage: async (...args: unknown[]) => {
      if (hooks.onAppend) await hooks.onAppend(runs, messages);
      const message: ChatMessage = {
        content: String(args[2]),
        createdAt: new Date().toISOString(),
        id: typeof args[10] === "string" ? args[10] : `message-${messages.length + 1}`,
        kind: args[6] as ChatMessage["kind"],
        role: args[1] as ChatMessage["role"],
        ...(typeof args[9] === "string" ? { runId: args[9] } : {}),
      };
      messages.push(message);
      return structuredClone(message);
    },
    appendSessionRunEvent: async (sessionId: string, runId: string, event: { type?: string }) => {
      events.push({ event, runId, sessionId });
      if (hooks.onEvent) await hooks.onEvent(event, runs, messages, store as unknown as SteerStore);
      return { createdAt: new Date().toISOString(), event, runId, sequence: events.length, sessionId };
    },
    markSteerRejected: async (_sessionId: string, messageId: string) => {
      const message = messages.find((entry) => entry.id === messageId);
      if (message) message.steerStatus = "rejected";
    },
    claimSessionRunForSteerDelivery: async (
      _sessionId: string, runId: string, consumedByRunId: string, messageId: string,
    ) => {
      const run = runs.get(runId);
      if (!run || run.status !== "queued" || run.userMessageId !== undefined
        || run.deliveryMessageId !== undefined || run.consumedByRunId !== undefined) return undefined;
      delete run.sendNowRequestedAt;
      delete run.deliveryMessageId;
      run.consumedByRunId = consumedByRunId;
      run.finishedAt = new Date().toISOString();
      run.status = "cancelled";
      run.userMessageId = messageId;
      return structuredClone(run);
    },
    releaseSessionRunSteerDeliveryClaim: async (
      _sessionId: string, runId: string, consumedByRunId: string, messageId: string,
    ) => {
      const run = runs.get(runId);
      if (!run || run.status !== "cancelled" || run.consumedByRunId !== consumedByRunId
        || run.userMessageId !== messageId) return undefined;
      delete run.consumedByRunId;
      delete run.deliveryMessageId;
      delete run.finishedAt;
      delete run.sendNowRequestedAt;
      delete run.userMessageId;
      run.status = "queued";
      return structuredClone(run);
    },
    updateSessionRun: async (_sessionId: string, runId: string, changes: Partial<SessionRun>) => {
      const run = runs.get(runId);
      if (!run) throw new Error("Run not found");
      const next = { ...run, ...structuredClone(changes) } as Record<string, unknown>;
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete next[key];
      }
      runs.set(runId, next as unknown as SessionRun);
      return structuredClone(next) as unknown as SessionRun;
    },
  };
  return { store: store as unknown as SteerStore, runs, messages, events };
}

test("a steer-delivery claim holds the row out of the scheduler and is released when the turn ends before accepting it", async () => {
  registerSteerInbox("active-run", new SteerInbox(() => {}));
  let duringAppend: SessionRun | undefined;
  const { store, runs, messages, events } = steerDeliveryRaceStore({
    onAppend: (stateRuns) => {
      duringAppend = structuredClone(stateRuns.get("queued-run")!);
      releaseSteerInbox("active-run");
    },
  });
  try {
    const failure = await refusal(deliverSessionRunBySteer(store, "session-1", "queued-run"));
    assert.equal(failure.code, "DELIVER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "not_deliverable");
    assert.equal(duringAppend?.status, "cancelled", "the row is claimed before the steer write starts");
    assert.equal(duringAppend?.consumedByRunId, "active-run", "the scheduler cannot start it while the steer is in flight");
    const after = runs.get("queued-run")!;
    assert.equal(after.status, "queued", "a refused steer returns the row to the queue");
    assert.equal(after.consumedByRunId, undefined);
    assert.equal(after.userMessageId, undefined, "no rejected message is attached to the queued row");
    assert.equal(after.directSend, undefined, "a refused press leaves the original queue semantics");
    assert.equal(messages.find((message) => message.id === messages[0]?.id)?.steerStatus, "rejected");
    assert.equal(events.some((record) => {
      const event = (record as { event?: { run?: SessionRun; type?: string } }).event;
      return event?.type === "run.status" && event.run?.status === "cancelled"
        && event.run.consumedByRunId === "active-run";
    }), false, "no consumed event is published for a refused steer");
  } finally {
    releaseSteerInbox("active-run");
  }
});

test("a late turn end requeues the steer row but never overwrites a row the scheduler already started", async () => {
  registerSteerInbox("active-run", new SteerInbox(() => {}));
  const { store, runs, messages, events } = steerDeliveryRaceStore({
    onEvent: async (event, stateRuns, _messages, stateStore) => {
      if (event.type !== "run.steered") return;
      await rejectUndeliveredSteers(stateStore, "session-1", "active-run", releaseSteerInbox("active-run"));
      // The requeued direct-send row is picked up by the scheduler before the
      // deliver route resumes after its publish await.
      const target = stateRuns.get("queued-run")!;
      target.status = "running";
      target.startedAt = new Date().toISOString();
    },
  });
  try {
    const result = await deliverSessionRunBySteer(store, "session-1", "queued-run");
    assert.equal(result.status, "running", "the route answers the row as the scheduler now owns it");
    assert.equal(result.consumedByRunId, undefined);
    assert.equal(result.userMessageId, undefined);
    const target = runs.get("queued-run")!;
    assert.equal(target.status, "running", "the now-running row is never overwritten to cancelled");
    assert.equal(target.consumedByRunId, undefined);
    assert.equal(target.userMessageId, undefined, "the rejected steer message id is not attached to the running row");
    assert.equal(target.directSend, true, "the requeued row runs even after Stop closed the wake gate");
    assert.equal(messages.find((message) => message.kind === "steer")?.steerStatus, "rejected");
    assert.ok(events.some((record) => {
      const entry = (record as { event?: { run?: SessionRun; type?: string } }).event;
      return entry?.type === "run.status" && entry.run?.status === "queued" && entry.run.directSend === true;
    }), "teardown republishes the row as a fresh queued run");
    assert.equal(events.some((record) => {
      const entry = (record as { event?: { run?: SessionRun; type?: string } }).event;
      return entry?.type === "run.status" && entry.run?.status === "cancelled"
        && entry.run.consumedByRunId === "active-run";
    }), false, "no stale consumed event lands after teardown");
  } finally {
    releaseSteerInbox("active-run");
  }
});


async function steerRecoveryFixture(context: import("node:test").TestContext, label: string) {
  const root = await mkdtemp(join(tmpdir(), `steer-recovery-${label}-`));
  context.after(() => rm(root, { force: true, recursive: true }).catch(() => undefined));
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Steer recovery");
  const session = await store.createSession(project.id, "Steer recovery", {}, {}, { allowUnconfiguredModel: true });
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;
  const active = await store.createSessionRun({ prompt: "Active turn", sessionId: session.id, settingsSnapshot });
  await store.updateSessionRunStatus(session.id, active.id, "running", { startedAt: new Date().toISOString() });
  const target = await store.createSessionRun({ prompt: "Queued steer question", sessionId: session.id, settingsSnapshot });
  return { root, store, session, active, target };
}

async function recoverAfterRestart(root: string): Promise<SessionStore> {
  const store = new SessionStore(root);
  await store.load();
  await recoverSessionRuns(store);
  return store;
}

test("steer delivery of a queued evolve design fails the row with the readiness error without steering the active turn", async (context) => {
  const fixture = await steerRecoveryFixture(context, "evolve-unready");
  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const artifact = await fixture.store.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 10 },
    kind: "figure",
    logicalName: "plot.svg",
    mediaType: "image/svg+xml",
    sessionId: fixture.session.id,
  });
  const annotation = await fixture.store.createArtifactAnnotation(fixture.session.id, artifact.version.id, {
    note: "Keep the label readable", x: 0.4, y: 0.6,
  });
  const reference = {
    id: "/tmp/notes.txt", kind: "local_path" as const, label: "notes.txt", path: "/tmp/notes.txt", pathKind: "file" as const,
  };
  await fixture.store.updateSessionRun(fixture.session.id, fixture.target.id, {
    annotationIds: [annotation.id],
    clientOrigin: "auto_continue",
    prompt: evolveContent,
    references: [reference],
  });
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  try {
    const evolve: EvolveRuntimeFactory = Object.assign(() => undefined, { ensureReady: async () => false });
    const delivered = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id, evolve);
    assert.equal(delivered.status, "failed");
    assert.equal(delivered.error,
      "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
    assert.equal(delivered.prompt, evolveContent, "the queued prompt remains on the failed record for retry");
    assert.equal(delivered.consumedByRunId, undefined, "the active turn did not consume the design");
    assert.ok(delivered.userMessageId, "the failed run names its persisted user question");
    assert.equal(delivered.deliveryMessageId, undefined);
    assert.equal(delivered.sendNowRequestedAt, undefined);
    const messages = await fixture.store.readMessages(fixture.session.id);
    assert.equal(messages.length, 1, "the refused question is persisted once as a user message");
    assert.equal(messages[0]?.id, delivered.userMessageId);
    assert.equal(messages[0]?.role, "user");
    assert.equal(messages[0]?.kind, "auto_continue_notice", "the queued client origin is preserved on the persisted row");
    assert.equal(messages[0]?.content, evolveContent);
    assert.deepEqual(messages[0]?.references, [reference], "composer references survive the refusal");
    assert.equal(messages[0]?.annotations?.[0]?.id, annotation.id, "the pending annotation attaches to the persisted row");
    assert.equal(messages[0]?.annotations?.[0]?.status, "attached");
    assert.equal(fixture.store.listArtifactAnnotations(fixture.session.id, artifact.version.id)[0]?.attachedMessageId,
      delivered.userMessageId);
    assert.equal(inbox.pending().length, 0, "nothing was queued into the active steering inbox");
    const events = await fixture.store.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.ok(events.some((record) => record.event.type === "run.failed" && record.event.errorCode === "evolve-unavailable"));
    assert.ok(events.some((record) => record.event.type === "run.status"
      && record.event.status === "failed" && record.event.reason === delivered.error
      && record.event.run?.userMessageId === delivered.userMessageId));
    assert.ok(!events.some((record) => record.event.type === "run.steer.applied"));
    const retried = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id, evolve);
    assert.equal(retried.status, "failed");
    assert.equal(retried.userMessageId, delivered.userMessageId, "a retried refusal keeps the same message anchor");
    assert.equal((await fixture.store.readMessages(fixture.session.id)).length, 1, "a retry does not duplicate the question");
  } finally {
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("a refused evolve run whose message write fails after annotation attach rolls back and still emits terminal events", async (context) => {
  const fixture = await steerRecoveryFixture(context, "evolve-write-fails");
  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const artifact = await fixture.store.createArtifactVersion({
    content: { hash: "b".repeat(64), size: 10 },
    kind: "figure",
    logicalName: "plot.svg",
    mediaType: "image/svg+xml",
    sessionId: fixture.session.id,
  });
  const annotation = await fixture.store.createArtifactAnnotation(fixture.session.id, artifact.version.id, {
    note: "Keep the label readable", x: 0.4, y: 0.6,
  });
  await fixture.store.updateSessionRun(fixture.session.id, fixture.target.id, {
    annotationIds: [annotation.id],
    prompt: evolveContent,
  });
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  const originalAppend = fixture.store.appendMessage.bind(fixture.store);
  try {
    fixture.store.appendMessage = async (...args) => {
      const messageId = args[10];
      const annotationIds = args[5];
      if (messageId !== undefined && annotationIds?.length) {
        await fixture.store.attachArtifactAnnotations(fixture.session.id, annotationIds, messageId);
      }
      throw new Error("simulated transcript write failure");
    };
    const evolve: EvolveRuntimeFactory = Object.assign(() => undefined, { ensureReady: async () => false });
    const delivered = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id, evolve);
    assert.equal(delivered.status, "failed");
    assert.equal(delivered.error,
      "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
    assert.equal(delivered.prompt, evolveContent, "the prompt remains on the failed record");
    assert.equal(delivered.userMessageId, undefined, "no dangling message anchor remains after the failed write");
    assert.equal((await fixture.store.readMessages(fixture.session.id)).length, 0, "no transcript row was written");
    const annotationAfter = fixture.store.listArtifactAnnotations(fixture.session.id, artifact.version.id)[0];
    assert.equal(annotationAfter?.status, "pending", "the annotation attached before the failure returns to pending");
    assert.equal(annotationAfter?.attachedMessageId, undefined, "and no longer points at the missing message");
    assert.equal(inbox.pending().length, 0, "nothing was pushed into the active steering inbox");
    const events = await fixture.store.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.ok(events.some((record) => record.event.type === "run.failed" && record.event.errorCode === "evolve-unavailable"));
    const statusRecord = events.find((record) => record.event.type === "run.status" && record.event.status === "failed");
    assert.ok(statusRecord, "the terminal run.status event was still published");
    assert.equal(statusRecord.event.type === "run.status" ? statusRecord.event.run?.userMessageId : "unexpected", undefined);
    assert.ok(!events.some((record) => record.event.type === "run.steer.applied"));
  } finally {
    fixture.store.appendMessage = originalAppend;
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("a refused evolve run keeps its anchor and annotations when append throws after writing the row", async (context) => {
  const fixture = await steerRecoveryFixture(context, "evolve-post-write-failure");
  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const artifact = await fixture.store.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 10 },
    kind: "figure",
    logicalName: "plot.svg",
    mediaType: "image/svg+xml",
    sessionId: fixture.session.id,
  });
  const annotation = await fixture.store.createArtifactAnnotation(fixture.session.id, artifact.version.id, {
    note: "Keep the label readable", x: 0.4, y: 0.6,
  });
  await fixture.store.updateSessionRun(fixture.session.id, fixture.target.id, {
    annotationIds: [annotation.id],
    prompt: evolveContent,
  });
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  const internal = fixture.store as unknown as { saveCatalog: (...args: unknown[]) => Promise<void> };
  const originalSaveCatalog = internal.saveCatalog.bind(fixture.store);
  let saveCalls = 0;
  internal.saveCatalog = async (...args: unknown[]) => {
    saveCalls += 1;
    // Call 1 is attachArtifactAnnotations; call 2 is appendMessage's post-push
    // catalog save, which fails with the transcript row already written.
    if (saveCalls === 2) throw new Error("simulated catalog save failure after message write");
    await originalSaveCatalog(...args);
  };
  try {
    const evolve: EvolveRuntimeFactory = Object.assign(() => undefined, { ensureReady: async () => false });
    const delivered = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id, evolve);
    assert.equal(delivered.status, "failed");
    assert.equal(delivered.error,
      "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
    assert.equal(delivered.prompt, evolveContent);
    assert.ok(delivered.userMessageId, "the written row remains anchored on the failed record");
    const messages = await fixture.store.readMessages(fixture.session.id);
    assert.equal(messages.length, 1, "the written row is kept, not duplicated or removed");
    assert.equal(messages[0]?.id, delivered.userMessageId);
    assert.equal(messages[0]?.content, evolveContent);
    assert.equal(messages[0]?.annotations?.[0]?.id, annotation.id);
    const annotationAfter = fixture.store.listArtifactAnnotations(fixture.session.id, artifact.version.id)[0];
    assert.equal(annotationAfter?.status, "attached", "the annotation stays attached to the kept row");
    assert.equal(annotationAfter?.attachedMessageId, delivered.userMessageId);
    const events = await fixture.store.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.ok(events.some((record) => record.event.type === "run.failed" && record.event.errorCode === "evolve-unavailable"));
    const statusRecord = events.find((record) => record.event.type === "run.status" && record.event.status === "failed");
    assert.ok(statusRecord, "the terminal run.status event was published");
    assert.equal(statusRecord.event.type === "run.status" ? statusRecord.event.run?.userMessageId : "unexpected",
      delivered.userMessageId);
    assert.equal(inbox.pending().length, 0, "nothing was pushed into the active steering inbox");
  } finally {
    Reflect.deleteProperty(fixture.store, "saveCatalog");
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("a refused evolve run cleans up its just-written row and annotations when the run leaves the queue during the write", async (context) => {
  const fixture = await steerRecoveryFixture(context, "evolve-leaves-queue");
  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const artifact = await fixture.store.createArtifactVersion({
    content: { hash: "d".repeat(64), size: 10 },
    kind: "figure",
    logicalName: "plot.svg",
    mediaType: "image/svg+xml",
    sessionId: fixture.session.id,
  });
  const annotation = await fixture.store.createArtifactAnnotation(fixture.session.id, artifact.version.id, {
    note: "Keep the label readable", x: 0.4, y: 0.6,
  });
  await fixture.store.updateSessionRun(fixture.session.id, fixture.target.id, {
    annotationIds: [annotation.id],
    prompt: evolveContent,
  });
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  const originalAppend = fixture.store.appendMessage.bind(fixture.store);
  try {
    fixture.store.appendMessage = async (...args) => {
      const message = await originalAppend(...args);
      // The scheduler or a cancel takes the row while the refusal is writing.
      await fixture.store.updateSessionRunStatus(fixture.session.id, fixture.target.id, "cancelled", {
        finishedAt: new Date().toISOString(),
      });
      return message;
    };
    const evolve: EvolveRuntimeFactory = Object.assign(() => undefined, { ensureReady: async () => false });
    const delivered = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id, evolve);
    assert.equal(delivered.status, "cancelled", "the run that left the queue keeps its own state");
    const messages = await fixture.store.readMessages(fixture.session.id);
    assert.equal(messages.length, 0, "the just-written refusal row is removed");
    const annotationAfter = fixture.store.listArtifactAnnotations(fixture.session.id, artifact.version.id)[0];
    assert.equal(annotationAfter?.status, "pending", "its attached annotation is released");
    assert.equal(annotationAfter?.attachedMessageId, undefined);
    const events = await fixture.store.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.ok(!events.some((record) => record.event.type === "run.failed" || record.event.type === "run.status"),
      "the refusal does not publish a terminal event for a run another owner took");
    assert.equal(inbox.pending().length, 0);
  } finally {
    fixture.store.appendMessage = originalAppend;
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("a refused evolve run exposes its failed status only after the question write completes", async (context) => {
  const fixture = await steerRecoveryFixture(context, "evolve-no-half-terminal");
  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  await fixture.store.updateSessionRun(fixture.session.id, fixture.target.id, { prompt: evolveContent });
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  const originalAppend = fixture.store.appendMessage.bind(fixture.store);
  let observedQueuedDuringWrite = false;
  try {
    fixture.store.appendMessage = async (...args) => {
      const during = await fixture.store.getSessionRun(fixture.session.id, fixture.target.id);
      assert.equal(during?.status, "queued", "the run must not expose failed status while its message is still being written");
      assert.equal(during?.userMessageId, undefined, "and no anchor is visible before the message exists");
      observedQueuedDuringWrite = true;
      return await originalAppend(...args);
    };
    const evolve: EvolveRuntimeFactory = Object.assign(() => undefined, { ensureReady: async () => false });
    const delivered = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id, evolve);
    assert.equal(observedQueuedDuringWrite, true);
    assert.equal(delivered.status, "failed");
    assert.ok(delivered.userMessageId, "the failed snapshot appears together with its matching anchor");
    const messages = await fixture.store.readMessages(fixture.session.id);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.id, delivered.userMessageId);
  } finally {
    fixture.store.appendMessage = originalAppend;
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("restart recovery requeues a steer-claimed row when the process died before writing the steer", async (context) => {
  const fixture = await steerRecoveryFixture(context, "claim-before-message");
  const messageId = "steer-never-written";
  await fixture.store.claimSessionRunForSteerDelivery(
    fixture.session.id, fixture.target.id, fixture.active.id, messageId);
  fixture.store.close();

  const recovered = await recoverAfterRestart(fixture.root);
  try {
    const active = await recovered.getSessionRun(fixture.session.id, fixture.active.id);
    assert.equal(active?.status, "interrupted");
    assert.equal(active?.error, RECOVERY_INTERRUPTION_REASON);
    const target = await recovered.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued", "the stranded claim goes back to the queue");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal(target?.userMessageId, undefined, "no ghost message id remains on the row");
    assert.equal(target?.deliveryMessageId, undefined);
    assert.equal(target?.finishedAt, undefined);
    assert.equal(target?.directSend, true, "the reader pressed send-now, so it runs on its own");
    assert.equal(target && isRunnableQueuedRun(target, false), true, "the scheduler can pick it up after restart");
    const events = await recovered.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.ok(events.some((record) => record.event.type === "run.status"
      && record.event.status === "queued" && record.event.run?.directSend === true));
  } finally {
    recovered.close();
  }
});

test("restart recovery rejects a persisted-but-unapplied steer and requeues its row as a fresh message", async (context) => {
  const fixture = await steerRecoveryFixture(context, "persisted-unapplied");
  const messageId = "steer-persisted-unapplied";
  await fixture.store.claimSessionRunForSteerDelivery(
    fixture.session.id, fixture.target.id, fixture.active.id, messageId);
  await fixture.store.appendMessage(fixture.session.id, "user", "Queued steer question", undefined,
    undefined, undefined, "steer", undefined, undefined, fixture.active.id, messageId);
  fixture.store.close();

  const recovered = await recoverAfterRestart(fixture.root);
  try {
    const target = await recovered.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal(target?.userMessageId, undefined, "the next run writes its own ordinary user message");
    assert.equal(target?.directSend, true);
    assert.equal(target && isRunnableQueuedRun(target, false), true);
    const messages = await recovered.readMessages(fixture.session.id);
    const steer = messages.find((message) => message.id === messageId);
    assert.equal(steer?.kind, "steer");
    assert.equal(steer?.steerStatus, "rejected", "the unapplied steer stays only as a notice");
    assert.deepEqual(replayableMessages(messages).map((message) => message.id), [],
      "the next prompt does not replay the rejected steer");
    const targetEvents = await recovered.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.ok(targetEvents.some((record) => record.event.type === "run.status" && record.event.status === "queued"));
    const activeEvents = await recovered.listSessionRunEvents(fixture.session.id, fixture.active.id);
    assert.ok(activeEvents.some((record) => record.event.type === "run.steer.rejected" && record.event.messageId === messageId));
  } finally {
    recovered.close();
  }
});

test("restart recovery leaves a consumed steer row alone when the interrupted run had applied the steer", async (context) => {
  const fixture = await steerRecoveryFixture(context, "persisted-applied");
  const messageId = "steer-persisted-applied";
  await fixture.store.claimSessionRunForSteerDelivery(
    fixture.session.id, fixture.target.id, fixture.active.id, messageId);
  await fixture.store.appendMessage(fixture.session.id, "user", "Queued steer question", undefined,
    undefined, undefined, "steer", undefined, undefined, fixture.active.id, messageId);
  await fixture.store.appendSessionRunEvent(fixture.session.id, fixture.active.id, {
    messageId,
    type: "run.steer.applied",
  });
  fixture.store.close();

  const recovered = await recoverAfterRestart(fixture.root);
  try {
    const target = await recovered.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "cancelled", "an applied steer is not requeued as a duplicate turn");
    assert.equal(target?.consumedByRunId, fixture.active.id);
    assert.equal(target?.userMessageId, messageId);
    assert.notEqual(target?.directSend, true);
    const messages = await recovered.readMessages(fixture.session.id);
    assert.equal(messages.find((message) => message.id === messageId)?.steerStatus, undefined);
    assert.equal(replayableMessages(messages).some((message) => message.id === messageId), true);
    const targetEvents = await recovered.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.equal(targetEvents.some((record) => record.event.type === "run.status" && record.event.status === "queued"), false);
  } finally {
    recovered.close();
  }
});


test("restart recovery requeues a missing-message steer claim when the consuming run already completed", async (context) => {
  const fixture = await steerRecoveryFixture(context, "completed-consumer-missing-message");
  const messageId = "steer-missing-after-completion";
  await fixture.store.claimSessionRunForSteerDelivery(
    fixture.session.id, fixture.target.id, fixture.active.id, messageId);
  await fixture.store.updateSessionRun(fixture.session.id, fixture.active.id, {
    finishedAt: new Date().toISOString(),
    status: "completed",
  });
  fixture.store.close();

  const recovered = await recoverAfterRestart(fixture.root);
  try {
    const active = await recovered.getSessionRun(fixture.session.id, fixture.active.id);
    assert.equal(active?.status, "completed", "recovery leaves the already-completed consuming run alone");
    const target = await recovered.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued", "a claim with no message is orphaned even after the consumer completes");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal(target?.userMessageId, undefined);
    assert.equal(target?.directSend, true);
    assert.equal(target && isRunnableQueuedRun(target, false), true);
    const events = await recovered.listSessionRunEvents(fixture.session.id, fixture.target.id);
    assert.ok(events.some((record) => record.event.type === "run.status"
      && record.event.status === "queued" && record.event.run?.directSend === true));
  } finally {
    recovered.close();
  }
});

test("restart recovery requeues an already-rejected steer claim when the consuming run was cancelled", async (context) => {
  const fixture = await steerRecoveryFixture(context, "cancelled-consumer-rejected-steer");
  const messageId = "steer-rejected-before-cancel";
  await fixture.store.claimSessionRunForSteerDelivery(
    fixture.session.id, fixture.target.id, fixture.active.id, messageId);
  await fixture.store.appendMessage(fixture.session.id, "user", "Queued steer question", undefined,
    undefined, undefined, "steer", undefined, undefined, fixture.active.id, messageId);
  await fixture.store.markSteerRejected(fixture.session.id, messageId);
  await fixture.store.updateSessionRun(fixture.session.id, fixture.active.id, {
    finishedAt: new Date().toISOString(),
    status: "cancelled",
  });
  fixture.store.close();

  const recovered = await recoverAfterRestart(fixture.root);
  try {
    const active = await recovered.getSessionRun(fixture.session.id, fixture.active.id);
    assert.equal(active?.status, "cancelled", "the already-cancelled consuming run keeps its state");
    const target = await recovered.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued", "an already-rejected steer cannot keep the row consumed");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal(target?.userMessageId, undefined);
    assert.equal(target?.directSend, true);
    assert.equal(target && isRunnableQueuedRun(target, false), true);
    const messages = await recovered.readMessages(fixture.session.id);
    assert.equal(messages.find((message) => message.id === messageId)?.steerStatus, "rejected");
    assert.deepEqual(replayableMessages(messages).map((message) => message.id), []);
  } finally {
    recovered.close();
  }
});

test("restart recovery requeues an unapplied steer claim whose consuming run stays blocked on configuration", async (context) => {
  const fixture = await steerRecoveryFixture(context, "blocked-consumer-unapplied");
  const request = fixture.store.proposeConnectorConfiguration({
    connectorId: "pubmed",
    connectorName: "PubMed",
    reason: "CONNECTOR_REQUIRED_FOR_TASK",
    runId: fixture.active.id,
    sessionId: fixture.session.id,
  });
  await fixture.store.updateSessionRun(fixture.session.id, fixture.active.id, {
    configurationCheckpoint: {
      committedAt: new Date().toISOString(),
      requestId: request.id,
      stopGeneration: fixture.store.notifications.generation(fixture.session.id),
    },
    configurationWait: true,
    status: "blocked",
  });
  const messageId = "steer-blocked-consumer";
  await fixture.store.claimSessionRunForSteerDelivery(
    fixture.session.id, fixture.target.id, fixture.active.id, messageId);
  await fixture.store.appendMessage(fixture.session.id, "user", "Queued steer question", undefined,
    undefined, undefined, "steer", undefined, undefined, fixture.active.id, messageId);
  fixture.store.close();

  const recovered = await recoverAfterRestart(fixture.root);
  try {
    const active = await recovered.getSessionRun(fixture.session.id, fixture.active.id);
    assert.equal(active?.status, "blocked", "recovery keeps the configuration-wait run blocked");
    assert.equal(active?.configurationWait, true);
    const target = await recovered.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued", "the unapplied steer row is requeued even while its consumer is blocked");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal(target?.userMessageId, undefined);
    assert.equal(target?.directSend, true);
    assert.equal(target && isRunnableQueuedRun(target, false), true);
    const messages = await recovered.readMessages(fixture.session.id);
    assert.equal(messages.find((message) => message.id === messageId)?.steerStatus, "rejected",
      "the persisted but unapplied steer is kept only as a rejected notice");
    const activeEvents = await recovered.listSessionRunEvents(fixture.session.id, fixture.active.id);
    assert.ok(activeEvents.some((record) => record.event.type === "run.steer.rejected" && record.event.messageId === messageId));
    assert.equal(activeEvents.some((record) => record.event.type === "run.status" && record.event.status === "interrupted"), false,
      "the blocked consuming run was not interrupted");
  } finally {
    recovered.close();
  }
});


test("deliverSessionRunBySteer refuses a queued reference-heavy steer with too_large without consuming the row", async (context) => {
  const fixture = await steerRecoveryFixture(context, "expanded-too-large");
  const references = Array.from({ length: 16 }, (_, index) => ({
    id: `workspace-${index}`,
    kind: "workspace_file" as const,
    label: `file-${index}.txt`,
    path: `${"x".repeat(1_100)}-${index}`,
  }));
  await fixture.store.updateSessionRun(fixture.session.id, fixture.target.id, { references });
  registerSteerInbox(fixture.active.id, new SteerInbox(() => {}));
  try {
    const failure = await refusal(deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id));
    assert.equal(failure.code, "DELIVER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "too_large");
    const target = await fixture.store.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued", "the refused queued row stays in the queue");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal(target?.userMessageId, undefined);
    assert.equal(target?.finishedAt, undefined);
    assert.equal(target?.directSend, undefined);
    assert.equal((await fixture.store.readMessages(fixture.session.id)).length, 0,
      "no over-budget steer message was persisted");
    assert.equal((await fixture.store.getSessionRun(fixture.session.id, fixture.active.id))?.status, "running",
      "the active turn is untouched");
  } finally {
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("steerManifestMessages records the model-facing steer text, not the bare body", () => {
  const entries: SteerEntry[] = [
    {
      deliveredAt: "2026-12-28T00:00:01.000Z",
      message: message("applied"),
      promptContent: "correct direction\n\nStructured context references:\n- Attached skill: A (id: skill-a)",
    },
    { deliveredAt: "2026-12-28T00:00:02.000Z", message: { ...message("plain"), content: "plain body" } },
    { message: message("pending") },
  ];
  const manifest = steerManifestMessages(entries);
  assert.deepEqual(manifest.map((entry) => entry.id), ["applied", "plain"],
    "only delivered steers enter the manifest");
  assert.equal(manifest[0]?.content,
    "correct direction\n\nStructured context references:\n- Attached skill: A (id: skill-a)",
    "a reference-carrying steer records its expanded prompt content");
  assert.equal(manifest[1]?.content, "plain body",
    "a steer without expanded text keeps its stored body");
});

test("a steer carries the queued row's artifact annotation ids onto its message and budget", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const annotation = {
    artifactLogicalName: "plot.svg", artifactVersionId: "version-1", createdAt: "2026-12-28T00:00:00.000Z", id: "annotation-1",
    note: "Increase label contrast", sessionId: "session-1", status: "pending" as const, x: 0.4, y: 0.65,
  };
  const { store, appended } = fakeStore({}, { annotations: [annotation] });
  try {
    await steerSessionRun(store, "session-1", "run-1", "short", { annotationIds: [annotation.id] });
    assert.deepEqual((appended[0] as unknown[])[5], [annotation.id],
      "the annotation ids reach appendMessage so the message carries them");
    assert.match(inbox.all()[0]?.promptContent ?? "", /Figure annotation on plot\.svg/u,
      "the annotation text is part of the model-facing steer content");
  } finally {
    releaseSteerInbox("run-1");
  }
});

test("a queued row carrying skill-library refs or web-refresh stays queued instead of becoming a steer", async (context) => {
  const fixture = await steerRecoveryFixture(context, "queued-fields-required");
  const skillRef = [{ contentHash: "hash-1", libraryId: "lib-1", versionId: "v1" }] as unknown as SessionRun["skillLibraryRefs"];
  await fixture.store.updateSessionRun(fixture.session.id, fixture.target.id, { skillLibraryRefs: skillRef });
  registerSteerInbox(fixture.active.id, new SteerInbox(() => {}));
  try {
    const failure = await refusal(deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id));
    assert.equal(failure.code, "DELIVER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "queued_fields_required");
    const target = await fixture.store.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued", "the row keeps its place in the queue");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal((await fixture.store.readMessages(fixture.session.id)).length, 0,
      "no steer message was written");
  } finally {
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("a steer's expanded annotation text counts against the budget and is refused before writing", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const longNote = "n".repeat(MAX_STEER_CHARS_PER_RUN + 1);
  const annotation = {
    artifactLogicalName: "plot.svg", artifactVersionId: "version-1", createdAt: "2026-12-28T00:00:00.000Z", id: "annotation-big",
    note: longNote, sessionId: "session-1", status: "pending" as const, x: 0.4, y: 0.65,
  };
  const { store, appended } = fakeStore({}, { annotations: [annotation] });
  try {
    const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "short", { annotationIds: [annotation.id] }));
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "too_large");
    assert.equal(appended.length, 0, "an over-budget steer is refused before the message is persisted");
    assert.equal(inbox.all().length, 0);
  } finally {
    releaseSteerInbox("run-1");
  }
});

test("a steer refuses an annotation that is already attached instead of failing after the claim", async () => {
  const inbox = new SteerInbox(() => {});
  registerSteerInbox("run-1", inbox);
  const annotation = {
    artifactLogicalName: "plot.svg", artifactVersionId: "version-1", createdAt: "2026-12-28T00:00:00.000Z",
    id: "annotation-attached", note: "already on a message", sessionId: "session-1", status: "attached" as const, x: 0.4, y: 0.65,
  };
  const { store, appended } = fakeStore({}, { annotations: [annotation] });
  try {
    const failure = await refusal(steerSessionRun(store, "session-1", "run-1", "short", { annotationIds: [annotation.id] }));
    assert.equal(failure.code, "STEER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "annotation_unavailable");
    assert.equal(appended.length, 0, "nothing is written for an unavailable annotation");
  } finally {
    releaseSteerInbox("run-1");
  }
});

/** A real store with one figure artifact and a pending annotation the queued
 *  row can carry, on top of the active/queued runs from steerRecoveryFixture. */
async function annotatedQueuedRowFixture(
  context: import("node:test").TestContext,
  label: string,
  options: { queuedSkillLibraryRefs?: SessionRun["skillLibraryRefs"]; webForceRefresh?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), `steer-annotation-${label}-`));
  context.after(() => rm(root, { force: true, recursive: true }).catch(() => undefined));
  const store = new SessionStore(root);
  await store.load();
  store.setAvailableSkillIds([]);
  const project = await store.createProject("Steer annotation");
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const session = await store.createSession(project.id, "Steer annotation", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(workspaceRoot, "plot.svg"), "<svg><text>v1</text></svg>");
  const recorder = new ProvenanceRecorder(root, store);
  const registered = await recorder.registerWorkspaceArtifact({ path: "plot.svg", sessionId: session.id, workspaceRoot });
  const annotation = await store.createArtifactAnnotation(session.id, registered.version.id, { note: "Increase label contrast", x: 0.4, y: 0.65 });
  const settingsSnapshot = store.resolveRuntimeSettings(session.id).effective;
  const active = await store.createSessionRun({ prompt: "Active turn", sessionId: session.id, settingsSnapshot });
  await store.updateSessionRunStatus(session.id, active.id, "running", { startedAt: new Date().toISOString() });
  const target = await store.createSessionRun({
    annotationIds: [annotation.id],
    prompt: "Queued annotated question",
    sessionId: session.id,
    settingsSnapshot,
    ...(options.queuedSkillLibraryRefs ? { skillLibraryRefs: options.queuedSkillLibraryRefs } : {}),
    ...(options.webForceRefresh ? { webForceRefresh: true } : {}),
  });
  return { root, store, session, active, target, annotation, workspaceRoot };
}

test("deliverSessionRunBySteer carries the queued row's annotation onto the steer and its expanded text", async (context) => {
  const fixture = await annotatedQueuedRowFixture(context, "carry-through-deliver");
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  try {
    const delivered = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id);
    assert.equal(delivered.status, "cancelled");
    assert.equal(delivered.consumedByRunId, fixture.active.id);
    const messages = await fixture.store.readMessages(fixture.session.id);
    const steer = messages.find((entry) => entry.id === delivered.userMessageId);
    assert.equal(steer?.kind, "steer", "the queued row became a steer message");
    assert.deepEqual(steer?.annotations?.map((entry) => entry.id), [fixture.annotation.id],
      "the steer message carries the row's annotation");
    assert.match(inbox.all()[0]?.promptContent ?? "", /Figure annotation on plot\.svg/u,
      "the model-facing steer text includes the annotation note");
    const stored = fixture.store.listArtifactAnnotations(fixture.session.id)[0];
    assert.equal(stored?.status, "attached");
    assert.equal(stored?.attachedMessageId, steer?.id, "the annotation is attached to the steer message");
  } finally {
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("a steered row refused by a closing turn hands its annotation back and its own run attaches it", async (context) => {
  const fixture = await annotatedQueuedRowFixture(context, "refused-requeue-rerun");
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  try {
    // The inbox closes between the write and the push, so steerSessionRun's
    // push refusal path rejects the steer and deliverSessionRunBySteer puts
    // the row back in the queue.
    const originalAppend = fixture.store.appendMessage.bind(fixture.store);
    fixture.store.appendMessage = async (...args: Parameters<SessionStore["appendMessage"]>) => {
      const written = await originalAppend(...args);
      if (args[6] === "steer") releaseSteerInbox(fixture.active.id);
      return written;
    };
    const failure = await refusal(deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id));
    assert.equal(failure.code, "DELIVER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "not_deliverable");
    const requeued = await fixture.store.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(requeued?.status, "queued", "the refused row goes back to the queue");
    assert.deepEqual(requeued?.annotationIds, [fixture.annotation.id], "the row keeps its annotation ids");
    const afterRefusal = fixture.store.listArtifactAnnotations(fixture.session.id)[0];
    assert.equal(afterRefusal?.status, "pending", "the rejected steer handed the annotation back");
    assert.equal(afterRefusal?.attachedMessageId, undefined);

    // The requeued row now runs on its own: its fresh user message attaches
    // the same annotation without hitting "already attached".
    const fresh = await fixture.store.appendMessage(fixture.session.id, "user", "Queued annotated question",
      undefined, undefined, requeued!.annotationIds);
    assert.deepEqual(fresh.annotations?.map((entry) => entry.id), [fixture.annotation.id],
      "the row's own message attaches the annotation again");
    const attached = fixture.store.listArtifactAnnotations(fixture.session.id)[0];
    assert.equal(attached?.status, "attached");
    assert.equal(attached?.attachedMessageId, fresh.id);
  } finally {
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("teardown requeue releases the annotation a rejected steer had attached so the row's run can attach it", async (context) => {
  const fixture = await annotatedQueuedRowFixture(context, "teardown-requeue");
  const inbox = new SteerInbox(() => {});
  registerSteerInbox(fixture.active.id, inbox);
  try {
    const delivered = await deliverSessionRunBySteer(fixture.store, fixture.session.id, fixture.target.id);
    assert.equal(delivered.status, "cancelled");
    assert.equal(fixture.store.listArtifactAnnotations(fixture.session.id)[0]?.status, "attached");
    // The turn ends before any model request carried the steer: teardown
    // rejects it and requeues the row.
    await rejectUndeliveredSteers(fixture.store, fixture.session.id, fixture.active.id, releaseSteerInbox(fixture.active.id));
    const requeued = await fixture.store.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(requeued?.status, "queued");
    assert.deepEqual(requeued?.annotationIds, [fixture.annotation.id]);
    const released = fixture.store.listArtifactAnnotations(fixture.session.id)[0];
    assert.equal(released?.status, "pending", "teardown handed the annotation back");
    assert.equal(released?.attachedMessageId, undefined);
    const messages = await fixture.store.readMessages(fixture.session.id);
    const rejectedNotice = messages.find((entry) => entry.kind === "steer");
    assert.equal(rejectedNotice?.steerStatus, "rejected");
    assert.deepEqual(rejectedNotice?.annotations?.map((entry) => entry.id), [fixture.annotation.id],
      "the rejected notice keeps its annotation snapshot for the transcript");
    const fresh = await fixture.store.appendMessage(fixture.session.id, "user", "Queued annotated question",
      undefined, undefined, requeued!.annotationIds);
    assert.deepEqual(fresh.annotations?.map((entry) => entry.id), [fixture.annotation.id],
      "the row's own run attaches the annotation to its fresh message");
  } finally {
    releaseSteerInbox(fixture.active.id);
    fixture.store.close();
  }
});

test("a queued row with webForceRefresh stays queued; a configured skill-library ref the active turn already has does not", async (context) => {
  const sharedRef = [{ contentHash: "hash-1", libraryId: "lib-1", versionId: "v1" }] as unknown as SessionRun["skillLibraryRefs"];
  const flagged = await annotatedQueuedRowFixture(context, "web-force-refresh", { webForceRefresh: true });
  registerSteerInbox(flagged.active.id, new SteerInbox(() => {}));
  try {
    const failure = await refusal(deliverSessionRunBySteer(flagged.store, flagged.session.id, flagged.target.id));
    assert.equal(failure.code, "DELIVER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "queued_fields_required",
      "a force-refresh row is refused instead of losing the flag");
    assert.equal((await flagged.store.getSessionRun(flagged.session.id, flagged.target.id))?.status, "queued");
  } finally {
    releaseSteerInbox(flagged.active.id);
    flagged.store.close();
  }

  // A Session with an enabled skill library stamps the same configured refs
  // on every row, the active turn included. Only a ref the active turn does
  // not have may hold the row back.
  const configured = await annotatedQueuedRowFixture(context, "configured-refs-shared", { queuedSkillLibraryRefs: sharedRef });
  await configured.store.updateSessionRun(configured.session.id, configured.active.id, { skillLibraryRefs: sharedRef });
  registerSteerInbox(configured.active.id, new SteerInbox(() => {}));
  try {
    const delivered = await deliverSessionRunBySteer(configured.store, configured.session.id, configured.target.id);
    assert.equal(delivered.status, "cancelled", "the shared configured ref does not block the steer");
    assert.equal(delivered.consumedByRunId, configured.active.id);
  } finally {
    releaseSteerInbox(configured.active.id);
    configured.store.close();
  }

  const perMessage = await annotatedQueuedRowFixture(context, "configured-refs-extra", { queuedSkillLibraryRefs: sharedRef });
  registerSteerInbox(perMessage.active.id, new SteerInbox(() => {}));
  try {
    const failure = await refusal(deliverSessionRunBySteer(perMessage.store, perMessage.session.id, perMessage.target.id));
    assert.equal(failure.code, "DELIVER_NOT_ACCEPTED");
    assert.equal((failure.details as { reason?: string } | undefined)?.reason, "queued_fields_required",
      "a per-message ref the active turn lacks keeps the row queued");
    assert.equal((await perMessage.store.getSessionRun(perMessage.session.id, perMessage.target.id))?.status, "queued");
  } finally {
    releaseSteerInbox(perMessage.active.id);
    perMessage.store.close();
  }
});

test("restart recovery hands a rejected steer's attached annotation back so the requeued row can attach it", async (context) => {
  const fixture = await annotatedQueuedRowFixture(context, "recovery-annotation");
  const messageId = "steer-recovery-annotation";
  // The queued row is claimed and its steer message is written with the
  // annotation attached; the process then dies before any model request
  // applied the steer (no run.steer.applied event).
  await fixture.store.claimSessionRunForSteerDelivery(fixture.session.id, fixture.target.id, fixture.active.id, messageId);
  await fixture.store.appendMessage(fixture.session.id, "user", "Queued annotated question", undefined,
    undefined, [fixture.annotation.id], "steer", undefined, undefined, fixture.active.id, messageId);
  assert.equal(fixture.store.listArtifactAnnotations(fixture.session.id)[0]?.status, "attached",
    "the persisted steer holds the annotation before the crash");
  fixture.store.close();

  const recovered = await recoverAfterRestart(fixture.root);
  try {
    const target = await recovered.getSessionRun(fixture.session.id, fixture.target.id);
    assert.equal(target?.status, "queued", "the unapplied steer row goes back to the queue");
    assert.equal(target?.consumedByRunId, undefined);
    assert.equal(target?.userMessageId, undefined);
    assert.deepEqual(target?.annotationIds, [fixture.annotation.id], "the row keeps its annotation ids");
    const released = recovered.listArtifactAnnotations(recovered.getSession(fixture.session.id)!.id)[0];
    assert.equal(released?.status, "pending", "restart recovery handed the annotation back");
    assert.equal(released?.attachedMessageId, undefined);
    const messages = await recovered.readMessages(fixture.session.id);
    const rejectedNotice = messages.find((entry) => entry.id === messageId);
    assert.equal(rejectedNotice?.steerStatus, "rejected");
    assert.deepEqual(rejectedNotice?.annotations?.map((entry) => entry.id), [fixture.annotation.id],
      "the rejected notice keeps its annotation snapshot for the transcript");
    const fresh = await recovered.appendMessage(fixture.session.id, "user", "Queued annotated question",
      undefined, undefined, target!.annotationIds);
    assert.deepEqual(fresh.annotations?.map((entry) => entry.id), [fixture.annotation.id],
      "the requeued row's own run attaches the annotation to its fresh message");
    const attached = recovered.listArtifactAnnotations(recovered.getSession(fixture.session.id)!.id)[0];
    assert.equal(attached?.status, "attached");
    assert.equal(attached?.attachedMessageId, fresh.id);
  } finally {
    recovered.close();
  }
});
