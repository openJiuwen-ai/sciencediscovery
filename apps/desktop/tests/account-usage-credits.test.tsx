// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * M02-05 模型使用记录与积分模型可用性 — 用量归属与展开明细补盲。
 * The real AccountPage reads a settled usage record from the owned account
 * service; these cases assert what is attributable to a ledger charge and what
 * stays closed when the evidence does not match.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { act } from "react-test-renderer";

import type { AccountCredit, AccountLedgerRow, AccountUsageRecord, AccountUser } from "../src/auth/account.js";
import type { UserSession } from "../src/auth/session.js";
import { setLanguage } from "../src/text.js";
import { compact, mountAccountPage, nodesWithClass, textOf } from "./support/account-ui-harness.js";

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const T1 = "2026-12-28T01:50:00.000Z";
const T2 = "2026-12-28T01:40:00.000Z";

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
  setLanguage("zh-CN");
});

function memoryLocalStorage(): void {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
  });
}

function session(overrides: Partial<UserSession> = {}): UserSession {
  return {
    userId: 7, openId: "owned-open-id", displayName: "Owned researcher", accessToken: "access-v1", refreshToken: "refresh-v1",
    accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), balanceCredits: 598.891,
    createdAt: "2026-01-02T03:04:05.000Z", isNewUser: false, ...overrides,
  };
}

const user: AccountUser = {
  id: 7, openid: "owned-open-id", openidTail: "open-id", displayName: "Owned researcher", avatarUrl: null, email: null,
  status: 0, createdAt: "2026-01-02T03:04:05.000Z", lastLoginAt: T1,
};
const credit: AccountCredit = {
  balance: 598_891, balanceCredits: 598.891, frozen: 0, frozenCredits: 0, totalEarned: 1_000_999,
  totalEarnedCredits: 1_000.999, totalSpent: 402_108, totalSpentCredits: 402.108, updatedAt: T1,
};

function ledgerRow(id: number, delta: number, bizType: string, createdAt: string): AccountLedgerRow {
  return {
    id, delta, deltaCredits: delta / 1000, balanceAfter: 598_891, balanceAfterCredits: 598.891,
    bizType, bizId: "owned-" + String(id), remark: null, createdAt,
  };
}

