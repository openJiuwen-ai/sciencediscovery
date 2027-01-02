// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * M02-05 模型使用记录与积分模型可用性 — 积分模型供给与重试补盲。
 * The local registry and the account gateway answer through one owned fetch
 * boundary; every write is inspected to prove what was persisted.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { after, afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { ApiClient } from "../src/api/client.js";
import type { ModelProfile, ModelProvider } from "../src/api/types.js";
import {
  CREDITS_PROVIDER_NAME,
  ensureCreditsModel,
  isCreditsModel,
  isCreditsProvider,
  isManagedCreditsBase,
  isStaleCreditsModel,
} from "../src/auth/credits-model.js";
import type { UserSession } from "../src/auth/session.js";

const originalFetch = globalThis.fetch;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const ACCOUNTS = "https://accounts.example.test";
const ORIGIN = "https://render.example.test";

Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { location: { origin: ORIGIN } } });

afterEach(() => {
  globalThis.fetch = originalFetch;
});

after(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as { window?: unknown }).window;
});

function session(accessToken: string): UserSession {
  return { accessToken } as unknown as UserSession;
}

function provider(id: string, name = CREDITS_PROVIDER_NAME): ModelProvider {
  return {
    id, name, baseUrl: "https://custom-or-renamed.example.test/v1",
    apiProtocol: "openai-chat-completions", apiVariant: "openai", modelDiscovery: "openai-models",
    proxyPolicy: "inherit", hasApiToken: true, tokenOptional: false, createdAt: "", updatedAt: "",
  };
}

function profile(id: string, model: string, providerId: string): ModelProfile {
  return { id, name: CREDITS_PROVIDER_NAME + " · " + model, model, providerId } as unknown as ModelProfile;
}

interface Call { method: string; path: string; authorization: string | null; body: Record<string, unknown> | undefined }
interface GatewayReply { status: number; body: unknown }

function fakeStack(options: {
  providers?: ModelProvider[];
  profiles?: ModelProfile[];
  gateway: () => GatewayReply | Promise<GatewayReply>;
  failModelAdds?: number;
}) {
  const providers = [...(options.providers ?? [])];
  const profiles = [...(options.profiles ?? [])];
  const calls: Call[] = [];
  let createdProviders = 0;
  let createdProfiles = 0;
  let remainingAddFailures = options.failModelAdds ?? 0;

  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = new URL(String(input), "http://local.test").pathname;
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const authorization = new Headers(init.headers).get("authorization");
    calls.push({ method, path, authorization, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

    if (path === "/v1/models") {
      const reply = await options.gateway();
      return json(reply.body, reply.status);
    }
    if (method === "GET" && path === "/api/models") return json(profiles);
    if (method === "GET" && path === "/api/providers") return json({ providers });

    if (method === "POST" && path === "/api/providers") {
      createdProviders += 1;
      const created = {
        id: "credits-" + String(createdProviders), ...body, hasApiToken: true, tokenOptional: false,
        apiVariant: "openai", modelDiscovery: "openai-models", proxyPolicy: "inherit", createdAt: "", updatedAt: "",
      } as unknown as ModelProvider;
      providers.push(created);
      return json(created);
    }
    const addMatch = /^\/api\/providers\/([^/]+)\/models$/u.exec(path);
    if (method === "POST" && addMatch) {
      if (remainingAddFailures > 0) {
        remainingAddFailures -= 1;
        return json({ error: "owned transient profile write failure" }, 503);
      }
      createdProfiles += 1;
      const owner = providers.find((candidate) => candidate.id === addMatch[1]);
      assert.ok(owner, "the profile must be added under an existing provider");
      const created = {
        id: "profile-" + String(createdProfiles), name: owner.name + " · " + String(body?.label ?? body?.model),
        model: String(body?.model), providerId: owner.id,
      } as unknown as ModelProfile;
      profiles.push(created);
      return json(created);
    }
    const providerMatch = /^\/api\/providers\/([^/]+)$/u.exec(path);
    if (method === "PUT" && providerMatch) {
      const existing = providers.find((candidate) => candidate.id === providerMatch[1]);
      if (!existing) return json({ error: { message: "provider missing" } }, 404);
      Object.assign(existing, body);
      return json(existing);
    }
    throw new Error("unexpected owned route " + method + " " + path);
  }) as typeof fetch;

  return {
    providers,
    profiles,
    calls,
    writes: () => calls.filter((call) => call.method !== "GET"),
    gateway: () => calls.filter((call) => call.path === "/v1/models"),
  };
}

const gatewayList = (...ids: unknown[]): (() => GatewayReply) => () => ({
  status: 200, body: { data: ids.map((id) => ({ id })) },
});

