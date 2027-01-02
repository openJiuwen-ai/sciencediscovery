// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { ApiClient } from "../src/api/client.js";
import type { ModelProvider } from "../src/api/types.js";
import { CREDITS_PROVIDER_NAME, ensureCreditsModel, isCreditsModel, isCreditsProvider, isManagedCreditsBase, isStaleCreditsModel } from "../src/auth/credits-model.js";
import type { UserSession } from "../src/auth/session.js";
import type { ModelProfile } from "../src/api/types.js";

test("a renamed or duplicated credits provider is still recognized by its gateway URL", () => {
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1", "https://accounts.example.test"), true);
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1/", "https://accounts.example.test/"), true);
  assert.equal(isManagedCreditsBase("https://custom.example.test/v1", "https://accounts.example.test"), false);
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1", ""), false,
    "without a configured account service the URL must not match anything");
});

test("the first-launch provider name still identifies the credits provider", () => {
  assert.equal(isCreditsProvider({ name: CREDITS_PROVIDER_NAME, baseUrl: "https://custom.example.test/v1" }), true);
  assert.equal(isCreditsProvider({ name: "自定义网关", baseUrl: "https://custom.example.test/v1" }), false);
  assert.equal(isCreditsProvider(undefined), false);
});

// #2474: the model menu marks the credits model. A row's predicate must answer
// from the provider record *or* from the profile's own gateway URL, because a
// profile does not have to carry a providerId — that is the standalone row in
// the report, whose stored name has no provider half either.
const ACCOUNTS = "https://accounts.example.test";
const CREDITS_MODEL_BASE = `${ACCOUNTS}/v1`;
const CUSTOM_MODEL_BASE = "https://custom.example.test/v1";

test("a credits model is recognized by its provider record", () => {
  assert.equal(
    isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, { name: CREDITS_PROVIDER_NAME, baseUrl: CUSTOM_MODEL_BASE }, ACCOUNTS),
    true,
    "the first-launch provider name is enough even when the profile itself points elsewhere",
  );
  // A provider renamed after the profile was written: the name no longer says
  // credits, so the gateway URL has to.
  assert.equal(
    isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, { name: "我的账号模型", baseUrl: CREDITS_MODEL_BASE }, ACCOUNTS),
    true,
  );
});

test("a credits model is recognized by the profile's own baseUrl when no provider says so", () => {
  // A standalone profile carries no providerId — the row in the report, whose
  // stored name has no provider half either.
  assert.equal(isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, undefined, ACCOUNTS), true);
  assert.equal(isCreditsModel({ baseUrl: `${CREDITS_MODEL_BASE}/` }, undefined, ACCOUNTS), true,
    "a trailing slash is the same gateway");
  // A provider record that no longer exists resolves to no record at all —
  // the same `undefined` above — while a stale providerId that still resolves
  // to some other gateway must not hide the profile's own URL either.
  assert.equal(
    isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, { name: "我的自定义网关", baseUrl: CUSTOM_MODEL_BASE }, ACCOUNTS),
    true,
  );
});

test("another gateway's model is not a credits model", () => {
  assert.equal(isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, undefined, ACCOUNTS), false);
  assert.equal(isCreditsModel({ baseUrl: CUSTOM_MODEL_BASE }, { name: "自定义网关", baseUrl: CUSTOM_MODEL_BASE }, ACCOUNTS), false);
  // With no account service configured there is no managed gateway to match, so
  // a build without one never badges a row.
  assert.equal(isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, undefined, ""), false);
  assert.equal(isCreditsModel({ baseUrl: CREDITS_MODEL_BASE }, undefined), false,
    "the default base is the build's own, which is empty under node:test");
});

// The gateway retires a deployment by leaving it off its list. The profile
// written for it stays on the machine, so that list is what marks it stale.
test("a credits model the gateway no longer lists is stale; one it still lists is not", () => {
  const gateway = ["current-model"];
  const stale = { model: "retired-model", baseUrl: CREDITS_MODEL_BASE };
  const current = { model: "current-model", baseUrl: CREDITS_MODEL_BASE };
  const provider = { name: CREDITS_PROVIDER_NAME, baseUrl: CREDITS_MODEL_BASE };
  assert.equal(isStaleCreditsModel(stale, provider, gateway, ACCOUNTS), true);
  assert.equal(isStaleCreditsModel(stale, undefined, gateway, ACCOUNTS), true,
    "a standalone profile is judged by its own gateway URL");
  assert.equal(isStaleCreditsModel(current, provider, gateway, ACCOUNTS), false);
  // Another gateway's model is never stale, however its name compares: the
  // delete action is for the credits model alone.
  assert.equal(
    isStaleCreditsModel({ model: "retired-model", baseUrl: CUSTOM_MODEL_BASE }, undefined, gateway, ACCOUNTS),
    false,
  );
});

