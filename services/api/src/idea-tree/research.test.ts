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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createIdeaResearchClient } from "./research.js";
import { SessionStore } from "../store.js";
import { RunTokenRegistry } from "../evolution/llm-proxy.js";
import { normalizeIdeaTreeSettings } from "../store/settings.js";
import { DEFAULT_IDEA_TREE_SETTINGS } from "@sciencediscovery/schema";

const GLOBAL = {
  templateId: "scientific-hypothesis-general/v1",
  explorationIntensity: "standard",
  maxDepth: 5,
  maxNodes: 100,
  scoreDirection: "maximize",
  maxTokens: null,
};

/** A store whose Session differs from the deployment in exactly one field. */
function storeWith(sessionValues: Record<string, unknown>) {
  return {
    assertSessionWritable: () => ({ id: "s1", projectId: "p1" }),
    getSession: () => ({ id: "s1", projectId: "p1" }),
    resolveRuntimeSettings: () => ({ effective: { modelId: "m1" } }),
    getModel: () => ({ id: "m1", model: "model", name: "Model" }),
    getModelApiToken: () => "token",
    getIdeaTreeSettings: () => GLOBAL,
    resolveIdeaTreeSettings: () => ({ ...GLOBAL, ...sessionValues }),
  };
}

const tokens = { issue: () => "t", revoke: () => {} } as never;

/** Run one command and hand back the body that would leave for the engine. */
async function createdPayload(store: unknown) {
  const sent: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ items: [] }) } as never;
  }) as never;
  try {
    const client = createIdeaResearchClient({
      url: "http://127.0.0.1:1",
      apiOrigin: "http://127.0.0.1:2",
      store: store as never,
      tokens,
    });
    await client.command("s1", "create", { objective: "Compare treatments", materials: "Prepared evidence" });
    assert.equal(sent.length, 1, "the engine was called once");
    return sent[0];
  } finally {
    globalThis.fetch = original;
  }
}

test("a research is created with the Session's Idea Tree parameters", async () => {
  const payload = await createdPayload(storeWith({ maxDepth: 3 }));
  assert.equal(payload.settings.maxDepth, 3, "the Session value is what the engine gets");
  // The fields the Session did not override still come from the deployment.
  assert.equal(payload.settings.templateId, GLOBAL.templateId);
  assert.equal(payload.settings.maxNodes, GLOBAL.maxNodes);
});

test("with no override a research gets the deployment parameters unchanged", async () => {
  const payload = await createdPayload(storeWith({}));
  assert.deepEqual(payload.settings, GLOBAL);
});

/**
 * I02 on the server side: the same boundary table the settings panel enforces
 * (`apps/desktop/tests/idea-tree-settings.test.tsx`), applied to the contract
 * this command actually reads — the store's own bound check, and the settings
 * that leave for the engine.
 *
 * The two ends of each range have to survive verbatim, and a value outside the
 * range has to be refused by the write path. What must never happen is the
 * third outcome: a refused or absent entry silently becoming `null` (which the
 * engine reads as unlimited) or the previous value being replaced by a clamp.
 */
const IDEA_TREE_BOUNDS = [
  { field: "maxDepth", min: 1, max: 20 },
  { field: "maxNodes", min: 2, max: 10_000 },
  { field: "maxTokens", min: 1, max: Number.MAX_SAFE_INTEGER },
] as const;

test("the Idea Tree bounds hold on the server: both ends reach the engine, the rest is refused", async () => {
  for (const { field, min, max } of IDEA_TREE_BOUNDS) {
    for (const value of [min, max]) {
      const stored = normalizeIdeaTreeSettings({ [field]: value } as never, DEFAULT_IDEA_TREE_SETTINGS);
      assert.equal(stored[field], value, `${field}=${value} is stored verbatim`);
      const payload = await createdPayload(storeWith({ [field]: value }));
      assert.equal(payload.settings[field], value, `${field}=${value} is what the engine gets`);
    }

    for (const bad of [min - 1, max + 1, min + 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => normalizeIdeaTreeSettings({ [field]: bad } as never, DEFAULT_IDEA_TREE_SETTINGS),
        new RegExp(field, "u"),
        `${field}=${String(bad)} must be refused rather than stored`,
      );
    }

    // Omitting the field keeps the stored value; it is neither clamped nor read
    // as unlimited, and that is what the next research carries.
    const omitted = normalizeIdeaTreeSettings({}, DEFAULT_IDEA_TREE_SETTINGS);
    assert.equal(omitted[field], DEFAULT_IDEA_TREE_SETTINGS[field], `${field} keeps the stored value`);
    const payload = await createdPayload(storeWith({ [field]: DEFAULT_IDEA_TREE_SETTINGS[field] }));
    assert.equal(payload.settings[field], DEFAULT_IDEA_TREE_SETTINGS[field], `${field} reaches the engine unchanged`);
  }

  // A cleared box and a numeric string are not integers. Both are refused at the
  // store, so neither can be read as 0 (a clamp) or as "unlimited".
  // @ts-expect-error the empty string is the wrong type on purpose: this row asserts the store refuses it.
  assert.throws(() => normalizeIdeaTreeSettings({ maxDepth: "" }, DEFAULT_IDEA_TREE_SETTINGS), /maxDepth/u);
  // @ts-expect-error a numeric string is the wrong type on purpose: this row asserts the store refuses it.
  assert.throws(() => normalizeIdeaTreeSettings({ maxNodes: "12" }, DEFAULT_IDEA_TREE_SETTINGS), /maxNodes/u);
  // An explicit `null` token cap stays the one documented way to remove the cap;
  // it is an intent, not an invalid number, and it is never produced by `""`.
  assert.equal(normalizeIdeaTreeSettings({ maxTokens: null }, DEFAULT_IDEA_TREE_SETTINGS).maxTokens, null);
});

