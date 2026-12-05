// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { prepareRunSession, recoverDeniedSession, sendWithFreshSession } from "../src/auth/run-session.js";
import type { UserSession } from "../src/auth/session.js";

function session(accessToken: string): UserSession {
  return {
    userId: 1,
    openId: "openid-1",
    displayName: "研究者",
    accessToken,
    refreshToken: "refresh-1",
    accessExpiresAt: "2026-12-02T12:00:00.000Z",
    balanceCredits: 100,
    createdAt: "2026-12-01T00:00:00.000Z",
    isNewUser: false,
  };
}

test("a due session is refreshed before the run starts", async () => {
  const current = session("expired");
  const renewed = session("renewed");
  let calls = 0;

  const result = await prepareRunSession(current, {
    ensureFreshSession: async () => {
      calls += 1;
      return renewed;
    },
  });

  assert.equal(calls, 1);
  assert.equal(result, renewed);
});

test("a session that is still fresh is passed through", async () => {
  const current = session("fresh");
  let calls = 0;

  const result = await prepareRunSession(current, {
    ensureFreshSession: async () => {
      calls += 1;
      return current;
    },
  });

  assert.equal(calls, 1);
  assert.equal(result, current);
});

test("a failed refresh does not block the send", async () => {
  const current = session("expired");

  const result = await prepareRunSession(current, {
    ensureFreshSession: async () => {
      throw new Error("network_error");
    },
  });

  assert.equal(result, current);
});

test("no account session needs no refresh", async () => {
  let calls = 0;

  const result = await prepareRunSession(undefined, {
    ensureFreshSession: async () => {
      calls += 1;
      return undefined;
    },
  });

  assert.equal(calls, 0);
  assert.equal(result, undefined);
});

test("a denied account request retries with the refreshed session", async () => {
  const current = session("expired");
  const renewed = session("renewed");

  const result = await recoverDeniedSession(current, async () => renewed);

  assert.equal(result, renewed);
});

test("a denied account request forces a refresh of the token that was refused", async () => {
  const current = session("rejected");
  const renewed = session("renewed");
  let forced: { rejectedAccessToken: string } | undefined;

  const result = await recoverDeniedSession(current, async (_current, options) => {
    forced = options.force;
    return renewed;
  });

  assert.deepEqual(forced, { rejectedAccessToken: "rejected" },
    "a local clock that still says valid must not skip the refresh");
  assert.equal(result, renewed);
});

test("a refresh that keeps the same token leaves the caller to sign out", async () => {
  const current = session("expired");

  const result = await recoverDeniedSession(current, async () => current);

  assert.equal(result, undefined);
});

test("a failed recovery refresh leaves the caller to sign out", async () => {
  const current = session("expired");

  const result = await recoverDeniedSession(current, async () => {
    throw new Error("invalid_refresh");
  });

  assert.equal(result, undefined);
});

test("a credits send refreshes and syncs the provider before it posts", async () => {
  const current = session("expired");
  const renewed = session("renewed");
  const steps: string[] = [];

  const outcome = await sendWithFreshSession({
    session: current,
    needsAccountSession: true,
    targetSessionId: "session-1",
    currentSessionId: () => "session-1",
    ensureFreshSession: async () => {
      steps.push("refresh");
      return renewed;
    },
    onSessionRenewed: (next) => steps.push(`renew:${next.accessToken}`),
    syncProvider: async (next) => {
      steps.push(`sync:${next.accessToken}`);
    },
    send: async () => {
      steps.push("send");
    },
  });

  assert.equal(outcome, "sent");
  assert.deepEqual(steps, ["refresh", "renew:renewed", "sync:renewed", "send"]);
});

test("a local-model send never waits for the account service", async () => {
  const current = session("expired");
  let refreshes = 0;
  let syncs = 0;
  let sends = 0;

  const outcome = await sendWithFreshSession({
    session: current,
    needsAccountSession: false,
    targetSessionId: "session-1",
    currentSessionId: () => "session-1",
    ensureFreshSession: async () => {
      refreshes += 1;
      return current;
    },
    syncProvider: async () => {
      syncs += 1;
    },
    send: async () => {
      sends += 1;
    },
  });

  assert.equal(outcome, "sent");
  assert.equal(refreshes, 0);
  assert.equal(syncs, 0);
  assert.equal(sends, 1);
});

