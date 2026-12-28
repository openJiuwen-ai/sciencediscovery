// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * M02-04 账号资料与积分余额、收支明细 — 七维补充。
 * These cases drive the real AccountPage and account API through owned HTTP
 * responses, so the assertions cover what a reader sees and what reaches the
 * account service rather than private component state.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { act } from "react-test-renderer";

import {
  MAX_LEDGER_ROWS,
  listAccountLedgerAll,
  type AccountCredit,
  type AccountLedgerRow,
  type AccountMe,
  type AccountUser,
} from "../src/auth/account.js";
import type { UserSession } from "../src/auth/session.js";
import { setLanguage, TEXT } from "../src/text.js";
import { compact, mountAccountPage, nodesWithClass, textOf } from "./support/account-ui-harness.js";

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
  setLanguage("zh-CN");
});

function memoryLocalStorage(): Map<string, string> {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
  });
  return values;
}

const NOW = "2026-12-28T02:00:00.000Z";

function session(overrides: Partial<UserSession> = {}): UserSession {
  return {
    userId: 7,
    openId: "owned-open-id",
    displayName: "Before refresh",
    accessToken: "access-v1",
    refreshToken: "refresh-v1",
    accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    balanceCredits: 200,
    createdAt: "2026-01-02T03:04:05.000Z",
    isNewUser: false,
    ...overrides,
  };
}

function user(displayName: string): AccountUser {
  return {
    id: 7, openid: "owned-open-id", openidTail: "open-id", displayName, avatarUrl: "https://avatars.example.test/owned.png",
    email: "owned@example.test", status: 0, createdAt: "2026-01-02T03:04:05.000Z", lastLoginAt: NOW,
  };
}

function credit(balance: number, totalEarned: number, totalSpent: number): AccountCredit {
  return {
    balance, balanceCredits: balance / 1000, frozen: 0, frozenCredits: 0, totalEarned, totalEarnedCredits: totalEarned / 1000,
    totalSpent, totalSpentCredits: totalSpent / 1000, updatedAt: NOW,
  };
}

const primaryCredit = credit(598_891, 1_000_999, 402_108);

function ledgerRow(id: number, delta: number, bizType: string, createdAt: string): AccountLedgerRow {
  return {
    id, delta, deltaCredits: delta / 1000, balanceAfter: 598_891, balanceAfterCredits: 598.891,
    bizType, bizId: `owned-${id}`, remark: null, createdAt,
  };
}

const ledger: AccountLedgerRow[] = [
  ledgerRow(9, -350, "LLM_USAGE", "2026-12-28T01:50:00.000Z"),
  ledgerRow(8, 10_000, "CHECKIN", "2026-12-28T01:40:00.000Z"),
  ledgerRow(7, 1_000_000, "REGISTER", "2026-12-27T01:30:00.000Z"),
];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface HttpCall { method: string; url: string; authorization: string | null; body: string | undefined }

function accountMe(displayName: string, summary: AccountCredit): AccountMe {
  return {
    user: user(displayName), credit: summary, checkins: { total: 2, lastDate: "2026-12-28", streak: 2 },
    onlineSessions: 1, activeSessions: 1, currentSessionId: "owned-current",
  };
}

/** Owned account service for page reads; PATCH is supplied per test. */
function accountService(options: {
  displayName?: string;
  summary?: AccountCredit;
  token?: string;
  patch?: (body: Record<string, unknown>, token: string) => Response | Promise<Response>;
} = {}) {
  const calls: HttpCall[] = [];
  const token = options.token ?? "access-v1";
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input), "http://render.example.test");
    const method = init.method ?? "GET";
    const authorization = new Headers(init.headers).get("authorization");
    const body = typeof init.body === "string" ? init.body : undefined;
    calls.push({ method, url: `${url.pathname}${url.search}`, authorization, body });
    if (authorization !== `Bearer ${token}`) return json(401, { error: { message: "owned invalid access token" } });
    if (method === "PATCH" && url.pathname === "/v1/me") {
      return options.patch ? options.patch(JSON.parse(body ?? "{}") as Record<string, unknown>, token) : json(200, { user: user("Default patch") });
    }
    if (method !== "GET") return json(405, { error: { message: "unexpected owned method" } });
    if (url.pathname === "/v1/me") return json(200, accountMe(options.displayName ?? "Server profile", options.summary ?? primaryCredit));
    if (url.pathname === "/v1/credits/ledger" && url.search === "?all=1") return json(200, { items: ledger, nextBeforeId: null });
    if (url.pathname === "/v1/me/sessions") return json(200, { currentSessionId: "owned-current", items: [] });
    if (url.pathname === "/v1/me/usage") return json(200, { days: [], records: [] });
    return json(404, { error: { message: "unexpected owned account route" } });
  }) as typeof fetch;
  return { calls, fetchImpl, token };
}

