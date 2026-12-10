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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { AccountSession } from "@sciencediscovery/account-session";
import type { ModelProfile } from "@sciencediscovery/schema";

import { ApiRequestError } from "../src/api.js";
import { AccountApiError } from "../src/auth/account.js";
import {
  CREDITS_PROVIDER_NAME,
  ensureCreditsModel,
  isManagedCreditsBase,
  refreshCreditsSessionBeforeSend,
} from "../src/auth/credits-model.js";
import {
  PROVIDER_CREDENTIAL_REJECTED,
  isCreditsModel,
  isGatewayCredentialRejected,
  isRejectedCreditsProviderError,
  loadProviderListRecoveringOnce,
  recoverRejectedCreditsCredential,
  type CredentialRecoveryOutcome,
} from "../src/auth/rejected-credential.js";
import { saveSession, type UserSession } from "../src/auth/session.js";
import { ensureFreshAccountSession } from "../src/auth/session-refresh.js";

function session(overrides: Partial<UserSession> = {}): UserSession {
  return {
    userId: 1,
    openId: "openid-1",
    displayName: "研究者",
    accessToken: "rejected-access",
    refreshToken: "refresh-1",
    // Still valid to the local clock: the defect only happens when the server
    // disagrees with it, so the clock must not be what triggers the refresh.
    accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    balanceCredits: 100,
    createdAt: "2026-12-01T00:00:00.000Z",
    isNewUser: false,
    ...overrides,
  };
}

function accountSession(overrides: Partial<AccountSession> = {}): AccountSession {
  return {
    accessToken: "renewed-access",
    accessExpiresIn: 3_600,
    refreshToken: "refresh-2",
    refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    isNewUser: false,
    user: {
      id: 1,
      openid: "openid-1",
      openidTail: "1",
      displayName: "研究者",
      avatarUrl: null,
      email: null,
      status: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      lastLoginAt: null,
    },
    credit: {
      balance: 100_000,
      balanceCredits: 100,
      frozen: 0,
      frozenCredits: 0,
      totalEarned: 0,
      totalEarnedCredits: 0,
      totalSpent: 0,
      totalSpentCredits: 0,
      updatedAt: null,
    },
    ...overrides,
  };
}

function memoryStorage(): Map<string, string> {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  return store;
}

const rejected = (): ApiRequestError => new ApiRequestError(
  "The provider model list request failed with status 401: invalid_token",
  502,
  PROVIDER_CREDENTIAL_REJECTED,
);

test("the web refresh wrapper forwards the rejected token past a valid clock", async () => {
  memoryStorage();
  const rejectedSession = session();
  saveSession(rejectedSession);
  let refreshes = 0;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    refreshes += 1;
    assert.equal(JSON.parse(String(init?.body)).refreshToken, "refresh-1");
    return Response.json(accountSession());
  }) as typeof fetch;

  // Control: the same locally valid clock refreshes nothing on its own.
  const unforced = await ensureFreshAccountSession(rejectedSession, {
    baseUrl: "https://accounts.example.test",
    fetchImpl,
  });
  assert.equal(refreshes, 0, "a valid local clock must not refresh on its own");
  assert.equal(unforced?.accessToken, "rejected-access");

  const forced = await ensureFreshAccountSession(rejectedSession, {
    baseUrl: "https://accounts.example.test",
    fetchImpl,
    force: { rejectedAccessToken: "rejected-access" },
  });

  assert.equal(refreshes, 1, "the wrapper dropped the forced refresh, so a valid clock skipped it");
  assert.equal(forced?.accessToken, "renewed-access");
});

test("credits recovery refreshes by the rejected token and writes the new one before returning", async () => {
  const current = session();
  const renewed = session({ accessToken: "renewed-access", refreshToken: "refresh-2" });
  const steps: string[] = [];
  let forced: { rejectedAccessToken: string } | undefined;

  const result = await recoverRejectedCreditsCredential({
    current,
    rejectedAccessToken: current.accessToken,
    ensureFreshSession: async (_current, options) => {
      forced = options.force;
      steps.push("refresh");
      return renewed;
    },
    syncProvider: async (next) => {
      steps.push(`write:${next.accessToken}`);
      return true;
    },
  });

  assert.deepEqual(forced, { rejectedAccessToken: "rejected-access" });
  assert.equal(result.outcome, "refreshed");
  assert.equal(result.session, renewed);
  assert.deepEqual(steps, ["refresh", "write:renewed-access"],
    "the provider write must finish before the caller retries");
});

