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

/**
 * The model proxy, from the angle that matters: what a compromised sidecar can
 * and cannot do with what it was handed.
 *
 * The sidecar executes model-written code. The security claim of this design is
 * that the worst it can do with its credential is spend the run it belongs to —
 * so the tests are about the token's blast radius, not about the happy path.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { after, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
// Hooks are frozen once collection ends, so a helper a test body calls cannot
// register one while it runs. It hands its teardown to this list instead, and
// the one hook declared here — at collection time — drains it, which is the
// order the module-level `after` calls used to run in.
const cleanups: Array<() => unknown> = [];
const cleanup = (fn: () => unknown) => { cleanups.push(fn); };
after(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";


import type { ModelInvocationUsage } from "@sciencediscovery/schema";

import { handleEvolveCompletion, RunTokenRegistry } from "./llm-proxy.js";

const MODEL = { baseUrl: "http://127.0.0.1:1", id: "model-1", model: "glm-5.2", name: "GLM" };

/** Just enough store for the proxy: the model and its (secret) key. */
function fakeStore(overrides: { apiToken?: string | (() => string); managedCredits?: boolean; model?: typeof MODEL | undefined } = {}) {
  const recorded: ModelInvocationUsage[] = [];
  return {
    recorded,
    store: {
      appendModelInvocationUsage: async (record: ModelInvocationUsage) => { recorded.push(record); },
      resolveProxy: () => ({ mode: "direct" }),
      getModel: () => ("model" in overrides ? overrides.model : MODEL),
      getModelApiToken: () => {
        if (!("apiToken" in overrides)) return "sk-provider-secret";
        return typeof overrides.apiToken === "function" ? overrides.apiToken() : overrides.apiToken;
      },
      isManagedCreditsModel: () => overrides.managedCredits === true,
      listProviders: () => [],
    } as never,
  };
}

/** Mount the handler on a bare server: `createApiServer` cannot be imported on
 *  macOS (its environment probe shells out to `/usr/bin/bash`). */