function metrics(mounted: Awaited<ReturnType<typeof mountAccountPage>>): string[] {
  return nodesWithClass(mounted.root.root, "account-metric").map((node) => compact(textOf(node)));
}

function fieldError(mounted: Awaited<ReturnType<typeof mountAccountPage>>): string {
  const nodes = nodesWithClass(mounted.root.root, "account-field-error");
  return nodes.map((node) => compact(textOf(node))).join(" ");
}

async function editName(mounted: Awaited<ReturnType<typeof mountAccountPage>>, next: string): Promise<void> {
  const edit = mounted.root.root.findAll((node) => node.type === "button" && node.props["aria-label"] === TEXT.account.editName);
  assert.equal(edit.length, 1, "the account name exposes one edit control");
  await act(async () => { edit[0]!.props.onClick(); });
  const input = mounted.root.root.findByProps({ className: "field-input account-name-input" });
  await act(async () => { input.props.onChange({ target: { value: next } }); });
}

async function submitName(mounted: Awaited<ReturnType<typeof mountAccountPage>>): Promise<void> {
  const form = mounted.root.root.findByType("form");
  await act(async () => { form.props.onSubmit({ preventDefault: () => {} }); });
  await mounted.settle();
}

test("M02-04 正｜the page shows the service's profile, authoritative balance and addends from one snapshot and reports them upward", async () => {
  memoryLocalStorage();
  const service = accountService({ displayName: "  Server profile  " });
  globalThis.fetch = service.fetchImpl;
  const mounted = await mountAccountPage(session({ displayName: "Stale local name", balanceCredits: 999 }));
  try {
    assert.equal(mounted.changes.length, 1);
    const changed = mounted.changes[0]!;
    assert.equal(changed.displayName, "Server profile", "the server copy replaces the stale local label");
    assert.equal(changed.email, "owned@example.test");
    assert.equal(changed.avatarUrl, "https://avatars.example.test/owned.png");
    assert.equal(changed.balanceCredits, 598.891, "the server balance is persisted, not the stale stored estimate");
    await mounted.update(changed);
    await mounted.settle(2);

    assert.ok(compact(textOf(nodesWithClass(mounted.root.root, "account-hero-name")[0]!)).includes("Server profile"));
    const shown = metrics(mounted);
    assert.equal(shown.length, 4);
    assert.match(shown[0]!, /598\.891/u);
    assert.match(shown[2]!, /1,000\.999/u, "earned comes from totalEarned in the same /me snapshot");
    assert.match(shown[3]!, /402\.108/u, "spent is the additive difference earned minus available");
    assert.ok(!shown.some((value) => value.includes("200.000")), "the stale stored balance is gone from every metric");

    const rows = nodesWithClass(mounted.root.root, "account-ledger-row").map((node) => compact(textOf(node)));
    assert.equal(rows.length, 3);
    assert.match(rows[0]!, /-0\.350/u);
    assert.match(rows[0]!, /598\.891/u);
    assert.match(rows[1]!, /\+10\.000/u);

    assert.deepEqual(service.calls.map((call) => [call.method, call.url, call.authorization]), [
      ["GET", "/v1/me", "Bearer access-v1"],
      ["GET", "/v1/credits/ledger?all=1", "Bearer access-v1"],
      ["GET", "/v1/me/sessions", "Bearer access-v1"],
      ["GET", "/v1/me/usage", "Bearer access-v1"],
    ]);
  } finally {
    await mounted.unmount();
  }
});