test("M02-05 正｜first sign-in creates the managed provider from local origin and adds only the gateway's first trimmed model", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: ORIGIN } } });
  const stack = fakeStack({ gateway: gatewayList("  credits-current  ", "credits-later") });
  try {
    const sync = await ensureCreditsModel(new ApiClient("local-token"), session("account-access"));
    assert.deepEqual(sync.gatewayModelIds, ["credits-current", "credits-later"], "ids are trimmed");
    assert.equal(stack.providers.length, 1);
    assert.deepEqual(stack.writes().map((call) => [call.method, call.path]), [
      ["POST", "/api/providers"],
      ["POST", "/api/providers/credits-1/models"],
    ]);
    const created = stack.writes()[0]!.body!;
    assert.equal(created.name, CREDITS_PROVIDER_NAME);
    assert.equal(created.apiProtocol, "openai-chat-completions");
    assert.equal(created.apiToken, "account-access");
    assert.equal(created.baseUrl, ORIGIN + "/v1");
    assert.deepEqual(stack.writes()[1]!.body, { label: "credits-current", model: "credits-current" });
    assert.deepEqual(sync.models?.map((model) => [model.id, model.model, model.providerId]), [
      ["profile-1", "credits-current", "credits-1"],
    ], "the returned catalog is the read-back persisted registry");
    assert.deepEqual(stack.gateway().map((call) => call.authorization), ["Bearer account-access"]);
    assert.equal(stack.calls.find((call) => call.path === "/api/providers" && call.method === "POST")?.authorization,
      "Bearer local-token", "the account credential is written into the provider record, not used as this machine's API credential");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("M02-05 态｜duplicated legacy credits providers all receive the rotated account token while only one current profile is added", async () => {
  const stack = fakeStack({
    providers: [provider("credits-old-a"), provider("credits-old-b")],
    profiles: [],
    gateway: gatewayList("current-model", "later-model"),
  });
  try {
    const sync = await ensureCreditsModel(new ApiClient("local-token"), session("fresh-account-token"));
    assert.deepEqual(stack.writes().map((call) => [call.method, call.path]), [
      ["PUT", "/api/providers/credits-old-a"],
      ["PUT", "/api/providers/credits-old-b"],
      ["POST", "/api/providers/credits-old-a/models"],
    ]);
    for (const call of stack.writes().slice(0, 2)) {
      assert.equal(call.body?.apiToken, "fresh-account-token");
      assert.equal(call.body?.baseUrl, "https://custom-or-renamed.example.test/v1", "recognition does not rewrite the saved URL");
    }
    assert.deepEqual(sync.gatewayModelIds, ["current-model", "later-model"]);
    assert.equal(stack.profiles.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("M02-05 边｜blank and non-string gateway ids are ignored and an already-present first model is not duplicated", async () => {
  const stack = fakeStack({
    providers: [provider("credits-legacy")],
    profiles: [profile("profile-current", "model-a", "credits-legacy")],
    gateway: gatewayList("  model-a  ", "   ", { nested: true }, null, 17, "model-b"),
  });
  try {
    const sync = await ensureCreditsModel(new ApiClient("local-token"), session("token"));
    assert.deepEqual(sync.gatewayModelIds, ["model-a", "model-b"]);
    assert.equal(stack.profiles.length, 1, "no duplicate profile is created for an id equal after trimming");
    assert.equal(stack.writes().some((call) => call.method === "POST"), false);
    assert.equal(stack.writes().filter((call) => call.method === "PUT").length, 1);
    assert.deepEqual(sync.models, undefined, "an unchanged catalog asks the shell to reload nothing");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("M02-05 并｜repeating the sync for a new account token rotates credentials without duplicating the provider or its model", async () => {
  const stack = fakeStack({ gateway: gatewayList("model-one", "model-two") });
  try {
    const first = await ensureCreditsModel(new ApiClient("local-token"), session("token-one"));
    assert.deepEqual(first.models?.map((model) => model.model), ["model-one"]);
    const second = await ensureCreditsModel(new ApiClient("local-token"), session("token-two"));
    assert.equal(second.models, undefined, "the repeated sync found the profile already present");
    assert.equal(stack.providers.length, 1);
    assert.equal(stack.profiles.length, 1);
    assert.equal(stack.calls.filter((call) => call.method === "POST" && call.path === "/api/providers").length, 1);
    assert.equal(stack.calls.filter((call) => call.method === "POST" && call.path.endsWith("/models")).length, 1);
    assert.deepEqual(stack.writes().map((call) => [call.method, call.path]), [
      ["POST", "/api/providers"],
      ["POST", "/api/providers/credits-1/models"],
      ["PUT", "/api/providers/credits-1"],
    ]);
    assert.equal(stack.writes().at(-1)?.body?.apiToken, "token-two");
    assert.equal(stack.providers[0]!.hasApiToken, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("M02-05 故｜gateway outage or an empty catalog performs no local write; the retry after recovery rotates the token and adds the current model", async () => {
  let reply: GatewayReply = { status: 503, body: { error: { message: "owned gateway maintenance" } } };
  const existing = provider("credits-existing");
  existing.baseUrl = ACCOUNTS + "/v1";
  const stack = fakeStack({
    providers: [existing],
    profiles: [profile("profile-retired", "retired-model", "credits-existing")],
    gateway: () => reply,
  });
  try {
    await assert.rejects(ensureCreditsModel(new ApiClient("local-token"), session("fresh-token")), /returned 503/u);
    assert.deepEqual(stack.writes(), [], "an unavailable gateway must not receive or overwrite the local token");
    assert.equal(existing.hasApiToken, true);
    assert.equal(existing.baseUrl, ACCOUNTS + "/v1");

    reply = { status: 200, body: { data: [{ id: "   " }, { id: 42 }] } };
    await assert.rejects(ensureCreditsModel(new ApiClient("local-token"), session("fresh-token")), /listed no model/u);
    assert.deepEqual(stack.writes(), [], "empty data is a failed sync, not permission to create a blank model or rotate a token");
    assert.equal(stack.profiles.length, 1);

    reply = { status: 200, body: { data: [{ id: "  current-model  " }, { id: "future-model" }] } };
    const sync = await ensureCreditsModel(new ApiClient("local-token"), session("fresh-token"));
    assert.deepEqual(sync.gatewayModelIds, ["current-model", "future-model"]);
    assert.deepEqual(stack.writes().map((call) => [call.method, call.path]), [
      ["PUT", "/api/providers/credits-existing"],
      ["POST", "/api/providers/credits-existing/models"],
    ]);
    assert.equal(stack.writes()[0]!.body?.apiToken, "fresh-token");
    assert.deepEqual(stack.writes()[1]!.body, { label: "current-model", model: "current-model" });
    assert.deepEqual(stack.profiles.map((model) => model.model), ["retired-model", "current-model"], "the retired profile remains visible for stale handling");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("M02-05 权｜lookalike origins, credential-bearing URLs and path prefixes are never treated as the managed credits gateway", () => {
  for (const spoof of [
    "https://accounts.example.test.evil/v1",
    "https://accounts.example.test@evil.example/v1",
    "https://accounts.example.test/v1/../admin",
    "https://accounts.example.test/v1/extra",
    "http://accounts.example.test/v1",
  ]) {
    assert.equal(isManagedCreditsBase(spoof, ACCOUNTS), false, spoof + " is not the configured gateway");
    assert.equal(isCreditsProvider({ name: "自定义网关", baseUrl: spoof }, ACCOUNTS), false);
    assert.equal(isCreditsModel({ baseUrl: spoof }, undefined, ACCOUNTS), false);
    assert.equal(isStaleCreditsModel({ model: "current-model", baseUrl: spoof }, undefined, [], ACCOUNTS), false,
      "a non-credits model is never offered for credits-only retirement deletion");
  }
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1///", ACCOUNTS + "/"), true, "only trailing slashes are normalized");
});

test("M02-05 存｜a failure after the provider was created is reconciled by the next sync without creating a second provider or model", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: ORIGIN } } });
  const stack = fakeStack({ gateway: gatewayList("current-model"), failModelAdds: 1 });
  try {
    await assert.rejects(ensureCreditsModel(new ApiClient("local-token"), session("token-one")), /owned transient profile write failure/u);
    assert.equal(stack.providers.length, 1, "the first provider write is durable");
    assert.equal(stack.profiles.length, 0, "the failed model write left no partial profile");

    const sync = await ensureCreditsModel(new ApiClient("local-token"), session("token-two"));
    assert.equal(stack.providers.length, 1, "the retry reuses the durable provider instead of creating a duplicate");
    assert.deepEqual(sync.models?.map((model) => model.model), ["current-model"]);
    assert.equal(stack.profiles.length, 1);
    assert.equal(stack.calls.filter((call) => call.method === "POST" && call.path === "/api/providers").length, 1);
    const writes = stack.writes();
    assert.deepEqual(writes.map((call) => [call.method, call.path]), [
      ["POST", "/api/providers"],
      ["POST", "/api/providers/credits-1/models"],
      ["PUT", "/api/providers/credits-1"],
      ["POST", "/api/providers/credits-1/models"],
    ]);
    assert.equal(writes[2]!.body?.apiToken, "token-two");
    assert.equal(writes[3]!.body?.model, "current-model");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