async function mount(deps: Parameters<typeof handleEvolveCompletion>[3]): Promise<{ origin: string }> {
  // Existing fixtures describe completed Chat messages. Serve them as actual
  // SSE deltas now that the proxy requests streaming from the provider.
  const transport = deps.fetchImpl;
  if (transport) deps = { ...deps, fetchImpl: (async (...args: Parameters<typeof fetch>) => {
    const response = await transport(...args);
    if (!response.ok || response.headers.get("content-type")?.includes("text/event-stream")) return response;
    const payload = await response.json() as any;
    return new Response(`data: ${JSON.stringify({ choices: payload.choices.map((c: any) => ({ delta: c.message, finish_reason: c.finish_reason ?? "stop" })), usage: payload.usage })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch };
  const server: Server = createServer((request, response) => {
    const match = request.url?.match(/^\/internal\/evolve-llm\/([^/]+)\/v1\/chat\/completions$/);
    if (!match || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    void handleEvolveCompletion(request, response, decodeURIComponent(match[1]!), deps)
      .catch((error: unknown) => {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: String(error) }));
      });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup(() => new Promise<void>((closed) => { server.close(() => closed()); }));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { origin: `http://127.0.0.1:${port}` };
}

function completion(origin: string, runId: string, token?: string) {
  return fetch(`${origin}/internal/evolve-llm/${runId}/v1/chat/completions`, {
    body: JSON.stringify({ messages: [{ content: "improve this program", role: "user" }] }),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    method: "POST",
  });
}

test("a run token buys exactly one run's completions and nothing else", async () => {
  const tokens = new RunTokenRegistry();
  const { recorded, store } = fakeStore();
  const upstream: Array<{ authorization?: string; body: unknown; url: string }> = [];
  const { origin } = await mount({
    fetchImpl: (async (url: string, init: RequestInit) => {
      upstream.push({
        authorization: (init.headers as Record<string, string>).authorization,
        body: JSON.parse(String(init.body)),
        url: String(url),
      });
      return new Response(JSON.stringify({
        choices: [{ message: { content: "```python\nprint(1)\n```" } }],
        usage: { completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 12 }, prompt_tokens: 100, total_tokens: 140 },
      }), { headers: { "content-type": "application/json" }, status: 200 });
    }) as never,
    store,
    tokens,
  });

  const token = tokens.issue("run-1", "s1", "model-1");
  const ok = await completion(origin, "run-1", token);
  assert.equal(ok.status, 200);
  const body = await ok.json() as { usage: { completion_tokens_details: { reasoning_tokens: number } } };
  assert.equal(body.usage.completion_tokens_details.reasoning_tokens, 12);

  // The same token is worthless for any other run.
  assert.equal((await completion(origin, "run-2", token)).status, 401);

  // The provider key never left the control plane: it is on the upstream call
  // and nowhere the sidecar can see.
  assert.equal(upstream[0]?.authorization, "Bearer sk-provider-secret");
  assert.notEqual(token, "sk-provider-secret");

  // The URL, not just the body. A profile's base URL already carries the
  // provider's version segment — the convention every other caller in this
  // product follows — and appending another produced a 404 the proxy faithfully
  // forwarded, so every expansion became an empty reply. This assertion is here
  // because its absence is what let that reach a deployment.
  assert.equal(upstream[0]?.url, "http://127.0.0.1:1/chat/completions");

  // The spend is attributed, so it shows up as evolution rather than nowhere.
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.runId, "run-1");
  assert.equal(recorded[0]?.sessionId, "s1");
  assert.equal(recorded[0]?.invocationKind, "evolve");
  assert.equal(recorded[0]?.totalTokens, 140);
  assert.equal(recorded[0]?.usageStatus, "reported");
});

test("every proxied completion of one run keeps its own ledger identity", async () => {
  // The ledger's idempotency key is
  // (sessionId, invocationId, invocationKind, attemptIndex), so a run-scoped
  // `invocationId` at a constant `attemptIndex` made calls 2..N indistinguishable
  // from a replay of call 1: an Evolve run recorded 1 row for 73 calls and 0.83%
  // of its tokens, with nothing logged (#1132). The axis that has to differ per
  // call is `invocationId`; `runId` is what keeps the spend attributable to the
  // run.
  const tokens = new RunTokenRegistry();
  const { recorded, store } = fakeStore();
  const { origin } = await mount({
    fetchImpl: (async () => new Response(JSON.stringify({
      choices: [{ message: { content: "```python\nprint(1)\n```" } }],
      usage: { completion_tokens: 40, prompt_tokens: 100, total_tokens: 140 },
    }), { headers: { "content-type": "application/json" }, status: 200 })) as never,
    store,
    tokens,
  });

  const token = tokens.issue("run-1", "s1", "model-1");
  for (let call = 0; call < 3; call += 1) {
    assert.equal((await completion(origin, "run-1", token)).status, 200);
  }

  assert.equal(recorded.length, 3, "one row per proxied completion, not one per run");
  // The fake store only records; the real ledger keeps one row per distinct key,
  // so the number of distinct keys is the number of rows a real session would
  // hold. That is the quantity the defect made 1 for 73 calls.
  const keys = new Set(recorded.map((row) => `${row.sessionId}|${row.invocationId}|${row.invocationKind}|${row.attemptIndex}`));
  assert.equal(keys.size, 3, "each call carries its own ledger identity, so no call is read as a replay");
  assert.deepEqual(recorded.map((row) => row.runId), ["run-1", "run-1", "run-1"]);
  assert.deepEqual(recorded.map((row) => row.sessionId), ["s1", "s1", "s1"]);
  assert.deepEqual([...new Set(recorded.map((row) => row.invocationKind))], ["evolve"]);
  // The attempt axis stays at the first attempt: these are distinct calls, not
  // retries of one call, and inventing an attempt index for a call would say
  // otherwise.
  assert.deepEqual(recorded.map((row) => row.attemptIndex), [0, 0, 0]);
});

test("no token, a wrong token and a revoked token are the same answer", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  const { origin } = await mount({ fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }))) as never, store, tokens });

  const token = tokens.issue("run-1", "s1", "model-1");
  assert.equal((await completion(origin, "run-1")).status, 401, "no token");
  assert.equal((await completion(origin, "run-1", "guessed")).status, 401, "wrong token");
  assert.equal((await completion(origin, "run-1", token)).status, 200);

  // A token dies with its run: this is what bounds a leak to the search.
  tokens.revoke("run-1");
  assert.equal((await completion(origin, "run-1", token)).status, 401, "revoked");
  assert.equal(tokens.size, 0);
});