function researchView(status: string, id = "research-1") {
  return {
    research: {
      id, objective: "Compare treatments", status, phase: "ideate", round: 0,
      batch: [], batchCompleted: 0, tokens: 10, usageKnown: true, reason: null, modelId: "m1",
      currentNodeId: null, settings: GLOBAL,
    },
    graph: { edges: [], nodes: [], objective: "Compare treatments", revision: 0, treeId: id, updatedAt: "" },
  };
}

test("an imported research is written through the engine without requiring a writable Session", async () => {
  // An import restores research into an imported read-only snapshot by design, so
  // the import path must not go through `assertSessionWritable` like a user command.
  const sent: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, json: async () => researchView("completed") } as never;
  }) as never;
  let writableChecks = 0;
  const client = createIdeaResearchClient({
    url: "http://127.0.0.1:1",
    apiOrigin: "http://127.0.0.1:2",
    store: {
      getSession: () => ({ id: "s1", projectId: "p1" }),
      assertSessionWritable: () => { writableChecks += 1; throw new Error("Session is read-only"); },
    } as never,
    tokens: { issue: () => "t", revoke: () => undefined } as never,
  });
  try {
    const view = researchView("completed");
    await client.restore("s1", {
      research: { ...view.research, id: "research-imported" },
      graph: { ...view.graph, treeId: "research-imported" },
    });
    assert.equal(writableChecks, 0, "the import is not a user command and must not require a writable Session");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].operation, "import");
    assert.equal(sent[0].projectId, "p1");
    assert.equal(sent[0].sessionId, "s1");
    assert.equal(sent[0].snapshot.research.id, "research-imported");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("research revisions are a read-only stat query", async () => {
  // The preview needs the revision digest on a Session that may be read-only;
  // this operation never starts or changes a research.
  const sent: Array<{ operation: string; sessionId: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ items: [{ id: "research-1", size: 10, mtimeNs: "1", ctimeNs: "1" }] }) } as never;
  }) as never;
  let writableChecks = 0;
  const client = createIdeaResearchClient({
    url: "http://127.0.0.1:1",
    apiOrigin: "http://127.0.0.1:2",
    store: {
      getSession: () => ({ id: "s1", projectId: "p1" }),
      assertSessionWritable: () => { writableChecks += 1; throw new Error("Session is read-only"); },
    } as never,
    tokens: { issue: () => "t", revoke: () => undefined } as never,
  });
  try {
    const result = await client.command("s1", "revisions");
    assert.equal(writableChecks, 0);
    assert.deepEqual(sent.map((payload) => [payload.operation, payload.sessionId]), [["revisions", "s1"]]);
    assert.equal(result.items[0].id, "research-1");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

/** Send one continue and keep the engine payloads and issued model grants. */
async function continueAttempt(status: string) {
  const sent: Array<{ operation: string }> = [];
  const issued: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    sent.push(payload);
    return { ok: true, json: async () => (payload.operation === "continue" ? researchView("running") : researchView(status)) } as never;
  }) as never;
  const client = createIdeaResearchClient({
    url: "http://127.0.0.1:1",
    apiOrigin: "http://127.0.0.1:2",
    store: storeWith({}) as never,
    tokens: { issue: (id: string) => { issued.push(id); return "t"; }, revoke: () => undefined } as never,
  });
  let error: unknown;
  try {
    await client.command("s1", "continue", { researchId: "research-1" });
  } catch (reason: unknown) {
    error = reason;
  } finally {
    client.close();
    globalThis.fetch = original;
  }
  return { error, issued, sent };
}

test("continue refuses a research whose token budget is spent", async () => {
  const attempt = await continueAttempt("budget_exhausted");
  assert.match(String(attempt.error), /increase the token limit and start a new research/);
  assert.deepEqual(attempt.sent.map((payload) => payload.operation), ["get"], "only the status read reached the engine; nothing was started");
  assert.deepEqual(attempt.issued, [], "no model grant was issued for a terminal research");
});

test("continue still restarts a paused research", async () => {
  const attempt = await continueAttempt("paused");
  assert.equal(attempt.error, undefined);
  assert.deepEqual(attempt.sent.map((payload) => payload.operation), ["get", "continue"]);
  assert.deepEqual(attempt.issued, ["research-1"]);
});

/** An engine stub that records operations, answers with `status()`, and lets a test drive the stream. */
function engineStub(options: { status?: () => string; statuses?: Record<string, string> } = {}) {
  const sent: Array<{ operation: string; researchId?: string }> = [];
  const encoder = new TextEncoder();
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string; researchId?: string };
    // Only command reads are counted: the events POST carries `operation: "get"`
    // too, and it is the stream, not a read the sweep made.
    if (String(url).endsWith("/idea-tree/research/events")) {
      const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
      return { ok: true, body } as never;
    }
    sent.push(payload);
    const status = options.statuses?.[payload.operation] ?? options.status?.() ?? (payload.operation === "create" ? "running" : "completed");
    return { ok: true, json: async () => researchView(status, payload.researchId) } as never;
  }) as never;
  return {
    operations: () => sent.map((payload) => payload.operation),
    frames: (...statuses: string[]) => { for (const status of statuses) stream?.enqueue(encoder.encode(`data: ${JSON.stringify(researchView(status))}\n\n`)); },
    closeStream: () => stream?.close(),
    restore: () => { globalThis.fetch = original; },
  };
}