test("M02-04 边｜blank and overlong names never write; the 24-character ceiling and a one-character name can still be saved", async () => {
  memoryLocalStorage();
  const patches: string[] = [];
  const service = accountService({
    displayName: "Start name",
    patch: (body) => {
      const next = String(body.displayName);
      patches.push(next);
      return json(200, { user: user(next) });
    },
  });
  globalThis.fetch = service.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    const before = service.calls.length;
    await editName(mounted, "   ");
    await submitName(mounted);
    assert.equal(fieldError(mounted), TEXT.account.nameInvalid);
    assert.equal(service.calls.slice(before).some((call) => call.method === "PATCH"), false, "whitespace is refused before any write");

    const tooLong = "名".repeat(25);
    const input = mounted.root.root.findByProps({ className: "field-input account-name-input" });
    await act(async () => { input.props.onChange({ target: { value: tooLong } }); });
    await submitName(mounted);
    assert.equal(fieldError(mounted), TEXT.account.nameInvalid);
    assert.equal(service.calls.slice(before).some((call) => call.method === "PATCH"), false, "25 characters is over the contract and writes nothing");

    const longest = "名".repeat(24);
    const stillEditing = mounted.root.root.findByProps({ className: "field-input account-name-input" });
    await act(async () => { stillEditing.props.onChange({ target: { value: `  ${longest}  ` } }); });
    await submitName(mounted);
    assert.deepEqual(patches, [longest], "surrounding whitespace is trimmed and the 24-character value is accepted");
    assert.equal(mounted.changes.at(-1)?.displayName, longest);
    await mounted.update(mounted.changes.at(-1)!);
    assert.ok(compact(textOf(nodesWithClass(mounted.root.root, "account-hero-name")[0]!)).includes(longest));

    await editName(mounted, "A");
    await submitName(mounted);
    assert.deepEqual(patches, [longest, "A"], "the one-character lower bound is also valid");
    await mounted.update(mounted.changes.at(-1)!);
    assert.ok(compact(textOf(nodesWithClass(mounted.root.root, "account-hero-name")[0]!)).includes("A"));

    const sent = service.calls.filter((call) => call.method === "PATCH");
    assert.equal(sent.length, 2);
    for (const call of sent) {
      assert.equal(call.url, "/v1/me");
      assert.equal(call.authorization, "Bearer access-v1");
      assert.deepEqual(Object.keys(JSON.parse(call.body!)), ["displayName"], "email and other identity fields are never in the patch");
    }
  } finally {
    await mounted.unmount();
  }
});

test("M02-04 并｜a held profile save is not optimistically adopted, and re-entrant submits while busy send only one PATCH", async () => {
  memoryLocalStorage();
  let patches = 0;
  let releasePatch!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => { releasePatch = resolve; });
  const service = accountService({
    displayName: "Before save",
    patch: () => { patches += 1; return held; },
  });
  globalThis.fetch = service.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    const changesAfterLoad = mounted.changes.length;
    await editName(mounted, "Renamed once");
    const form = mounted.root.root.findByType("form");
    await act(async () => { form.props.onSubmit({ preventDefault: () => {} }); });
    assert.equal(patches, 1);
    assert.equal(mounted.changes.length, changesAfterLoad, "no local copy says saved while the server has not answered");

    const save = nodesWithClass(mounted.root.root, "account-save")[0]!;
    assert.equal(save.props.disabled, true, "the visible save control is disabled for the in-flight write");
    const currentForm = mounted.root.root.findByType("form");
    await act(async () => { currentForm.props.onSubmit({ preventDefault: () => {} }); save.props.onClick(); });
    await mounted.settle(4);
    assert.equal(patches, 1, "a repeated Enter/click during the same save is not a second write");

    await act(async () => { releasePatch(json(200, { user: user("Renamed once") })); await held; });
    await mounted.settle();
    assert.equal(mounted.changes.length, changesAfterLoad + 1);
    assert.equal(mounted.changes.at(-1)?.displayName, "Renamed once");
    await mounted.update(mounted.changes.at(-1)!);
    assert.ok(compact(textOf(nodesWithClass(mounted.root.root, "account-hero-name")[0]!)).includes("Renamed once"));
    assert.equal(service.calls.filter((call) => call.method === "PATCH").length, 1);
  } finally {
    await mounted.unmount();
  }
});