test("the caller cannot choose the model it is billed for", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  const seen: unknown[] = [];
  const { origin } = await mount({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }) as never,
    store,
    tokens,
  });

  const token = tokens.issue("run-1", "s1", "model-1");
  await fetch(`${origin}/internal/evolve-llm/run-1/v1/chat/completions`, {
    // A sidecar that could name any model could bill the user for one they
    // never chose.
    body: JSON.stringify({ messages: [{ content: "x", role: "user" }], model: "gpt-expensive" }),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST",
  });

  assert.equal((seen[0] as { model: string }).model, "glm-5.2");
});

test("a provider that reports no usage is recorded as unknown, not as zero", async () => {
  const tokens = new RunTokenRegistry();
  const { recorded, store } = fakeStore();
  const { origin } = await mount({
    fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 })) as never,
    store,
    tokens,
  });

  await completion(origin, "run-1", tokens.issue("run-1", "s1", "model-1"));

  // "We do not know" and "it was free" are different facts.
  assert.equal(recorded[0]?.usageStatus, "provider-not-reported");
  assert.equal(recorded[0]?.totalTokens, null);
});

test("evolution persists Chat counts and cache details without adding aliases or reasoning", async () => {
  const tokens = new RunTokenRegistry();
  const { recorded, store } = fakeStore();
  const samples = [
    { prompt_tokens: 30393, completion_tokens: 84, input_tokens: 0, output_tokens: 0, total_tokens: 30477, completion_tokens_details: { reasoning_tokens: 80 }, prompt_tokens_details: { cached_tokens: 12 } },
    { input_tokens: 8, output_tokens: 5 },
  ];
  const { origin } = await mount({
    fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: samples.shift() }), { status: 200 })) as never,
    store, tokens,
  });
  const token = tokens.issue("run-1", "s1", "model-1");
  await completion(origin, "run-1", token);
  await completion(origin, "run-1", token);
  assert.deepEqual(recorded.map((usage) => [usage.inputTokens, usage.outputTokens, usage.totalTokens]), [[30393, 84, 30477], [8, 5, 13]]);
  assert.equal(recorded[0]?.cacheReadTokens, 12);
  assert.equal(recorded[1]?.usageStatus, "reported");
});

test("the provider's own error is forwarded rather than flattened", async () => {
  const tokens = new RunTokenRegistry();
  const { recorded, store } = fakeStore();
  const { origin } = await mount({
    fetchImpl: (async () => new Response(
      JSON.stringify({ error: { message: "context length exceeded" } }),
      { headers: { "content-type": "application/json" }, status: 400 },
    )) as never,
    store,
    tokens,
  });

  const response = await completion(origin, "run-1", tokens.issue("run-1", "s1", "model-1"));

  // The sidecar surfaces this as why an expansion failed; "something went
  // wrong" would make a bad key indistinguishable from a bad prompt.
  assert.equal(response.status, 400);
  assert.match(JSON.stringify(await response.json()), /context length exceeded/);
  assert.equal(recorded.length, 0, "a failed call is not recorded as spend");
});

test("a provider 429 forwards its retry delay to the sidecar", async () => {
  const tokens = new RunTokenRegistry();
  const { recorded, store } = fakeStore();
  const { origin } = await mount({
    fetchImpl: (async () => new Response(
      JSON.stringify({ error: { type: "rate_limit_exceeded", message: "too many requests" } }),
      { headers: { "content-type": "application/json", "retry-after": "2" }, status: 429 },
    )) as never,
    store,
    tokens,
  });

  const response = await completion(origin, "run-1", tokens.issue("run-1", "s1", "model-1"));

  // Issue #1232: the sidecar owns the retry for Idea Tree research, so the
  // provider's delay must reach it instead of being dropped in the proxy.
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "2");
  assert.match(JSON.stringify(await response.json()), /too many requests/);
  assert.equal(recorded.length, 0, "a failed call is not recorded as spend");
});

test("a run whose model has no key fails loudly instead of silently", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore({ apiToken: undefined });
  const { origin } = await mount({ fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }))) as never, store, tokens });

  const response = await completion(origin, "run-1", tokens.issue("run-1", "s1", "model-1"));
  assert.equal(response.status, 503);
});

test("an unreachable provider is a gateway failure, not a crash", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  const { origin } = await mount({
    fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as never,
    store,
    tokens,
  });

  assert.equal((await completion(origin, "run-1", tokens.issue("run-1", "s1", "model-1"))).status, 502);
});