/** A created research, its client and the grants the client revoked after creating it. */
async function startedResearch(engine: ReturnType<typeof engineStub>) {
  const revoked: string[] = [];
  // Every issue is a distinguishable grant: a resumed research must keep the one it
  // just received, and a token is how a retirement tells the generations apart.
  let issued = 0;
  const client = createIdeaResearchClient({
    url: "http://127.0.0.1:1",
    apiOrigin: "http://127.0.0.1:2",
    store: storeWith({}) as never,
    tokens: { issue: () => `t${(issued += 1)}`, revoke: (id: string) => revoked.push(id) } as never,
  });
  const created = await client.command("s1", "create", { objective: "Compare treatments" });
  // Creating a research clears any grant a previous research with the same id held;
  // that revoke is not the retirement these tests are about.
  revoked.length = 0;
  return { client, id: created.research.id as string, revoked };
}

/** Let the sweep's fire-and-forget read reach the engine stub. */
async function settle() {
  for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("a watched research is retired by its terminal frame and never read on a timer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const engine = engineStub();
  const { client, id, revoked } = await startedResearch(engine);
  try {
    assert.deepEqual(engine.operations(), ["create"]);
    const stream = await client.events("s1", id, new AbortController().signal);
    const reader = stream.getReader();
    engine.frames("running");
    await reader.read();
    // The stream is the only read: a sweep while it is open must ask nothing.
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(engine.operations(), ["create"], "a watched research is not re-read");
    assert.deepEqual(revoked, [], "the research is still live, so its grant stays");
    engine.frames("completed");
    await reader.read();
    assert.deepEqual(revoked, [id], "the terminal frame retires the grant");
    engine.closeStream();
    await reader.read().catch(() => undefined);
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(engine.operations(), ["create"], "a retired grant is not read again");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a research nobody watches is retired by one fallback read", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let status = "running";
  const engine = engineStub({ status: () => status });
  const { client, id, revoked } = await startedResearch(engine);
  try {
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(engine.operations(), ["create", "get"], "an unwatched research gets exactly one read per sweep");
    assert.deepEqual(revoked, []);
    status = "completed";
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(engine.operations(), ["create", "get", "get"]);
    assert.deepEqual(revoked, [id], "the read that sees the terminal state retires the grant");
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(engine.operations(), ["create", "get", "get"], "nothing is read once the grant is gone");
  } finally {
    client.close();
    engine.restore();
  }
});

test("closing the page keeps the grant until the research settles", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let status = "running";
  const engine = engineStub({ status: () => status });
  const { client, id, revoked } = await startedResearch(engine);
  try {
    const controller = new AbortController();
    const stream = await client.events("s1", id, controller.signal);
    const reader = stream.getReader();
    engine.frames("running");
    await reader.read();
    controller.abort();
    assert.deepEqual(revoked, [], "an abandoned stream does not cancel the research it was watching");
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(engine.operations(), ["create", "get"], "the fallback read covers the closed page");
    status = "ended";
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(revoked, [id]);
  } finally {
    client.close();
    engine.restore();
  }
});

test("a terminal frame from the stream that ended does not retire the grant a continue just issued", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  // `pause` and the resume check answer the pausable state `continue` accepts, and
  // the resumed run is live; the sweep's later read finds the stub paused again.
  const engine = engineStub({ statuses: { get: "paused", pause: "paused", continue: "running" } });
  const { client, id, revoked } = await startedResearch(engine);
  try {
    // The panel is watching the first run; the user pauses it and resumes it from
    // the same card, which issues a new grant for the same research id.
    const stream = await client.events("s1", id, new AbortController().signal);
    const reader = stream.getReader();
    engine.frames("running");
    await reader.read();
    const paused = await client.command("s1", "pause", { researchId: id });
    assert.equal(paused.research.status, "paused", "the pause retired the grant the stream was opened for");
    await client.command("s1", "continue", { researchId: id });
    const revokesAfterResume = revoked.length;
    // The old stream now reports the run that ended, and its frame must not be
    // taken as the end of the run the user just started.
    engine.frames("completed");
    await reader.read();
    assert.equal(revoked.length, revokesAfterResume,
      "a frame from the previous stream leaves the fresh grant alone");
    engine.closeStream();
    await reader.read().catch(() => undefined);
    // The fresh grant is live: nothing was lost, so the fallback sweep now covers it.
    t.mock.timers.tick(5_000);
    await settle();
    // `continue` reads the research once to check it is resumable; after that the
    // only request is the sweep's, which proves the fresh grant is still tracked.
    assert.deepEqual(engine.operations(), ["create", "pause", "get", "continue", "get"],
      "the resumed research is still tracked and settled by the one fallback read");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a stream the consumer throws away stops counting as a listener", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const engine = engineStub();
  const { client, id } = await startedResearch(engine);
  try {
    const stream = await client.events("s1", id, new AbortController().signal);
    const reader = stream.getReader();
    engine.frames("running");
    await reader.read();
    // A consumer that cancels its reader leaves no abort signal behind: the release
    // has to come from the stream itself, or this research would never be swept for
    // the rest of the process's life.
    await reader.cancel();
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(engine.operations(), ["create", "get"],
      "the fallback read resumes once the abandoned stream has let go");
  } finally {
    client.close();
    engine.restore();
  }
});

