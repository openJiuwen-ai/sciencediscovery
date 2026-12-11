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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { authRenewalWaitMs, isInvalidTokenMessage, waitForRenewedToken } from "./auth-renewal.js";

test("waitForRenewedToken returns a token that already differs from the rejected one", async () => {
  assert.equal(await waitForRenewedToken({ rejected: "old", resolveToken: () => "new", waitMs: 1_000 }), "new");
});

test("waitForRenewedToken polls until the client writes the renewed token", async () => {
  let token = "old";
  const pending = waitForRenewedToken({ rejected: "old", resolveToken: () => token, waitMs: 5_000 });
  setTimeout(() => { token = "new"; }, 20);
  assert.equal(await pending, "new");
});

test("waitForRenewedToken gives up after its bounded wait without a renewal", async () => {
  const started = Date.now();
  const renewed = await waitForRenewedToken({ rejected: "old", resolveToken: () => "old", waitMs: 60 });
  assert.equal(renewed, undefined);
  assert.ok(Date.now() - started >= 50, "the wait must be bounded, not immediate");
});

test("waitForRenewedToken stops when the request is aborted", async () => {
  const controller = new AbortController();
  const pending = waitForRenewedToken({
    rejected: "old",
    resolveToken: () => "old",
    signal: controller.signal,
    waitMs: 60_000,
  });
  controller.abort();
  assert.equal(await pending, undefined);
});

test("waitForRenewedToken without a token source does not wait", async () => {
  assert.equal(await waitForRenewedToken({ rejected: "old" }), undefined);
});

test("waitForRenewedToken removes its abort listener when a poll finishes normally", async () => {
  let added = 0;
  let removed = 0;
  const signal = {
    aborted: false,
    addEventListener: () => { added += 1; },
    removeEventListener: () => { removed += 1; },
  } as unknown as AbortSignal;
  const renewed = await waitForRenewedToken({ rejected: "old", resolveToken: () => "old", signal, waitMs: 20 });
  assert.equal(renewed, undefined);
  assert.equal(added, 1);
  assert.equal(removed, 1, "a finished poll must not leave the abort listener behind");
});

test("only the account gateway's expired-bearer message counts as an invalid token", () => {
  assert.equal(isInvalidTokenMessage('{"error":{"code":"invalid_token","message":"The access token is not valid"}}'), true);
  assert.equal(isInvalidTokenMessage("access token is not valid"), true);
  assert.equal(isInvalidTokenMessage('{"error":{"message":"invalid api key"}}'), false);
});

test("authRenewalWaitMs accepts a configured bound and falls back to the default", () => {
  const previous = process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
  try {
    process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = "30";
    assert.equal(authRenewalWaitMs(), 30);
    process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = "not-a-number";
    assert.equal(authRenewalWaitMs(), 3_000);
  } finally {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
    else process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = previous;
  }
});

/** A JWT-shaped bearer whose payload carries `exp`. */
function bearerExpiredSecondsAgo(secondsAgo: number): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) - secondsAgo })).toString("base64url");
  return `header.${payload}.signature`;
}

test("any expired bearer gets the wake-up window, however long the machine slept", () => {
  const previous = process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
  try {
    delete process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
    // A machine woken from sleep: the renewal starts after the network returns.
    assert.equal(authRenewalWaitMs(bearerExpiredSecondsAgo(7)), 20_000);
    // A 30-minute and a 2-hour sleep land far past the 15-minute TTL.
    assert.equal(authRenewalWaitMs(bearerExpiredSecondsAgo(15 * 60)), 20_000);
    assert.equal(authRenewalWaitMs(bearerExpiredSecondsAgo(105 * 60)), 20_000);
  } finally {
    if (previous !== undefined) process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = previous;
  }
});

test("a bearer that has not expired keeps the short window", () => {
  const previous = process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
  try {
    delete process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
    // Not a readable JWT, or still valid at the local clock → no renewal is in
    // flight, so a long wait would only delay recovery.
    assert.equal(authRenewalWaitMs("opaque-token"), 3_000);
    assert.equal(authRenewalWaitMs(bearerExpiredSecondsAgo(-600)), 3_000);
    assert.equal(authRenewalWaitMs(undefined), 3_000);
  } finally {
    if (previous !== undefined) process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = previous;
  }
});

test("an operator-configured window still overrides the wake-up heuristic", () => {
  const previous = process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
  try {
    process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = "45";
    assert.equal(authRenewalWaitMs(bearerExpiredSecondsAgo(7)), 45);
  } finally {
    if (previous === undefined) delete process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS;
    else process.env.SCIENCE_AGENT_AUTH_RENEWAL_WAIT_MS = previous;
  }
});