test("an empty request is refused before the provider is called", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  let called = false;
  const { origin } = await mount({
    fetchImpl: (async () => { called = true; return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] })); }) as never,
    store,
    tokens,
  });

  const response = await fetch(`${origin}/internal/evolve-llm/run-1/v1/chat/completions`, {
    body: JSON.stringify({}),
    headers: {
      authorization: `Bearer ${tokens.issue("run-1", "s1", "model-1")}`,
      "content-type": "application/json",
    },
    method: "POST",
  });

  assert.equal(response.status, 400);
  assert.equal(called, false);
});

test("a completion that was already paid for survives a bookkeeping failure", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  // The session was deleted, or never existed: `appendModelInvocationUsage`
  // asserts the session is writable and throws.
  (store as unknown as { appendModelInvocationUsage: () => Promise<void> })
    .appendModelInvocationUsage = async () => { throw new Error("Session not found"); };

  const { origin } = await mount({
    fetchImpl: (async () => new Response(
      JSON.stringify({ choices: [{ message: { content: "```python\npass\n```" } }] }),
      { headers: { "content-type": "application/json" }, status: 200 },
    )) as never,
    store,
    tokens,
  });

  const response = await completion(origin, "run-1", tokens.issue("run-1", "gone", "model-1"));

  // Discarding it would spend the user's money and throw the answer away, and
  // the search would read as a model that returns nothing.
  assert.equal(response.status, 200);
  assert.match(JSON.stringify(await response.json()), /pass/);
});

test("the caller's thinking setting reaches the provider, unlike its model", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  const seen: Array<Record<string, unknown>> = [];
  const { origin } = await mount({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }) as never,
    store,
    tokens,
  });

  await fetch(`${origin}/internal/evolve-llm/run-1/v1/chat/completions`, {
    body: JSON.stringify({
      messages: [{ content: "improve this program", role: "user" }],
      model: "gpt-expensive",
      thinking: { type: "disabled" },
    }),
    headers: {
      authorization: `Bearer ${tokens.issue("run-1", "s1", "model-1")}`,
      "content-type": "application/json",
    },
    method: "POST",
  });

  // Whole-program rewrites do not want thinking: left on, a reasoning model
  // spends the entire output budget on it and returns nothing — measured at
  // 16001 of 16000 tokens, six expansions in a row.
  assert.deepEqual(seen[0]?.thinking, { type: "disabled" });
  // The model is still not the caller's to choose: one changes how the chosen
  // model answers, the other changes who is billed.
  assert.equal(seen[0]?.model, "glm-5.2");
});

test("an explicit quiet token budget keeps thinking off even when the gateway rejects the field", async () => {
  const tokens = new RunTokenRegistry();
  const model = { ...MODEL, model: "deepseek-v4.1-flash-1017", apiVariant: "deepseek", baseUrl: "https://quiet-budget.test/v1" };
  const { store } = fakeStore({ model });
  const seen: Array<Record<string, unknown>> = [];
  const { origin } = await mount({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      seen.push(body);
      return body.thinking
        ? Response.json({ error: { message: "Unknown parameter: thinking" } }, { status: 400 })
        : Response.json({ choices: [{ message: { content: "candidate" } }] });
    }) as never,
    store,
    tokens,
  });
  const ask = (maxTokens?: number) => fetch(`${origin}/internal/evolve-llm/run-1/v1/chat/completions`, {
    body: JSON.stringify({ messages: [{ content: "improve this program", role: "user" }],
      thinking: { type: "disabled" }, max_tokens: maxTokens }),
    headers: { authorization: `Bearer ${tokens.issue("run-1", "s1", model.id)}`, "content-type": "application/json" },
    method: "POST",
  });

  // A completion without a budget-dependent setting may fall back and cache
  // the rejection. A search must still send its explicit setting by design.
  assert.equal((await ask()).status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[1]?.thinking, undefined);
  const response = await ask(16_000);
  assert.equal(response.status, 400);
  assert.match(JSON.stringify(await response.json()), /Unknown parameter: thinking/);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen[2]?.thinking, { type: "disabled" });
  assert.equal(seen[2]?.max_tokens, 16_000);
});

test("a caller that says nothing about thinking has nothing added", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  const seen: Array<Record<string, unknown>> = [];
  const { origin } = await mount({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }) as never,
    store,
    tokens,
  });

  await completion(origin, "run-1", tokens.issue("run-1", "s1", "model-1"));

  // A provider that has never heard of the field should not be sent it.
  assert.equal("thinking" in (seen[0] ?? {}), false);
});