/** A store whose Session can be deleted, so `getSession` can answer nothing. */
function deletableStore() {
  let session: { id: string; projectId: string } | undefined = { id: "s1", projectId: "p1" };
  return {
    ...storeWith({}),
    getSession: () => session,
    assertSessionWritable: () => {
      if (!session) throw new Error("Session not found");
      return session;
    },
    deleteSessionRecord: () => { session = undefined; },
  };
}

/**
 * A client that created a research with a real `RunTokenRegistry` grant for one
 * Session, plus the two failures a Session delete can hit on the way to the
 * engine.
 */
async function startedGrant() {
  const sent: Array<{ operation: string; researchId?: string; llm?: { token: string } }> = [];
  let cleanupFailure: { status: number } | { transport: true } | undefined;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as (typeof sent)[number];
    sent.push(payload);
    if (cleanupFailure && "transport" in cleanupFailure) throw new TypeError("fetch failed");
    if (cleanupFailure) {
      return { ok: false, status: cleanupFailure.status, json: async () => ({ detail: "engine unavailable" }) } as never;
    }
    return { ok: true, json: async () => researchView("running", payload.researchId) } as never;
  }) as never;
  const store = deletableStore();
  const tokens = new RunTokenRegistry();
  const client = createIdeaResearchClient({
    url: "http://127.0.0.1:1",
    apiOrigin: "http://127.0.0.1:2",
    store: store as never,
    tokens,
  });
  const created = await client.command("s1", "create", { objective: "Compare treatments" });
  return {
    client, store, tokens,
    id: created.research.id as string,
    token: sent[0]!.llm!.token,
    operations: () => sent.map((payload) => payload.operation),
    failCleanup: (failure: { status: number } | { transport: true }) => { cleanupFailure = failure; },
    restore: () => { globalThis.fetch = original; },
  };
}

test("a Session delete the sidecar rejects still retires that Session's research grants", async () => {
  const run = await startedGrant();
  try {
    assert.ok(run.tokens.resolve(run.id, run.token), "the live research's grant answers before the delete");
    run.failCleanup({ status: 503 });
    await assert.rejects(run.client.cleanup("p1", "s1"), /Research cleanup failed: HTTP 503/,
      "the engine-side cleanup failure still surfaces");
    assert.deepEqual(run.operations(), ["create", "delete"], "the sidecar delete was still attempted");
    assert.equal(run.tokens.resolve(run.id, run.token), undefined,
      "the credential of a deleted Session does not outlive it");
  } finally {
    run.client.close();
    run.restore();
  }
});

test("a Session delete that never reaches the sidecar still retires its research grants", async () => {
  const run = await startedGrant();
  try {
    assert.ok(run.tokens.resolve(run.id, run.token), "the live research's grant answers before the delete");
    run.failCleanup({ transport: true });
    await assert.rejects(run.client.cleanup("p1", "s1"), /fetch failed/);
    assert.equal(run.tokens.resolve(run.id, run.token), undefined,
      "a transport error must not leak the credential either");
  } finally {
    run.client.close();
    run.restore();
  }
});

test("a grant whose Session record is gone is retired by the sweep instead of re-read", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const run = await startedGrant();
  try {
    assert.ok(run.tokens.resolve(run.id, run.token), "the live research's grant answers before the delete");
    run.store.deleteSessionRecord();
    t.mock.timers.tick(5_000);
    await settle();
    assert.equal(run.tokens.resolve(run.id, run.token), undefined,
      "a missing Session record is terminal, so the orphan grant is retired");
    assert.deepEqual(run.operations(), ["create"], "no read is attempted for a Session that no longer exists");
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(run.operations(), ["create"], "the retired grant stops costing a wakeup every sweep");
  } finally {
    run.client.close();
    run.restore();
  }
});

/** A registry that records the grants the client issued, so a test can ask the
 *  same question the LLM proxy asks: would the engine's next call be admitted? */
function recordingTokens() {
  const registry = new RunTokenRegistry();
  const issued: Array<{ researchId: string; token: string }> = [];
  return {
    registry,
    ids: () => issued.map((item) => item.researchId),
    last(researchId: string) {
      const entry = [...issued].reverse().find((item) => item.researchId === researchId);
      return entry === undefined ? undefined : registry.resolve(researchId, entry.token);
    },
    api: {
      issue: (researchId: string, sessionId: string, modelId: string) => {
        const token = registry.issue(researchId, sessionId, modelId);
        issued.push({ researchId, token });
        return token;
      },
      revoke: (researchId: string) => registry.revoke(researchId),
    },
  };
}

/**
 * An engine that has already scheduled the run when its answer is lost, plus what
 * a later read-back finds. `after: "lost"` makes the read-back fail too, which is
 * the case where nothing at all is known.
 */
function losingEngine(options: { before?: string; after: "running" | "paused" | "completed" | "failed" | "lost" }) {
  const operations: string[] = [];
  const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  let lost = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    operations.push(payload.operation);
    if (payload.operation === "continue" || payload.operation === "create") {
      lost = true;
      throw timeout();
    }
    if (!lost) return { ok: true, json: async () => researchView(options.before ?? "paused") } as never;
    if (options.after === "lost") throw timeout();
    return { ok: true, json: async () => researchView(options.after) } as never;
  }) as never;
  return { operations, restore: () => { globalThis.fetch = original; } };
}

