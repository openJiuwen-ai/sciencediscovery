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

// #2894: the account metrics must never derive earned/spent/tokens from the
// cached session balance before the server's credit snapshot has loaded.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";

import type { UserSession } from "../src/auth/session.js";
import { setLanguage, TEXT } from "../src/text.js";
import { AccountPage } from "../src/views/AccountPage.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

/** CJK ideographs: what an English page must never print (#1394). */
const CJK = /[\u3400-\u9fff]/u;

afterEach(() => setLanguage("zh-CN"));

const USER = {
  id: 42,
  openid: "openid",
  openidTail: "nid",
  displayName: "Ada Chen",
  avatarUrl: null,
  email: null,
  status: 0,
  createdAt: "2026-11-19T12:00:00.000Z",
  lastLoginAt: null,
};

const SERVER_CREDIT = {
  balance: 598_891,
  balanceCredits: 598.891,
  frozen: 0,
  frozenCredits: 0,
  totalEarned: 1_000_999,
  totalEarnedCredits: 1_000.999,
  totalSpent: 402_108,
  totalSpentCredits: 402.108,
  updatedAt: "2026-11-20T12:00:00.000Z",
};

function account(token: string): UserSession {
  return {
    accessExpiresAt: "2026-11-20T13:00:00.000Z",
    accessToken: token,
    balanceCredits: 200,
    createdAt: "2026-11-19T12:00:00.000Z",
    displayName: "Ada Chen",
    isNewUser: false,
    openId: "openid",
    refreshToken: "refresh",
    userId: 42,
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function accountFetch(token: string, requests: string[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://accounts.example.test");
    requests.push(`${url.pathname}${url.search}`);
    const authorization = new Headers(init?.headers).get("authorization");
    if (authorization !== `Bearer ${token}`) {
      return json({ error: { message: "owned dependency unavailable" } }, 503);
    }
    if (url.pathname === "/v1/me") {
      return json({ user: USER, credit: SERVER_CREDIT, currentSessionId: "current", onlineSessions: 1, activeSessions: 1 });
    }
    if (url.pathname === "/v1/me/sessions") return json({ currentSessionId: "current", items: [] });
    if (url.pathname === "/v1/me/usage") return json({ days: [], records: [] });
    if (url.pathname === "/v1/credits/ledger") return json({ items: [], nextBeforeId: null });
    throw new Error(`unexpected account request ${url.pathname}${url.search}`);
  }) as typeof fetch;
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(session: UserSession): Promise<ReactTestRenderer> {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(
      <AccountPage account={session} onAccountChange={() => {}} onSignOut={() => {}} />,
    );
  });
  await settle();
  return renderer!;
}

async function rerender(renderer: ReactTestRenderer, session: UserSession): Promise<void> {
  await act(async () => {
    renderer.update(
      <AccountPage account={session} onAccountChange={() => {}} onSignOut={() => {}} />,
    );
  });
  await settle();
}

function textOf(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}

function metricValues(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAll((node) =>
      node.type === "div"
      && typeof node.props.className === "string"
      && node.props.className.split(" ").includes("account-metric"))
    .map((metric) => {
      const strong = metric.findAll((node) => node.type === "strong")[0];
      return strong ? textOf(strong) : "";
    });
}

function alertText(renderer: ReactTestRenderer): string | undefined {
  const alert = renderer.root.findAll((node) => node.props.role === "alert")[0];
  return alert ? textOf(alert) : undefined;
}