test("an Idea Tree stage's effort is narrowed to the model's stops, and ignored where it has none", async () => {
  const tokens = new RunTokenRegistry();
  const models: Record<string, unknown> = {
    // Kimi K3 accepts low, high and max.
    kimi: { ...MODEL, apiProtocol: "openai-chat-completions", apiVariant: "kimi-k3", id: "kimi" },
    plain: { ...MODEL, apiProtocol: "openai-chat-completions", apiVariant: "openai", id: "plain" },
  };
  const store = {
    ...(fakeStore().store as object),
    getModel: (id: string) => models[id],
    listProviders: () => [],
  } as never;
  const seen: Array<Record<string, unknown>> = [];
  const { origin } = await mount({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }) as never,
    store,
    tokens,
  });
  const ask = (modelId: string, extra: Record<string, unknown>) => fetch(`${origin}/internal/evolve-llm/run-${modelId}/v1/chat/completions`, {
    body: JSON.stringify({ messages: [{ content: "assess this design", role: "user" }], ...extra }),
    headers: { authorization: `Bearer ${tokens.issue(`run-${modelId}`, "s1", modelId)}`, "content-type": "application/json" },
    method: "POST",
  });

  assert.equal((await ask("kimi", { reasoning_effort: "max" })).status, 200);
  assert.equal(seen.at(-1)?.reasoning_effort, "max");
  assert.equal((await ask("kimi", { reasoning_effort: "medium" })).status, 200);
  assert.equal(seen.at(-1)?.reasoning_effort, "high");
  // A stage with no effort of its own keeps the profile's thinking: nothing added.
  assert.equal((await ask("kimi", {})).status, 200);
  assert.equal("reasoning_effort" in (seen.at(-1) ?? {}), false);
  // A model without an effort field is never sent one.
  assert.equal((await ask("plain", { reasoning_effort: "high" })).status, 200);
  assert.equal("reasoning_effort" in (seen.at(-1) ?? {}), false);
  const calls = seen.length;
  assert.equal((await ask("kimi", { reasoning_effort: "ultra" })).status, 400);
  assert.equal(seen.length, calls, "an unknown level is refused before the provider is called");
});

test("a run's two models get two tokens, and neither buys the other", async () => {
  // A judged scorecard needs a second model: one rewrites the candidate, one
  // grades it. The proxy pins the model to the token exactly so a caller cannot
  // choose what it is billed for, so they cannot share one.
  const tokens = new RunTokenRegistry();
  const mutate = tokens.issue("run-1", "s1", "model-mutate");
  const judge = tokens.issue("run-1", "s1", "model-judge");

  assert.notEqual(mutate, judge);
  assert.equal(tokens.resolve("run-1", mutate)?.modelId, "model-mutate");
  assert.equal(tokens.resolve("run-1", judge)?.modelId, "model-judge");
  // Still one run: the registry counts runs with live tokens, not tokens.
  assert.equal(tokens.size, 1);

  // Neither is worth anything for another run…
  assert.equal(tokens.resolve("run-2", judge), undefined);
  // …and both die with the search.
  tokens.revoke("run-1");
  assert.equal(tokens.resolve("run-1", mutate), undefined);
  assert.equal(tokens.resolve("run-1", judge), undefined);
  assert.equal(tokens.size, 0);
});

test("a frozen search keeps low effort after the model profile changes", async () => {
  const tokens = new RunTokenRegistry();
  const model = { ...MODEL, apiVariant: "deepseek", thinkingMode: "enabled", thinkingEffort: "high" };
  const { store } = fakeStore({ model });
  const seen: any[] = [];
  const { origin } = await mount({ store, tokens, fetchImpl: (async (_url, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: "program" } }] });
  }) as typeof fetch });
  const token = tokens.issue("frozen", "s1", model.id, { thinkingMode: "enabled", thinkingEffort: "low" });
  model.thinkingEffort = "max";
  assert.equal((await completion(origin, "frozen", token)).status, 200);
  assert.equal(seen[0].stream, true);
  assert.equal(seen[0].reasoning_effort, "low");
  assert.deepEqual(seen[0].thinking, { type: "enabled" });
});

