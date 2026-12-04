// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { ApiRequestError } from "../src/api/client.js";
import type { ModelProfile, ModelProvider, ProviderModelList } from "../src/api/types.js";
import { CREDITS_PROVIDER_NAME, ensureCreditsModel } from "../src/auth/credits-model.js";
import {
  PROVIDER_CREDENTIAL_REJECTED,
  loadProviderListRecoveringOnce,
  recoverRejectedCreditsCredential,
  type CredentialRecoveryOutcome,
} from "../src/auth/rejected-credential.js";
import type { UserSession } from "../src/auth/session.js";
import { StubClient, json, split } from "./api-stub.js";

function session(accessToken: string, refreshToken = "refresh-1"): UserSession {
  return {
    userId: 1,
    openId: "openid-1",
    displayName: "研究者",
    accessToken,
    refreshToken,
    accessExpiresAt: "2026-12-04T12:00:00.000Z",
    balanceCredits: 100,
    createdAt: "2026-12-01T00:00:00.000Z",
    isNewUser: false,
  };
}

const rejected = (): ApiRequestError => new ApiRequestError(
  "The provider model list request failed with status 401: invalid_token",
  502,
  PROVIDER_CREDENTIAL_REJECTED,
);

const list = { fetchedAt: "2026-12-04T00:00:00.000Z", models: [], providerId: "credits-1", source: "remote" } as ProviderModelList;

test("a credits model list recovers once and retries the same request", async () => {
  const steps: string[] = [];
  let loads = 0;

  const result = await loadProviderListRecoveringOnce({
    providerName: CREDITS_PROVIDER_NAME,
    load: async () => {
      loads += 1;
      steps.push(`load:${loads}`);
      if (loads === 1) throw rejected();
      return list;
    },
    recover: async () => {
      steps.push("recover");
      return "refreshed";
    },
  });

  assert.equal(result, list);
  assert.deepEqual(steps, ["load:1", "recover", "load:2"], "the list is retried exactly once");
});

test("a custom provider's bad API key never refreshes the account session", async () => {
  let recoveries = 0;
  let loads = 0;

  await assert.rejects(
    loadProviderListRecoveringOnce({
      providerName: "自定义网关",
      load: async () => {
        loads += 1;
        throw rejected();
      },
      recover: async (): Promise<CredentialRecoveryOutcome> => {
        recoveries += 1;
        return "refreshed";
      },
    }),
    (reason: unknown) => reason instanceof ApiRequestError && reason.code === PROVIDER_CREDENTIAL_REJECTED,
  );

  assert.equal(loads, 1);
  assert.equal(recoveries, 0, "only the credits provider may rotate the account session");
});

test("another upstream failure is reported without rotating the session", async () => {
  let recoveries = 0;

  await assert.rejects(
    loadProviderListRecoveringOnce({
      providerName: CREDITS_PROVIDER_NAME,
      load: async () => { throw new ApiRequestError("rate limited", 502); },
      recover: async (): Promise<CredentialRecoveryOutcome> => {
        recoveries += 1;
        return "refreshed";
      },
    }),
    /rate limited/,
  );

  assert.equal(recoveries, 0);
});

test("a refused refresh leaves the original list failure in place", async () => {
  let loads = 0;

  await assert.rejects(
    loadProviderListRecoveringOnce({
      providerName: CREDITS_PROVIDER_NAME,
      load: async () => {
        loads += 1;
        throw rejected();
      },
      recover: async (): Promise<CredentialRecoveryOutcome> => "denied",
    }),
    (reason: unknown) => reason instanceof ApiRequestError && reason.code === PROVIDER_CREDENTIAL_REJECTED,
  );

  assert.equal(loads, 1, "nothing is retried when the account service denied the refresh");
});

test("recovery refreshes by the rejected token and writes the new token into the provider", async () => {
  const client = new StubClient();
  const provider = {
    id: "credits-1",
    name: CREDITS_PROVIDER_NAME,
    baseUrl: "https://accounts.example.test/v1",
    apiProtocol: "openai-chat-completions",
  } as ModelProvider;
  const profile = {
    id: "profile-1",
    providerId: "credits-1",
    model: "deepseek-v4.1-flash-1017",
    name: "华为账号积分 · deepseek-v4.1-flash-1017",
  } as ModelProfile;
  client
    .reply([profile])
    .reply({ presets: [], providers: [provider] })
    .reply(provider);

  const originalFetch = globalThis.fetch;
  let gatewayAuthorization: string | undefined;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    gatewayAuthorization = new Headers(init?.headers).get("authorization") ?? undefined;
    return Response.json({ data: [{ id: "deepseek-v4.1-flash-1017" }] });
  }) as typeof fetch;

  try {
    const current = session("rejected-access");
    const renewed = session("renewed-access", "refresh-2");
    let forced: { rejectedAccessToken: string } | undefined;

    const result = await recoverRejectedCreditsCredential({
      current,
      rejectedAccessToken: current.accessToken,
      ensureFreshSession: async (_current, options) => {
        forced = options.force;
        return renewed;
      },
      syncProvider: (next) => ensureCreditsModel(client.asClient(), next).then(() => true),
    });

    assert.deepEqual(forced, { rejectedAccessToken: "rejected-access" });
    assert.equal(result.outcome, "refreshed");
    assert.equal(result.session, renewed);
    assert.equal(gatewayAuthorization, "Bearer renewed-access", "the gateway is read with the new token");

    const put = client.calls.find((call) => call.init.method === "PUT");
    assert.ok(put, "the provider was never updated");
    assert.equal(split(put).pathname, "/api/providers/credits-1");
    assert.equal((json(put) as { apiToken?: string }).apiToken, "renewed-access",
      "the retry reads the token stored on the provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a denied refresh reports the account as expired instead of syncing the provider", async () => {
  let syncs = 0;
  const result = await recoverRejectedCreditsCredential({
    current: session("rejected-access"),
    rejectedAccessToken: "rejected-access",
    ensureFreshSession: async () => undefined,
    syncProvider: async () => {
      syncs += 1;
      return true;
    },
  });

  assert.equal(result.outcome, "denied");
  assert.equal(result.session, undefined);
  assert.equal(syncs, 0);
});