test("a denied refresh reports an expired sign-in and writes nothing", async () => {
  let syncs = 0;
  const result = await recoverRejectedCreditsCredential({
    current: session(),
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

  const refused = await recoverRejectedCreditsCredential({
    current: session(),
    rejectedAccessToken: "rejected-access",
    ensureFreshSession: async () => {
      throw new AccountApiError("refresh token is not valid", 401);
    },
    syncProvider: async () => true,
  });
  assert.equal(refused.outcome, "denied");
});

test("a credits model list recovers once and retries the same request", async () => {
  const steps: string[] = [];
  let loads = 0;
  const list = {
    fetchedAt: "2026-12-04T00:00:00.000Z",
    models: [],
    providerId: "credits-1",
    source: "remote" as const,
  };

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

test("a custom provider's bad key never refreshes the account session", async () => {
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

test("another upstream failure and a denied refresh leave the original list error", async () => {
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

test("only a model on the credits provider counts as a credits model", () => {
  const providers = [{ id: "credits-1", name: CREDITS_PROVIDER_NAME }, { id: "custom-1", name: "自定义网关" }];
  assert.equal(isCreditsModel({ providerId: "credits-1" }, providers), true);
  assert.equal(isCreditsModel({ providerId: "custom-1" }, providers), false);
  assert.equal(isCreditsModel(undefined, providers), false);
  assert.equal(isRejectedCreditsProviderError(rejected(), CREDITS_PROVIDER_NAME), true);
  assert.equal(isRejectedCreditsProviderError(rejected(), "自定义网关"), false);
  assert.equal(isGatewayCredentialRejected(new AccountApiError("invalid_token", 401)), true);
  assert.equal(isGatewayCredentialRejected(new AccountApiError("account service returned 500", 500)), false);
});

test("a renamed or duplicated credits provider is still recognized by its gateway URL", () => {
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1", "https://accounts.example.test"), true);
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1/", "https://accounts.example.test/"), true);
  assert.equal(isManagedCreditsBase("https://custom.example.test/v1", "https://accounts.example.test"), false);
  assert.equal(isManagedCreditsBase("https://accounts.example.test/v1", ""), false);
  // The display name remains a first-launch label; the URL helper is what keeps
  // a renamed provider recognized after the user edits it in Settings.
  assert.equal(isCreditsModel({ providerId: "renamed" }, [{ id: "renamed", name: CREDITS_PROVIDER_NAME }]), true);
});

test("every copy of the managed provider receives the rotated token", async () => {
  const updates: Array<[string, string]> = [];
  const client = {
    listModels: async () => [{ id: "m1", providerId: "credits-a", model: "deepseek-v4.1-flash-1017" }] as ModelProfile[],
    listProviders: async () => ({ presets: [], providers: [
      { id: "credits-a", name: CREDITS_PROVIDER_NAME, baseUrl: "https://accounts.example.test/v1" },
      { id: "credits-b", name: CREDITS_PROVIDER_NAME, baseUrl: "https://accounts.example.test/v1" },
    ] }),
    updateProvider: async (id: string, body: { apiToken?: string }) => {
      updates.push([id, String(body.apiToken)]);
      return {} as never;
    },
    addProviderModel: async () => ({} as never),
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ data: [{ id: "deepseek-v4.1-flash-1017" }] })) as typeof fetch;
  try {
    const result = await ensureCreditsModel(client as never, session({ accessToken: "rotated-access" }));
    assert.equal(result, undefined, "the preferred model already exists, so nothing visible changes");
    assert.deepEqual(updates, [["credits-a", "rotated-access"], ["credits-b", "rotated-access"]],
      "a duplicated provider must not keep the previous account token");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a send refreshes a due credits session and rewrites the provider before it starts", async () => {
  const stale = session({ accessExpiresAt: new Date(Date.now() + 30_000).toISOString() });
  const renewed = session({
    accessToken: "new-access",
    refreshToken: "refresh-2",
    accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const synced: string[] = [];
  const outcome = await refreshCreditsSessionBeforeSend({
    session: stale,
    isCredits: true,
    ensureFreshSession: async () => renewed,
    syncProvider: async (value) => { synced.push(value.accessToken); return true; },
  });
  assert.equal(outcome, "ready");
  assert.deepEqual(synced, ["new-access"], "the refreshed token is written before the run can read it");
});

test("an expired credits session refuses the send when the refreshed token cannot be written", async () => {
  const expired = session({ accessExpiresAt: new Date(Date.now() - 1_000).toISOString() });
  const renewed = session({
    accessToken: "new-access",
    refreshToken: "refresh-2",
    accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const outcome = await refreshCreditsSessionBeforeSend({
    session: expired,
    isCredits: true,
    ensureFreshSession: async () => renewed,
    syncProvider: async () => false,
  });
  assert.equal(outcome, "expired",
    "a refreshed token that was not written leaves the run on the expired provider token");
});

test("an already-expired credits session refuses the send when the refresh cannot finish", async () => {
  const expired = session({ accessExpiresAt: new Date(Date.now() - 1_000).toISOString() });
  const outcome = await refreshCreditsSessionBeforeSend({
    session: expired,
    isCredits: true,
    timeoutMs: 10,
    ensureFreshSession: () => new Promise((resolve) => setTimeout(() => resolve(undefined), 50)),
    syncProvider: async () => true,
  });
  assert.equal(outcome, "expired", "a run started now would be guaranteed to fail with 401");
});

test("a token that is due but not yet expired still sends when the refresh fails", async () => {
  const stale = session({ accessExpiresAt: new Date(Date.now() + 30_000).toISOString() });
  const outcome = await refreshCreditsSessionBeforeSend({
    session: stale,
    isCredits: true,
    timeoutMs: 10,
    ensureFreshSession: async () => { throw new Error("account service unreachable"); },
    syncProvider: async () => true,
  });
  assert.equal(outcome, "ready", "a brief account-service outage must not swallow a usable message");
});

test("ensureCreditsModel keeps the gateway 401 typed so the sync can heal it", async () => {
  const client = {
    listModels: async () => [] as ModelProfile[],
    listProviders: async () => ({ presets: [], providers: [] }),
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(
    { error: { code: "invalid_token", message: "access token is not valid" } },
    { status: 401 },
  )) as typeof fetch;
  try {
    await assert.rejects(
      ensureCreditsModel(client as never, session()),
      (reason: unknown) => reason instanceof AccountApiError && reason.status === 401 && reason.denied,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