test("frozen auto and disabled searches do not send an enabled thinking override", async () => {
  const tokens = new RunTokenRegistry();
  const model = { ...MODEL, apiVariant: "deepseek", thinkingMode: "enabled", thinkingEffort: "high" };
  const { store } = fakeStore({ model });
  const seen: Array<Record<string, unknown>> = [];
  const { origin } = await mount({ store, tokens, fetchImpl: (async (_url, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: "program" } }] });
  }) as typeof fetch });

  const auto = tokens.issue("auto", "s1", model.id, { thinkingMode: "auto", thinkingEffort: "high" });
  const disabled = tokens.issue("disabled", "s1", model.id, { thinkingMode: "disabled" });
  assert.equal((await completion(origin, "auto", auto)).status, 200);
  assert.equal((await completion(origin, "disabled", disabled)).status, 200);
  assert.equal(seen[0]?.thinking, undefined);
  assert.equal(seen[0]?.reasoning_effort, undefined);
  assert.deepEqual(seen[1]?.thinking, { type: "disabled" });
  assert.equal(seen[1]?.reasoning_effort, undefined);
});

test("a grant that turns thinking off overrides a profile that thinks", async () => {
  // The handwriting reader's grant (ink/service.ts): a transcription with the
  // profile's thinking on took longer than a reading may.
  const tokens = new RunTokenRegistry();
  const model = { ...MODEL, apiVariant: "deepseek", thinkingMode: "enabled", thinkingEffort: "high" };
  const { store } = fakeStore({ model });
  const seen: any[] = [];
  const { origin } = await mount({ store, tokens, fetchImpl: (async (_url, init) => {
    seen.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: "$x^2$" } }] });
  }) as typeof fetch });
  const token = tokens.issue("ink-r1", "s1", model.id, { thinkingMode: "disabled" }, { invocationKind: "ink-reading" });
  assert.equal((await completion(origin, "ink-r1", token)).status, 200);
  assert.deepEqual(seen[0].thinking, { type: "disabled" });
  assert.equal("reasoning_effort" in seen[0], false);
});

test("revoking a run token aborts its active upstream request", async () => {
  const tokens = new RunTokenRegistry();
  const { store } = fakeStore();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let aborted = false;
  const { origin } = await mount({ store, tokens, fetchImpl: (async (_url, init) => {
    entered();
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true });
    });
  }) as typeof fetch });
  const pending = completion(origin, "cancel", tokens.issue("cancel", "s1", MODEL.id));
  await started;
  tokens.revoke("cancel");
  await pending;
  assert.equal(aborted, true);
});

test('provider errors preserve original status and bounded redacted causes for plain, primitive and JSON bodies', async () => {
  for (const raw of ['original plain cause sk-provider-secret ' + 'x'.repeat(2500), 'null', '["original array cause"]', '"original string cause"', '{"error":"original JSON cause"}']) {
    const tokens = new RunTokenRegistry();
    const { store, recorded } = fakeStore();
    const { origin } = await mount({ tokens, store, fetchImpl: (async () => new Response(raw, { status: 503 })) as never });
    const response = await completion(origin, 'run', tokens.issue('run', 'session', 'model-1'));
    assert.equal(response.status, 503);
    const body = await response.json() as { error: string };
    assert.equal(typeof body.error, 'string'); assert.ok(body.error.length <= 2000);
    assert.ok(!body.error.includes('sk-provider-secret'));
    if (raw.startsWith('original plain')) assert.match(body.error, /original plain cause \[redacted\]/);
    else assert.match(body.error, /original|null/);
    assert.equal(recorded.length, 0, 'Failed requests do not manufacture reported usage or zero cost');
  }
});