function usage(overrides: Partial<AccountUsageRecord> = {}): AccountUsageRecord {
  return {
    id: 77, requestId: "owned-request-77", model: "credits-current-model", inputTokens: 1_200, cachedTokens: 200,
    outputTokens: 300, creditsUsed: 350, latencyMs: 842, createdAt: T1, ...overrides,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function service(options: { rows: AccountLedgerRow[]; records: AccountUsageRecord[]; usageAvailable?: () => boolean }) {
  const calls: Array<{ method: string; path: string; authorization: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://render.example.test");
    const method = init.method ?? "GET";
    const authorization = new Headers(init.headers).get("authorization");
    calls.push({ method, path: url.pathname + url.search, authorization });
    if (!authorization?.startsWith("Bearer access-v")) return json(401, { error: { message: "owned token required" } });
    if (method !== "GET") return json(405, { error: { message: "unexpected owned method" } });
    if (url.pathname === "/v1/me") return json(200, {
      user, credit, currentSessionId: "owned-current", onlineSessions: 1, activeSessions: 1,
      checkins: { total: 2, lastDate: "2026-12-28", streak: 2 },
    });
    if (url.pathname === "/v1/credits/ledger" && url.search === "?all=1") return json(200, { items: options.rows, nextBeforeId: null });
    if (url.pathname === "/v1/me/sessions") return json(200, { currentSessionId: "owned-current", items: [] });
    if (url.pathname === "/v1/me/usage") {
      if (options.usageAvailable && !options.usageAvailable()) return json(503, { error: { message: "owned usage unavailable" } });
      return json(200, { days: [], records: options.records });
    }
    return json(404, { error: { message: "unexpected owned route" } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function detailText(mounted: Awaited<ReturnType<typeof mountAccountPage>>): string {
  return nodesWithClass(mounted.root.root, "account-ledger-detail").map((node) => compact(textOf(node))).join(" | ");
}

test("M02-05 正｜only the ledger charge with the same settlement time and amount opens its own model, token and latency usage", async () => {
  memoryLocalStorage();
  const rows = [
    ledgerRow(9, -350, "LLM_USAGE", T1),
    ledgerRow(8, 10_000, "CHECKIN", T2),
    ledgerRow(7, 1_000_000, "REGISTER", "2026-12-27T01:30:00.000Z"),
  ];
  const record = usage();
  const account = service({
    rows,
    records: [
      record,
      usage({ id: 76, requestId: "owned-other-request", model: "other-model", createdAt: T2, creditsUsed: 10, inputTokens: 9_999, outputTokens: 9_999 }),
    ],
  });
  globalThis.fetch = account.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    const buttons = nodesWithClass(mounted.root.root, "account-ledger-row");
    assert.equal(buttons.length, 3);
    assert.equal(buttons[0]!.props.disabled, false, "the settled LLM_USAGE row has matching evidence and is expandable");
    assert.equal(buttons[1]!.props.disabled, true);
    assert.equal(buttons[2]!.props.disabled, true);
    assert.match(compact(textOf(buttons[0]!)), /-0\.350/u, "the charge is shown in whole credits");
    assert.equal(detailText(mounted), "", "usage details stay closed until requested");

    await act(async () => { buttons[0]!.props.onClick(); });
    const shown = detailText(mounted);
    assert.ok(shown.includes("模型 credits-current-model"));
    assert.ok(shown.includes("输入 1,200"), "input tokens are shown as reported");
    assert.ok(shown.includes("缓存 200"), "cached tokens are shown separately");
    assert.ok(shown.includes("输出 300"), "output tokens are shown as reported");
    assert.ok(shown.includes("耗时 842 ms"));
    assert.ok(shown.includes("Token 合计 1,500"), "total tokens is input plus output for this record");
    assert.ok(!shown.includes("other-model") && !shown.includes("9,999"), "another settled record is never painted under this row");

    await act(async () => { nodesWithClass(mounted.root.root, "account-ledger-row")[0]!.props.onClick(); });
    assert.equal(detailText(mounted), "", "a second press folds the same row without creating another record");
    assert.deepEqual(account.calls.filter((call) => call.path === "/v1/me/usage").map((call) => call.authorization), ["Bearer access-v1"]);
  } finally {
    await mounted.unmount();
  }
});

test("M02-05 边｜a usage row whose time or amount disagrees with the ledger stays closed rather than borrowing a neighbour's details", async () => {
  memoryLocalStorage();
  const account = service({
    rows: [ledgerRow(9, -350, "LLM_USAGE", T1)],
    records: [
      usage({ id: 80, model: "wrong-amount-model", creditsUsed: 349 }),
      usage({ id: 81, model: "wrong-time-model", createdAt: T2 }),
    ],
  });
  globalThis.fetch = account.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    const button = nodesWithClass(mounted.root.root, "account-ledger-row")[0]!;
    assert.equal(button.props.disabled, true, "no usage record matches both settlement time and charged amount");
    await act(async () => { button.props.onClick(); });
    assert.equal(detailText(mounted), "");
    assert.ok(!compact(textOf(mounted.root.root)).includes("wrong-amount-model"));
    assert.ok(!compact(textOf(mounted.root.root)).includes("wrong-time-model"));
  } finally {
    await mounted.unmount();
  }
});

test("M02-05 边｜a settled record without a latency measurement still exposes its tokens and renders an explicit dash", async () => {
  memoryLocalStorage();
  const account = service({
    rows: [ledgerRow(9, -350, "LLM_USAGE", T1)],
    records: [usage({ latencyMs: null })],
  });
  globalThis.fetch = account.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    const button = nodesWithClass(mounted.root.root, "account-ledger-row")[0]!;
    assert.equal(button.props.disabled, false);
    await act(async () => { button.props.onClick(); });
    const shown = detailText(mounted);
    assert.ok(shown.includes("耗时 —"), "unknown latency is shown as unavailable, not as zero or NaN");
    assert.ok(!/NaN|undefined|null/u.test(shown));
    assert.ok(shown.includes("模型 credits-current-model"));
    assert.doesNotMatch(shown, /842 ms|\d+ ms/u, "the fixture has no numeric latency to render");
  } finally {
    await mounted.unmount();
  }
});

test("M02-05 故｜when usage cannot be read the page reports the failure and fabricates no details; a later authorized read restores the real record", async () => {
  memoryLocalStorage();
  let available = false;
  const account = service({ rows: [ledgerRow(9, -350, "LLM_USAGE", T1)], records: [usage()], usageAvailable: () => available });
  globalThis.fetch = account.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    assert.ok(mounted.root.root.findAll((node) => node.props.role === "alert").some((node) => compact(textOf(node)).includes("503")));
    assert.equal(nodesWithClass(mounted.root.root, "account-ledger-row").length, 0, "a partial snapshot is not painted as an empty paid history");
    assert.equal(detailText(mounted), "");

    available = true;
    await mounted.update(session({ accessToken: "access-v2", refreshToken: "refresh-v2" }));
    await mounted.settle();
    assert.equal(mounted.root.root.findAll((node) => node.props.role === "alert").length, 0);
    const button = nodesWithClass(mounted.root.root, "account-ledger-row")[0]!;
    assert.equal(button.props.disabled, false, "the recovered usage record is attributable again");
    await act(async () => { button.props.onClick(); });
    assert.match(detailText(mounted), /credits-current-model/u);
    assert.match(detailText(mounted), /842 ms/u);
    assert.ok(!detailText(mounted).includes("—"), "the recovered real latency replaced the failed state");
    assert.deepEqual(account.calls.filter((call) => call.path === "/v1/me/usage").map((call) => call.authorization), ["Bearer access-v1", "Bearer access-v2"]);
  } finally {
    await mounted.unmount();
  }
});