function clientWith(tokens: ReturnType<typeof recordingTokens>) {
  return createIdeaResearchClient({
    url: "http://127.0.0.1:1",
    apiOrigin: "http://127.0.0.1:2",
    store: storeWith({}) as never,
    tokens: tokens.api as never,
  });
}

test("a continue whose answer is lost keeps the grant when the research is running", async () => {
  const tokens = recordingTokens();
  const engine = losingEngine({ after: "running" });
  const client = clientWith(tokens);
  try {
    // The engine started the run before it stopped answering: the command took
    // effect, so the caller gets the state the engine reports, not an error.
    const view = await client.command("s1", "continue", { researchId: "research-1" });
    assert.equal(view.research.status, "running");
    assert.deepEqual(engine.operations, ["get", "continue", "get"],
      "the lost answer is followed by exactly one read-back");
    assert.ok(tokens.last("research-1"),
      "the next model call the engine makes is still admitted — the run is not left without a credential");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a create whose answer is lost keeps the grant when the research is running", async () => {
  const tokens = recordingTokens();
  const engine = losingEngine({ after: "running" });
  const client = clientWith(tokens);
  try {
    const view = await client.command("s1", "create", { objective: "Compare treatments" });
    assert.equal(view.research.status, "running");
    const researchId = tokens.ids()[0];
    assert.ok(researchId, "the create issued a grant for the research it started");
    assert.ok(tokens.last(researchId),
      "the research the answer never confirmed keeps the credential its run needs");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a command the engine refused gives its grant back", async () => {
  const tokens = recordingTokens();
  const original = globalThis.fetch;
  const operations: string[] = [];
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    operations.push(payload.operation);
    if (payload.operation === "continue") {
      return { ok: false, status: 409, json: async () => ({ detail: "Research is not resumable" }) } as never;
    }
    return { ok: true, json: async () => researchView("paused") } as never;
  }) as never;
  const client = clientWith(tokens);
  try {
    await assert.rejects(client.command("s1", "continue", { researchId: "research-1" }), /not resumable/);
    assert.deepEqual(operations, ["get", "continue"],
      "an answered refusal needs no read-back: the engine said it started nothing");
    assert.equal(tokens.last("research-1"), undefined, "the grant it issued goes back");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a command whose answer is lost gives its grant back when the research did not start", async () => {
  const tokens = recordingTokens();
  const engine = losingEngine({ after: "paused" });
  const client = clientWith(tokens);
  try {
    await assert.rejects(client.command("s1", "continue", { researchId: "research-1" }), /timeout/i);
    assert.deepEqual(engine.operations, ["get", "continue", "get"],
      "the read-back is what decides this, not the missing answer");
    assert.equal(tokens.last("research-1"), undefined,
      "nothing is running, so the credential it was issued is revoked");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a command nobody can be asked about keeps its grant and says so", async () => {
  const tokens = recordingTokens();
  const engine = losingEngine({ after: "lost" });
  const client = clientWith(tokens);
  try {
    await assert.rejects(
      client.command("s1", "continue", { researchId: "research-1" }),
      /could not be read back.*credential was kept/s,
    );
    assert.ok(tokens.last("research-1"),
      "with no fact to act on, the credential is kept rather than stranding a run that may have started");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a research the engine never created gives its grant back when it says it does not know it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const tokens = recordingTokens();
  const operations: string[] = [];
  const original = globalThis.fetch;
  const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  // The command and its read-back both lose their answers; later reads reach an
  // engine that answers. The research was never created, so its `get` is a 404.
  let reachable = false;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    operations.push(payload.operation);
    if (!reachable) throw timeout();
    return { ok: false, status: 404, json: async () => ({ detail: "Research not found" }) } as never;
  }) as never;
  const client = clientWith(tokens);
  try {
    await assert.rejects(
      client.command("s1", "create", { objective: "Compare treatments" }),
      /could not be read back/,
    );
    const researchId = tokens.ids()[0];
    assert.ok(researchId, "the create issued a token");
    assert.ok(tokens.last(researchId), "nothing is known yet, so the grant waits for the engine");
    reachable = true;
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(operations, ["create", "get", "get"], "the fallback sweep asks once");
    assert.equal(tokens.last(researchId), undefined,
      "a research the engine does not know will never report a terminal state, so the 404 retires the grant");
    t.mock.timers.tick(5_000);
    await settle();
    assert.deepEqual(operations, ["create", "get", "get"], "a retired grant is not read again");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a command that took effect and already ended reports the research instead of failing", async () => {
  const tokens = recordingTokens();
  // The command found the research paused and the read-back finds it completed:
  // the resumed run happened and is over, so the caller is not told it failed.
  const engine = losingEngine({ before: "paused", after: "completed" });
  const client = clientWith(tokens);
  try {
    const view = await client.command("s1", "continue", { researchId: "research-1" });
    assert.equal(view.research.status, "completed");
    assert.deepEqual(engine.operations, ["get", "continue", "get"],
      "the read-back is what reports the run that happened");
    assert.equal(tokens.last("research-1"), undefined, "the research ended, so its grant is retired");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a create whose research already ended still reports the research it made", async () => {
  const tokens = recordingTokens();
  const engine = losingEngine({ after: "failed" });
  const client = clientWith(tokens);
  try {
    const view = await client.command("s1", "create", { objective: "Compare treatments" });
    assert.equal(view.research.status, "failed");
    const researchId = tokens.ids()[0];
    assert.ok(researchId, "the create issued a grant for the research it started");
    assert.equal(tokens.last(researchId), undefined,
      "the research exists and has ended, so retrying would only make a second one");
  } finally {
    client.close();
    engine.restore();
  }
});

test("a resumed run that ends where it started is still reported as having run", async () => {
  const tokens = recordingTokens();
  const operations: string[] = [];
  const original = globalThis.fetch;
  let resumed = false;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    operations.push(payload.operation);
    if (payload.operation === "continue") {
      resumed = true;
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }
    const view = researchView("interrupted");
    if (!resumed) return { ok: true, json: async () => view } as never;
    // The resumed run started and died again on the same cause: the state's name
    // comes back the same, but the attempt left another round, its usage and the
    // engine's own reason behind it.
    return { ok: true, json: async () => ({ ...view,
      research: { ...view.research, round: 1, tokens: 40, reason: "the run was interrupted again" } }) } as never;
  }) as never;
  const client = clientWith(tokens);
  try {
    const view = await client.command("s1", "continue", { researchId: "research-1" });
    assert.deepEqual(operations, ["get", "continue", "get"], "the lost answer took the read-back path");
    assert.equal(view.research.status, "interrupted", "the caller gets the state the engine reports");
    assert.equal(view.research.reason, "the run was interrupted again",
      "the engine's reason for the second stop reaches the caller instead of a timeout");
    assert.equal(tokens.last("research-1"), undefined, "the run ended, so its grant is retired");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a resumed run that fails the same way again is still reported as having run", async () => {
  const tokens = recordingTokens();
  const original = globalThis.fetch;
  let resumed = false;
  const failed = (activity: string, startedAt: string) =>
    ({ id: activity, kind: "model", startedAt, status: "failed", detail: "Model HTTP 401: invalid api key" });
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    if (payload.operation === "continue") {
      resumed = true;
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }
    const view = researchView("interrupted") as ReturnType<typeof researchView> & { research: Record<string, unknown> };
    const activities = resumed
      ? [failed("a1", "2026-11-27T01:00:00Z"), failed("a2", "2026-11-27T01:05:00Z")]
      : [failed("a1", "2026-11-27T01:00:00Z")];
    // Same round, same usage, same reason text: only the new activity says a
    // second call was made — and that is the only mark the engine leaves when a
    // resumed run fails again on the same cause.
    return { ok: true, json: async () => ({ ...view,
      research: { ...view.research, tokens: 40, reason: "Model HTTP 401: invalid api key", activities } }) } as never;
  }) as never;
  const client = clientWith(tokens);
  try {
    const view = await client.command("s1", "continue", { researchId: "research-1" });
    assert.equal(view.research.activities?.length, 2, "the caller gets the attempt the engine recorded");
    assert.equal(view.research.reason, "Model HTTP 401: invalid api key",
      "the engine's reason reaches the caller instead of a timeout");
    assert.equal(tokens.last("research-1"), undefined, "the run ended, so its grant is retired");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a continue whose read-back leaves everything where it was reports the failure", async () => {
  const tokens = recordingTokens();
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    if (payload.operation === "continue") {
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }
    // Nothing moved: no round, no usage, no reason. Nothing ran, so the command
    // failed and the grant it was issued goes back.
    return { ok: true, json: async () => researchView("interrupted") } as never;
  }) as never;
  const client = clientWith(tokens);
  try {
    await assert.rejects(client.command("s1", "continue", { researchId: "research-1" }), /aborted due to timeout/);
    assert.equal(tokens.last("research-1"), undefined, "nothing ran, so the grant goes back");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a non-JSON answer that refuses the command is still a refusal", async () => {
  const tokens = recordingTokens();
  const operations: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    operations.push(payload.operation);
    if (payload.operation === "create") {
      // The engine refuses with a page, not with JSON: the status decides, not the body.
      return { ok: false, status: 409, json: async () => { throw new SyntaxError("Unexpected token '<'"); } } as never;
    }
    return { ok: true, json: async () => researchView("paused") } as never;
  }) as never;
  const client = clientWith(tokens);
  try {
    await assert.rejects(client.command("s1", "create", { objective: "Compare treatments" }), /HTTP 409/);
    assert.deepEqual(operations, ["create"], "an answered refusal needs no read-back");
    const researchId = tokens.ids()[0];
    assert.ok(researchId, "the create issued a token");
    assert.equal(tokens.last(researchId), undefined, "nothing started, so the grant goes back");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a 5xx is a lost answer, not a refusal", async () => {
  const tokens = recordingTokens();
  const operations: string[] = [];
  const original = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    operations.push(payload.operation);
    if (payload.operation === "continue") {
      return { ok: false, status: 503, json: async () => ({ detail: "engine busy" }) } as never;
    }
    return { ok: true, json: async () => researchView(reads++ === 0 ? "paused" : "running") } as never;
  }) as never;
  const client = clientWith(tokens);
  try {
    // The engine saves `running` and schedules the run before it builds its answer,
    // so a 503 arrives with the run already going: that is a lost answer, and the
    // read-back decides before any credential is taken away.
    const view = await client.command("s1", "continue", { researchId: "research-1" });
    assert.equal(view.research.status, "running");
    assert.deepEqual(operations, ["get", "continue", "get"], "the 5xx took the read-back path");
    assert.ok(tokens.last("research-1"), "the run that started keeps its credential");
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a read-back that itself answers 5xx keeps the grant and the durable target", async () => {
  const tokens = recordingTokens();
  const { store, calls } = trackedStore(false);
  const operations: string[] = [];
  const original = globalThis.fetch;
  let reads = 0;
  let completed = false;
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { operation: string };
    operations.push(payload.operation);
    if (payload.operation === "continue") {
      return { ok: false, status: 503, json: async () => ({ detail: "engine busy" }) } as never;
    }
    if (completed) {
      return { ok: true, json: async () => researchView("completed") } as never;
    }
    // The resumability read answers; the read-back after the lost command does not.
    if (reads++ === 0) return { ok: true, json: async () => researchView("paused") } as never;
    return { ok: false, status: 503, json: async () => ({ detail: "engine busy" }) } as never;
  }) as never;
  const client = createIdeaResearchClient({
    url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens: tokens.api as never,
  });
  try {
    await assert.rejects(
      client.command("s1", "continue", { researchId: "research-1" }),
      /could not be read back.*credential was kept/s,
    );
    assert.deepEqual(operations, ["get", "continue", "get"], "the read-back is made, and it failed");
    assert.ok(tokens.last("research-1"), "a 5xx read-back says nothing about whether the run is live");
    assert.deepEqual(calls.recorded, ["research-1"], "the target was durable before the lost answer");
    assert.deepEqual(calls.cleared, []);
    completed = true;
    await client.targetStatus("s1", "research-1");
    await client.targetStatus("s1", "research-1");
    assert.equal(calls.background.length, 1, "the later completed view writes exactly one notice");
    assert.deepEqual(calls.cleared, ["research-1"]);
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("a terminal research writes one background completion notice", async () => {
  const calls: Array<{ owner: unknown; id: string; message: string }> = [];
  const store = {
    ...storeWith({}),
    notifications: { background: (owner: unknown, id: string, message: string) => calls.push({ owner, id, message }) },
    isIdeaBackgroundTarget: () => true,
    clearIdeaBackgroundTarget: () => {},
    recordIdeaBackgroundTarget: () => {},
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({
      research: { id: "research-1", status: "completed", objective: "Compare treatments" },
      graph: { edges: [], nodes: [], objective: "Compare treatments", revision: 0, treeId: "research-1" },
    }),
  })) as never;
  try {
    const client = createIdeaResearchClient({
      url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens,
    });
    await client.command("s1", "get", { researchId: "research-1" });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.owner, { sessionId: "s1", agentId: "main" });
    assert.equal(calls[0]!.id, "research-1");
    assert.match(calls[0]!.message, /finished with status completed/);
  } finally {
    globalThis.fetch = original;
  }
});