test("a grant that names its kind and body ceiling is recorded as that kind, and a search's grant is as before", async () => {
  // The ink worker sends an image inside the JSON, so its grant carries a
  // higher ceiling and its own usage kind. A search's grant names neither and
  // must keep the API's ordinary ceiling and the "evolve" kind.
  const tokens = new RunTokenRegistry();
  const { recorded, store } = fakeStore();
  let upstreamCalls = 0;
  const { origin } = await mount({
    fetchImpl: (async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({
        choices: [{ message: { content: "x^2" } }],
        usage: { completion_tokens: 4, prompt_tokens: 10, total_tokens: 14 },
      }), { headers: { "content-type": "application/json" }, status: 200 });
    }) as never,
    store,
    tokens,
  });
  const large = (runId: string, token: string) => fetch(`${origin}/internal/evolve-llm/${runId}/v1/chat/completions`, {
    body: JSON.stringify({ messages: [{ content: [{ text: "read this", type: "text" }, { image_url: { url: `data:image/png;base64,${"A".repeat(2_000_000)}` }, type: "image_url" }], role: "user" }] }),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST",
  });

  const ink = tokens.issue("ink-1", "s1", "model-1", undefined, { invocationKind: "ink-reading", maxBodyBytes: 12 * 1024 * 1024, standalone: true });
  assert.equal((await large("ink-1", ink)).status, 200);
  assert.equal(recorded[0]?.invocationKind, "ink-reading");
  assert.match(recorded[0]?.invocationId ?? "", /^ink-reading:ink-1:/);
  // A reading is not a run: the id only keys its token, and a record with a
  // `runId` would be listed as a run of its own on the usage page.
  assert.equal("runId" in recorded[0]!, false, "a standalone grant's spend names no run");

  const search = tokens.issue("run-1", "s1", "model-1");
  const refused = await large("run-1", search);
  assert.notEqual(refused.status, 200);
  assert.match(await refused.text(), /exceeds its size limit/);
  assert.equal(upstreamCalls, 1, "the search's oversized body never reached the provider");

  assert.equal((await completion(origin, "run-1", search)).status, 200);
  assert.equal(recorded[1]?.invocationKind, "evolve");
  assert.match(recorded[1]?.invocationId ?? "", /^evolve:run-1:/);
  assert.equal(recorded[1]?.runId, "run-1", "a search's spend stays with its run");
});

const INVALID_TOKEN = JSON.stringify({ error: { code: "invalid_token", message: "The access token is not valid." } });
const answered = () => new Response(JSON.stringify({
  choices: [{ message: { content: "x^2" } }],
  usage: { completion_tokens: 4, prompt_tokens: 10, total_tokens: 14 },
}), { headers: { "content-type": "application/json" }, status: 200 });

test("a credits token that expired under the call is renewed and the call is sent once more", async () => {
  // The client renews the account's token and writes it to the provider. Here
  // that write lands while the first call is at the provider, so the wait for
  // it ends at once and nothing in the test depends on how long a wait lasts.
  const tokens = new RunTokenRegistry();
  let stored = "credits-old";
  const { recorded, store } = fakeStore({ apiToken: () => stored, managedCredits: true });
  const presented: string[] = [];
  const { origin } = await mount({
    fetchImpl: (async (_url: string, init: RequestInit) => {
      presented.push(new Headers(init.headers).get("authorization") ?? "");
      if (presented.length > 1) return answered();
      stored = "credits-new";
      return new Response(INVALID_TOKEN, { headers: { "content-type": "application/json" }, status: 401 });
    }) as never,
    store,
    tokens,
  });

  const response = await completion(origin, "ink-1", tokens.issue("ink-1", "s1", "model-1", undefined, { invocationKind: "ink-reading", standalone: true }));

  assert.equal(response.status, 200);
  assert.equal((await response.json() as { choices: Array<{ message: { content: string } }> }).choices[0]?.message.content, "x^2");
  assert.deepEqual(presented, ["Bearer credits-old", "Bearer credits-new"]);
  assert.equal(recorded.length, 1, "the answered call is the one recorded");
});

test("a 401 with no renewed token to send is forwarded as the provider gave it, after one call", async () => {
  for (const scenario of [
    // A custom key has no client renewal: nothing is waited for.
    { body: INVALID_TOKEN, managedCredits: false, pattern: /invalid_token/ },
    // Any other 401 is not about an expired token, whoever holds the key.
    { body: JSON.stringify({ error: { message: "Incorrect API key provided" } }), managedCredits: true, pattern: /Incorrect API key provided/ },
  ]) {
    const tokens = new RunTokenRegistry();
    const { recorded, store } = fakeStore({ managedCredits: scenario.managedCredits });
    let upstreamCalls = 0;
    const { origin } = await mount({
      fetchImpl: (async () => {
        upstreamCalls += 1;
        return new Response(scenario.body, { headers: { "content-type": "application/json" }, status: 401 });
      }) as never,
      store,
      tokens,
    });

    const response = await completion(origin, "run-1", tokens.issue("run-1", "s1", "model-1"));

    assert.equal(response.status, 401);
    assert.match(JSON.stringify(await response.json()), scenario.pattern);
    assert.equal(upstreamCalls, 1);
    assert.equal(recorded.length, 0);
  }
});