test("M02-04 故｜when a reload fails the error stays visible and credit metrics become unavailable rather than stale or fabricated; the next recovery restores them", async () => {
  memoryLocalStorage();
  const goodV1 = accountService({ displayName: "Version one", summary: credit(598_891, 1_000_999, 402_108), token: "access-v1" });
  const goodV3 = accountService({ displayName: "Version three", summary: credit(700_500, 1_200_000, 499_500), token: "access-v3" });
  const callsV2: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const authorization = new Headers(init.headers).get("authorization");
    if (authorization === "Bearer access-v2") {
      const url = new URL(String(input), "http://render.example.test");
      callsV2.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
      return json(503, { error: { code: "maintenance", message: "owned dependency unavailable" } });
    }
    return authorization === "Bearer access-v3" ? goodV3.fetchImpl(input, init) : goodV1.fetchImpl(input, init);
  }) as typeof fetch;
  const mounted = await mountAccountPage(session());
  try {
    assert.match(metrics(mounted)[0]!, /598\.891/u);
    const afterV1 = mounted.changes.length;

    await mounted.update(session({ accessToken: "access-v2", refreshToken: "refresh-v2", displayName: "Version two cached" }));
    await mounted.settle();
    assert.equal(callsV2.length, 4, "the refreshed token triggers one new snapshot read");
    const alerts = mounted.root.root.findAll((node) => node.props.role === "alert").map((node) => compact(textOf(node)));
    assert.ok(alerts.some((line) => line.includes("503")), "the dependency failure is visible to the reader");
    assert.equal(mounted.changes.length, afterV1, "a failed refresh does not overwrite the stored account snapshot");
    const unavailable = metrics(mounted);
    assert.equal(unavailable.length, 4);
    for (const label of unavailable) {
      assert.ok(label.includes(TEXT.account.unavailable), `each metric must say unavailable while no server snapshot is current: ${label}`);
    }
    assert.ok(!unavailable.some((label) => /598\.891|1,000\.999|402\.108|0\.000/u.test(label)),
      "a failed reload neither leaves the previous snapshot looking current nor fabricates zero earned/spent values");

    await mounted.update(session({ accessToken: "access-v3", refreshToken: "refresh-v3", displayName: "Version three cached" }));
    await mounted.settle();
    assert.equal(mounted.root.root.findAll((node) => node.props.role === "alert").length, 0, "a successful retry clears the old error");
    assert.ok(compact(textOf(nodesWithClass(mounted.root.root, "account-hero-name")[0]!)).includes("Version three"));
    assert.match(metrics(mounted)[0]!, /700\.500/u);
    assert.match(metrics(mounted)[2]!, /1,200\.000/u);
    assert.match(metrics(mounted)[3]!, /499\.500/u);
    assert.equal(mounted.changes.at(-1)?.displayName, "Version three");
  } finally {
    await mounted.unmount();
  }
});

test("M02-04 权｜a refused profile write keeps the old name and permissions, explains the refusal, and can be retried by the same reader", async () => {
  memoryLocalStorage();
  let allow = false;
  const service = accountService({
    displayName: "Before",
    patch: (body) => allow
      ? json(200, { user: user(String(body.displayName)) })
      : json(403, { error: { code: "account_restricted", message: "Profile changes are restricted" } }),
  });
  globalThis.fetch = service.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    const afterLoad = mounted.changes.length;
    await editName(mounted, "Unauthorized rename");
    await submitName(mounted);
    assert.equal(fieldError(mounted), "Profile changes are restricted");
    assert.equal(mounted.changes.length, afterLoad, "a denied write is never adopted locally");
    await mounted.settle(2);
    assert.equal(mounted.root.root.findByProps({ className: "field-input account-name-input" }).props.value, "Unauthorized rename",
      "the refused draft stays editable for a correction; it is not shown as a saved name");

    const denied = service.calls.filter((call) => call.method === "PATCH");
    assert.equal(denied.length, 1);
    assert.equal(denied[0]!.authorization, "Bearer access-v1");
    assert.deepEqual(JSON.parse(denied[0]!.body!), { displayName: "Unauthorized rename" });

    allow = true;
    await submitName(mounted);
    assert.equal(mounted.changes.at(-1)?.displayName, "Unauthorized rename");
    await mounted.update(mounted.changes.at(-1)!);
    assert.match(fieldError(mounted), /^$/u);
    assert.ok(compact(textOf(nodesWithClass(mounted.root.root, "account-hero-name")[0]!)).includes("Unauthorized rename"));
    assert.equal(service.calls.filter((call) => call.method === "PATCH").length, 2);
  } finally {
    await mounted.unmount();
  }
});