function trackedStore(initialTracked = true) {
  const calls = { background: [] as Array<{ id: string; message: string }>, markRead: [] as string[], cleared: [] as string[], recorded: [] as string[] };
  let tracked = initialTracked;
  const store = {
    ...storeWith({}),
    notifications: {
      background: (_owner: unknown, id: string, message: string) => calls.background.push({ id, message }),
      markRead: (_owner: unknown, _kind: string, id: string) => { calls.markRead.push(id); return true; },
    },
    isIdeaBackgroundTarget: (_session: string, _id: string) => tracked,
    clearIdeaBackgroundTarget: (_session: string, id: string) => { tracked = false; calls.cleared.push(id); },
    recordIdeaBackgroundTarget: (_session: string, id: string) => { tracked = true; calls.recorded.push(id); },
  };
  return { store, calls };
}

test("listing or pausing a resting research never emits a completion notice", async () => {
  const { store, calls } = trackedStore(false);
  const original = globalThis.fetch;
  let status = "paused";
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ research: { id: "research-1", status, objective: "Compare", phase: "ideate", round: 1, batch: [], batchCompleted: 0, tokens: 0 },
      graph: { edges: [], nodes: [], objective: "Compare", revision: 0, treeId: "research-1" } }),
  })) as never;
  try {
    const client = createIdeaResearchClient({ url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens });
    await client.command("s1", "list");
    await client.command("s1", "pause", { researchId: "research-1" });
    assert.deepEqual(calls.background, []);
  } finally {
    globalThis.fetch = original;
  }
});