test("a send whose Session changed during the refresh is dropped", async () => {
  const current = session("expired");
  const renewed = session("renewed");
  let finish: ((next: UserSession) => void) | undefined;
  const pending = new Promise<UserSession>((resolve) => {
    finish = resolve;
  });
  let sent = false;
  let openSession = "session-1";

  const result = sendWithFreshSession({
    session: current,
    needsAccountSession: true,
    targetSessionId: "session-1",
    currentSessionId: () => openSession,
    ensureFreshSession: () => pending,
    syncProvider: async () => undefined,
    send: async () => {
      sent = true;
    },
    timeoutMs: 1_000,
  });

  // The reader opens another Session while the token is still refreshing.
  openSession = "session-2";
  assert.ok(finish);
  finish(renewed);

  assert.equal(await result, "skipped");
  assert.equal(sent, false);
});

test("a refresh that never answers is bounded and the send still starts", async () => {
  const current = session("expired");
  let sent = false;

  const outcome = await sendWithFreshSession({
    session: current,
    needsAccountSession: true,
    targetSessionId: "session-1",
    currentSessionId: () => "session-1",
    ensureFreshSession: () => new Promise<UserSession>(() => undefined),
    syncProvider: async () => undefined,
    send: async () => {
      sent = true;
    },
    timeoutMs: 10,
  });

  assert.equal(outcome, "sent");
  assert.equal(sent, true);
});

test("a refresh that lands after the bound does not touch the provider", async () => {
  const current = session("expired");
  let release: ((next: UserSession) => void) | undefined;
  const pending = new Promise<UserSession>((resolve) => {
    release = resolve;
  });
  const steps: string[] = [];

  const outcome = await sendWithFreshSession({
    session: current,
    needsAccountSession: true,
    targetSessionId: "session-1",
    currentSessionId: () => "session-1",
    ensureFreshSession: () => pending,
    onSessionRenewed: () => steps.push("renewed"),
    syncProvider: async () => steps.push("synced"),
    send: async () => steps.push("sent"),
    timeoutMs: 10,
  });

  assert.equal(outcome, "sent");
  assert.ok(release);
  release(session("renewed"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(steps, ["sent"]);
});

test("a provider sync already in flight when the bound fires is allowed to finish", async () => {
  // `syncProvider` cannot be cancelled once it has started its own requests.
  // The run has already captured its endpoint, so the late write does not
  // change what this run carries; the next send starts from the newer token.
  const current = session("expired");
  const renewed = session("renewed");
  let release: (() => void) | undefined;
  const syncGate = new Promise<void>((resolve) => { release = resolve; });
  const steps: string[] = [];

  const outcome = await sendWithFreshSession({
    session: current,
    needsAccountSession: true,
    targetSessionId: "session-1",
    currentSessionId: () => "session-1",
    ensureFreshSession: async () => renewed,
    onSessionRenewed: () => steps.push("renewed"),
    syncProvider: async () => {
      steps.push("sync-started");
      await syncGate;
      steps.push("sync-finished");
    },
    send: async () => steps.push("sent"),
    timeoutMs: 10,
  });

  assert.equal(outcome, "sent");
  assert.deepEqual(steps, ["renewed", "sync-started", "sent"]);
  assert.ok(release);
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(steps, ["renewed", "sync-started", "sent", "sync-finished"]);
});

test("a failed refresh still sends the message with the stored session", async () => {
  const current = session("expired");
  let synced: string | undefined;
  let sent = false;

  const outcome = await sendWithFreshSession({
    session: current,
    needsAccountSession: true,
    targetSessionId: "session-1",
    currentSessionId: () => "session-1",
    ensureFreshSession: async () => {
      throw new Error("network_error");
    },
    syncProvider: async (next) => {
      synced = next.accessToken;
    },
    send: async () => {
      sent = true;
    },
  });

  assert.equal(outcome, "sent");
  assert.equal(synced, "expired");
  assert.equal(sent, true);
});