test("a first account load failure shows unavailable metrics and never turns the cached balance into earned or spent", async () => {
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return json({ error: { message: "owned dependency unavailable" } }, 503);
  }) as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    renderer = await mount(account("cached-token"));
    assert.deepEqual(
      [...requests].sort(),
      ["/v1/credits/ledger?all=1", "/v1/me", "/v1/me/sessions", "/v1/me/usage"],
    );
    assert.equal(alertText(renderer), "account service returned 503");
    assert.deepEqual(metricValues(renderer), Array(4).fill(TEXT.account.unavailable));
    const rendered = JSON.stringify(renderer.toJSON());
    assert.ok(!rendered.includes("200.000"), "cached balance must not be shown as available or earned");
    assert.ok(!rendered.includes("0.000"), "cached balance must not produce a derived zero spend");
    assert.ok(!rendered.includes("800万"), "cached balance must not produce a token estimate");
  } finally {
    if (renderer) await act(async () => { renderer!.unmount(); });
    globalThis.fetch = realFetch;
  }
});

test("a retry with a new access token shows the server's real balance and totalEarned", async () => {
  const realFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = accountFetch("fresh-token", requests);
  let renderer: ReactTestRenderer | undefined;
  try {
    renderer = await mount(account("cached-token"));
    assert.equal(alertText(renderer), "account service returned 503");
    assert.deepEqual(metricValues(renderer), Array(4).fill(TEXT.account.unavailable));

    await rerender(renderer, account("fresh-token"));
    assert.equal(alertText(renderer), undefined);
    assert.deepEqual(metricValues(renderer), ["598.891", "2396万", "1,000.999", "402.108"]);
    assert.ok(!JSON.stringify(renderer.toJSON()).includes("200.000"));
    assert.equal(requests.filter((request) => request === "/v1/me").length, 2);
  } finally {
    if (renderer) await act(async () => { renderer!.unmount(); });
    globalThis.fetch = realFetch;
  }
});

test("a reload failure after a successful snapshot returns the metrics to unavailable", async () => {
  const realFetch = globalThis.fetch;
  let healthy = true;
  const healthyFetch = accountFetch("fresh-token", []);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!healthy) return json({ error: { message: "owned dependency unavailable" } }, 503);
    return healthyFetch(input, init);
  }) as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    renderer = await mount(account("fresh-token"));
    assert.deepEqual(metricValues(renderer), ["598.891", "2396万", "1,000.999", "402.108"]);

    healthy = false;
    await rerender(renderer, account("failing-token"));
    assert.equal(alertText(renderer), "account service returned 503");
    assert.deepEqual(metricValues(renderer), Array(4).fill(TEXT.account.unavailable));
    const rendered = JSON.stringify(renderer.toJSON());
    assert.ok(!rendered.includes("598.891"), "the stale snapshot must not remain visible");
    assert.ok(!rendered.includes("402.108"), "the stale derived spend must not remain visible");
  } finally {
    if (renderer) await act(async () => { renderer!.unmount(); });
    globalThis.fetch = realFetch;
  }
});

test("the loaded account page keeps the token estimate in the active locale without Chinese in English", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = accountFetch("fresh-token", []);
  let renderer: ReactTestRenderer | undefined;
  try {
    setLanguage("en");
    renderer = await mount(account("fresh-token"));
    assert.deepEqual(metricValues(renderer), ["598.891", "24M", "1,000.999", "402.108"]);
    const english = JSON.stringify(renderer.toJSON());
    assert.ok(english.includes("Available credits"));
    assert.ok(english.includes("Credit activity and spending"));
    assert.ok(!english.includes("万"), "the English page still prints 万");
    assert.ok(!CJK.test(english), "the English page still prints Chinese text");
    await act(async () => { renderer!.unmount(); });
    renderer = undefined;

    setLanguage("zh-CN");
    renderer = await mount(account("fresh-token"));
    assert.deepEqual(metricValues(renderer), ["598.891", "2396万", "1,000.999", "402.108"]);
    const chinese = JSON.stringify(renderer.toJSON());
    assert.ok(chinese.includes("可用积分"));
    assert.ok(chinese.includes("积分流水与消耗明细"));
  } finally {
    if (renderer) await act(async () => { renderer!.unmount(); });
    globalThis.fetch = realFetch;
  }
});