test("M02-04 存｜a 200 without a saved user is not persisted as success; only the confirmed server copy replaces the displayed name", async () => {
  memoryLocalStorage();
  let patches = 0;
  const service = accountService({
    displayName: "Stored before",
    patch: (body) => {
      patches += 1;
      return patches === 1 ? json(200, {}) : json(200, { user: user(String(body.displayName)) });
    },
  });
  globalThis.fetch = service.fetchImpl;
  const mounted = await mountAccountPage(session());
  try {
    const afterLoad = mounted.changes.length;
    await editName(mounted, "Stored after");
    await submitName(mounted);
    assert.equal(fieldError(mounted), "account service returned no user");
    assert.equal(mounted.changes.length, afterLoad, "a malformed success cannot update the persisted account record");
    assert.equal(mounted.root.root.findByProps({ className: "field-input account-name-input" }).props.value, "Stored after",
      "the editor remains open on the unpersisted draft instead of claiming it was saved");

    await submitName(mounted);
    assert.equal(patches, 2);
    assert.equal(mounted.changes.at(-1)?.displayName, "Stored after", "the read-back server value is the record the app is asked to persist");
    await mounted.update(mounted.changes.at(-1)!);
    assert.ok(compact(textOf(nodesWithClass(mounted.root.root, "account-hero-name")[0]!)).includes("Stored after"));
    assert.ok(nodesWithClass(mounted.root.root, "account-notice").some((node) => compact(textOf(node)).includes(TEXT.account.saved)));
  } finally {
    await mounted.unmount();
  }
});

test("M02-04 态｜legacy cursor paging stops on a stalled cursor or empty page, and the ledger state never exceeds the 1000-row ceiling", async () => {
  const row = (id: number): AccountLedgerRow => ({ ...ledgerRow(id, -1, "LLM_USAGE", NOW), id });
  const run = async (replies: Array<{ items: AccountLedgerRow[]; nextBeforeId: number | null }>) => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return json(200, replies.shift());
    }) as typeof fetch;
    return { page: await listAccountLedgerAll("ledger-token"), urls };
  };

  try {
    const stalled = await run([
      { items: [row(3)], nextBeforeId: 3 },
      { items: [row(2)], nextBeforeId: 3 },
    ]);
    assert.deepEqual(stalled.page.items.map((item) => item.id), [3, 2]);
    assert.equal(stalled.page.nextBeforeId, null);
    assert.equal(stalled.urls.length, 2, "a server echoing the same cursor cannot spin forever");

    const empty = await run([
      { items: [row(9)], nextBeforeId: 9 },
      { items: [], nextBeforeId: 8 },
    ]);
    assert.deepEqual(empty.page.items.map((item) => item.id), [9]);
    assert.equal(empty.urls.length, 2, "an empty page with a dangling cursor ends the walk");

    const bounded = await run([
      { items: Array.from({ length: 600 }, (_, index) => row(1200 - index)), nextBeforeId: 600 },
      { items: Array.from({ length: 600 }, (_, index) => row(600 - index)), nextBeforeId: null },
    ]);
    assert.equal(MAX_LEDGER_ROWS, 1000);
    assert.equal(bounded.page.items.length, 1000);
    assert.equal(bounded.page.items[0]!.id, 1200);
    assert.equal(bounded.page.items.at(-1)!.id, 201);
    assert.equal(bounded.urls.length, 2, "the walk stops as soon as the bounded history is complete");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