test("the Agent reading a terminal research marks its background notice read", async () => {
  const { store, calls } = trackedStore();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({
      research: { id: "research-1", status: "completed", objective: "Compare" },
      graph: { edges: [], nodes: [{ id: "ROOT", insight: "done", kind: "insight" }], objective: "Compare", revision: 0, treeId: "research-1" },
    }),
  })) as never;
  try {
    const client = createIdeaResearchClient({ url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens });
    await client.summary("s1", "research-1");
    assert.equal(calls.background.length, 1);
    assert.deepEqual(calls.markRead, ["research-1"]);
    assert.deepEqual(calls.cleared, ["research-1"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a persisted target is checked after a restart with no in-memory grant", async () => {
  const { store, calls } = trackedStore();
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ research: { id: "research-1", status: "completed", objective: "Compare" },
      graph: { edges: [], nodes: [], objective: "Compare", revision: 0, treeId: "research-1" } }),
  })) as never;
  try {
    const client = createIdeaResearchClient({ url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens });
    await client.targetStatus("s1", "research-1");
    await client.targetStatus("s1", "research-1");
    assert.equal(calls.background.length, 1, "the unique notice and cleared target stop a second wake");
    assert.match(calls.background[0]!.message, /finished with status completed/);
  } finally {
    globalThis.fetch = original;
  }
});