// The sync talks to two services: the local one, which keeps the profiles, and
// the account gateway, whose model list decides which profile is current. This
// stand-in answers both from records the test can inspect.
function fakeStack(options: { gatewayModelIds: string[]; models: ModelProfile[] }) {
  const requests: Array<{ method: string; path: string; body: Record<string, unknown>; authorization?: string }> = [];
  const models = [...options.models];
  const provider: ModelProvider = {
    id: "credits", name: CREDITS_PROVIDER_NAME, baseUrl: CREDITS_MODEL_BASE,
    apiProtocol: "openai-chat-completions", apiVariant: "openai", modelDiscovery: "openai-models",
    proxyPolicy: "inherit", hasApiToken: true, tokenOptional: false, createdAt: "", updatedAt: "",
  };
  globalThis.fetch = async (input, init = {}) => {
    const path = new URL(String(input), "http://local.test").pathname;
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    requests.push({ method, path, body, authorization: headers.get("authorization") ?? undefined });
    const json = (value: unknown) => new Response(JSON.stringify(value), {
      status: 200, headers: { "content-type": "application/json" },
    });
    if (path === "/v1/models") return json({ data: options.gatewayModelIds.map((id) => ({ id })) });
    if (method === "GET" && path === "/api/models") return json(models);
    if (method === "GET" && path === "/api/providers") return json({ providers: [provider] });
    if (method === "PUT" && path === "/api/providers/credits") { Object.assign(provider, body); return json(provider); }
    if (method === "POST" && path === "/api/providers/credits/models") {
      const created = { ...models[0], id: `profile-${models.length}`, model: body.model, providerId: provider.id };
      models.push(created as ModelProfile);
      return json(created);
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return {
    requests,
    models,
    provider,
    sent: (method: string, path: string) => requests.find((request) => request.method === method && request.path === path),
  };
}

const retiredProfile = { id: "retired-profile", model: "retired-model", providerId: "credits" } as ModelProfile;

// The gateway retired a deployment and lists its successor. A machine that
// signed in before then holds only the retired profile, so the sync must write
// the successor, and it must be the one the gateway lists first: no name is
// kept in the client to prefer instead.
test("a sync adds the first model the gateway lists and leaves the retired profile in place as stale", async () => {
  const realFetch = globalThis.fetch;
  try {
    const stack = fakeStack({ gatewayModelIds: ["current-model", "later-model"], models: [retiredProfile] });
    const sync = await ensureCreditsModel(new ApiClient("local-token"), { accessToken: "fresh-token" } as unknown as UserSession);

    assert.deepEqual(sync.gatewayModelIds, ["current-model", "later-model"]);
    assert.deepEqual(
      stack.requests.filter((request) => request.method === "POST").map((request) => request.body),
      [{ label: "current-model", model: "current-model" }],
      "the first listed model is written, and only it",
    );
    assert.deepEqual(sync.models?.map((model) => model.model), ["retired-model", "current-model"]);
    assert.equal(stack.sent("GET", "/v1/models")?.authorization, "Bearer fresh-token", "the gateway is asked with the session token");
    assert.equal((stack.sent("PUT", "/api/providers/credits")?.body as { apiToken?: string }).apiToken, "fresh-token",
      "the token rotates on every sign-in");
    assert.equal(isStaleCreditsModel(retiredProfile, stack.provider, sync.gatewayModelIds, ACCOUNTS), true,
      "the profile the gateway left off its list is the stale one");
    assert.equal(isStaleCreditsModel(stack.models[1]!, stack.provider, sync.gatewayModelIds, ACCOUNTS), false,
      "the profile just written is not");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a retired model the gateway still lists is current, and nothing is written for a model already present", async () => {
  const realFetch = globalThis.fetch;
  try {
    const current = { id: "current-profile", model: "current-model", providerId: "credits" } as ModelProfile;
    const stack = fakeStack({ gatewayModelIds: ["current-model", "retired-model"], models: [retiredProfile, current] });
    const sync = await ensureCreditsModel(new ApiClient("local-token"), { accessToken: "fresh-token" } as unknown as UserSession);

    assert.equal(stack.requests.some((request) => request.method === "POST"), false, "both models already have profiles");
    assert.equal(sync.models, undefined, "the catalog did not change, so there is nothing to reload");
    assert.equal(isStaleCreditsModel(retiredProfile, stack.provider, sync.gatewayModelIds, ACCOUNTS), false,
      "listed by the gateway, so still usable");
  } finally {
    globalThis.fetch = realFetch;
  }
});
