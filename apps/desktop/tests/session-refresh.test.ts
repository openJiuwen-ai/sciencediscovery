// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import type { AccountSession } from "@sciencediscovery/account-session";

import { readSession, saveSession, type UserSession } from "../src/auth/session.js";
import { ensureFreshAccountSession } from "../src/auth/session-refresh.js";

function session(overrides: Partial<UserSession> = {}): UserSession {
  return {
    userId: 1,
    openId: "openid-1",
    displayName: "研究者",
    accessToken: "rejected-access",
    refreshToken: "refresh-1",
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

test("the desktop refresh wrapper forwards the rejected token", async () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  const rejected = session();
  saveSession(rejected);
  let refreshes = 0;

  const next = await ensureFreshAccountSession(rejected, {
    // The wrapper adds the account base; the fixture answers the refresh route.
    fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
      refreshes += 1;
      assert.equal(JSON.parse(String(init?.body)).refreshToken, "refresh-1");
      return Response.json(accountSession());
    }) as typeof fetch,
    force: { rejectedAccessToken: "rejected-access" },
  });

  assert.equal(refreshes, 1, "the wrapper dropped the forced refresh, so a valid clock skipped it");
  assert.equal(next?.accessToken, "renewed-access");
  assert.equal(readSession()?.accessToken, "renewed-access");
});