test("background target storage stays safe before the SessionStore loads", async () => {
  const root = await mkdtemp(join(tmpdir(), "idea-target-unloaded-"));
  try {
    const store = new SessionStore(root);
    assert.deepEqual(store.listIdeaBackgroundTargets(), []);
    assert.equal(store.isIdeaBackgroundTarget("s1", "research-1"), false);
    store.recordIdeaBackgroundTarget("s1", "research-1");
    store.clearIdeaBackgroundTarget("s1", "research-1");
    store.clearIdeaBackgroundTargetsForSession("s1");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a persisted target the engine no longer knows emits one notice and clears", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const calls = { background: [] as Array<{ id: string; message: string }>, cleared: [] as string[] };
  let tracked = true;
  const store = {
    ...storeWith({}),
    notifications: { background: (_owner: unknown, id: string, message: string) => calls.background.push({ id, message }) },
    listIdeaBackgroundTargets: () => tracked ? [{ sessionId: "s1", researchId: "research-gone" }] : [],
    isIdeaBackgroundTarget: () => tracked,
    clearIdeaBackgroundTarget: (_session: string, id: string) => { tracked = false; calls.cleared.push(id); },
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, status: 404, json: async () => ({ detail: "no such research" }) })) as never;
  const client = createIdeaResearchClient({ url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens: recordingTokens().api as never });
  try {
    context.mock.timers.tick(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.background.length, 1);
    assert.match(calls.background[0]!.message, /no longer exists/);
    assert.deepEqual(calls.cleared, ["research-gone"]);
  } finally {
    client.close();
    context.mock.timers.reset();
    globalThis.fetch = original;
  }
});

test("a paused persisted target is cleared and not polled again", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const calls = { background: [] as Array<{ id: string; message: string }>, cleared: [] as string[] };
  let tracked = true;
  let reads = 0;
  const store = {
    ...storeWith({}),
    notifications: { background: (_owner: unknown, id: string, message: string) => calls.background.push({ id, message }) },
    listIdeaBackgroundTargets: () => tracked ? [{ sessionId: "s1", researchId: "research-1" }] : [],
    isIdeaBackgroundTarget: () => tracked,
    clearIdeaBackgroundTarget: (_session: string, id: string) => { tracked = false; calls.cleared.push(id); },
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { reads += 1; return { ok: true, json: async () => researchView("paused") } as never; }) as never;
  const client = createIdeaResearchClient({ url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens: recordingTokens().api as never });
  try {
    context.mock.timers.tick(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    context.mock.timers.tick(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 1, "the paused target is read once, then dropped");
    assert.deepEqual(calls.cleared, ["research-1"]);
    assert.deepEqual(calls.background, []);
  } finally {
    client.close();
    context.mock.timers.reset();
    globalThis.fetch = original;
  }
});

test("archiving while create awaits the engine does not record a background target", async () => {
  const { store, calls } = trackedStore(false);
  let session = { id: "s1", projectId: "p1", archivedAt: undefined as string | undefined };
  store.getSession = () => session as never;
  const original = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const payload = JSON.parse(init.body) as { researchId: string };
    entered();
    await gate;
    return { ok: true, json: async () => researchView("running", payload.researchId) } as never;
  }) as never;
  const client = createIdeaResearchClient({
    url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens: recordingTokens().api as never,
  });
  try {
    const pending = client.command("s1", "create", { objective: "Compare treatments" });
    await started;
    session = { ...session, archivedAt: "2026-01-01T00:00:00.000Z" };
    release();
    const view = await pending;
    assert.equal(view.research.status, "running");
    assert.ok(calls.recorded.includes(view.research.id), "the target was recorded before the engine answered");
    assert.ok(calls.cleared.includes(view.research.id), "archiving during the request clears the target");
    assert.equal(store.isIdeaBackgroundTarget("s1", view.research.id), false);
  } finally {
    client.close();
    globalThis.fetch = original;
  }
});

test("the persisted-target sweep clears a target when the Session was archived", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const calls = { cleared: [] as string[] };
  let reads = 0;
  const store = {
    ...storeWith({}),
    getSession: () => ({ id: "s1", projectId: "p1", archivedAt: "2026-01-01T00:00:00.000Z" }),
    listIdeaBackgroundTargets: () => [{ sessionId: "s1", researchId: "research-archived" }],
    clearIdeaBackgroundTarget: (_session: string, id: string) => calls.cleared.push(id),
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { reads += 1; return { ok: true, json: async () => researchView("running") } as never; }) as never;
  const client = createIdeaResearchClient({ url: "http://127.0.0.1:1", apiOrigin: "http://127.0.0.1:2", store: store as never, tokens: recordingTokens().api as never });
  try {
    context.mock.timers.tick(5_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 0, "an archived Session is not polled");
    assert.deepEqual(calls.cleared, ["research-archived"]);
  } finally {
    client.close();
    context.mock.timers.reset();
    globalThis.fetch = original;
  }
});
