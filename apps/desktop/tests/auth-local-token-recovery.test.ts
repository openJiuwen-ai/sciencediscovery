// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0.

/**
 * M02-01 本地访问认证与拒绝后的恢复 — 七维补盲。
 *
 * The account token is only proof at the loopback exchange; the issued local
 * credential is what a later load must find. These cases cover the boundary
 * between those two credentials, including late/refused exchanges and URL
 * scrubbing, without replacing any production branch with a test double.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { acquireLocalAccessToken, loadLocalAccessToken } from "../src/local-access-token.js";
import { TOKEN_STORAGE_KEY } from "../src/state/storage.js";

const priorFetch = globalThis.fetch;
const priorLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

afterEach(() => {
  globalThis.fetch = priorFetch;
  if (priorLocalStorage) Object.defineProperty(globalThis, "localStorage", priorLocalStorage);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

function installLocalStorage(initial: Array<[string, string]> = []): Map<string, string> {
  const values = new Map(initial);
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

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("M02-01 正｜local access is exchanged for the same-origin route and trimmed before it is stored", async () => {
  const values = installLocalStorage();
  const calls: Array<{ url: string; method?: string; authorization: string | null; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      authorization: new Headers(init?.headers).get("authorization"),
      body: init?.body,
    });
    return jsonResponse(200, { token: "  issued-local-secret  " });
  }) as typeof fetch;

  const local = await acquireLocalAccessToken("account-access-proof");

  assert.equal(local, "issued-local-secret", "surrounding whitespace is not part of the credential");
  assert.notEqual(local, "account-access-proof", "the account proof is not reused as the machine credential");
  assert.equal(values.get(TOKEN_STORAGE_KEY), "issued-local-secret");
  assert.deepEqual(calls, [{
    url: "/api/bootstrap/local-token",
    method: "POST",
    authorization: "Bearer account-access-proof",
    body: undefined,
  }]);
});

test("M02-01 态｜a refused exchange keeps the old credential usable and a later retry replaces it", async () => {
  const values = installLocalStorage([[TOKEN_STORAGE_KEY, "still-working-local"]]);
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    return attempts === 1 ? jsonResponse(401, { error: "expired account proof" }) : jsonResponse(200, { token: "recovered-local" });
  }) as typeof fetch;

  await assert.rejects(acquireLocalAccessToken("expired-proof"), /did not issue a credential \(401\)/u);
  assert.equal(values.get(TOKEN_STORAGE_KEY), "still-working-local", "a refused recovery must not erase the credential already in use");

  assert.equal(await acquireLocalAccessToken("live-proof"), "recovered-local");
  assert.equal(values.get(TOKEN_STORAGE_KEY), "recovered-local");
  assert.equal(attempts, 2);
});

test("M02-01 边｜an empty, blank or non-string issued credential is refused instead of persisted", async () => {
  const values = installLocalStorage([[TOKEN_STORAGE_KEY, "previous-local"]]);
  const replies = [{ token: "" }, { token: " \t\n " }, { token: 42 }, {}];
  globalThis.fetch = (async () => jsonResponse(200, replies.shift())) as typeof fetch;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    await assert.rejects(acquireLocalAccessToken("account-proof"), /empty credential/u);
    assert.equal(values.get(TOKEN_STORAGE_KEY), "previous-local");
  }
});

test("M02-01 并｜a late failed exchange cannot overwrite the credential a faster success already stored", async () => {
  const values = installLocalStorage([[TOKEN_STORAGE_KEY, "previous-local"]]);
  let releaseSlow!: (response: Response) => void;
  const slow = new Promise<Response>((resolve) => { releaseSlow = resolve; });
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return calls === 1 ? slow : jsonResponse(200, { token: "fresh-local" });
  }) as typeof fetch;

  const lateFailure = acquireLocalAccessToken("same-account-proof");
  assert.equal(await acquireLocalAccessToken("same-account-proof"), "fresh-local");
  assert.equal(values.get(TOKEN_STORAGE_KEY), "fresh-local");
  releaseSlow(jsonResponse(503, { token: "must-not-be-adopted" }));
  await assert.rejects(lateFailure, /\(503\)/u);
  assert.equal(values.get(TOKEN_STORAGE_KEY), "fresh-local", "the late refusal wrote nothing over the successful recovery");
  assert.equal(calls, 2);
});

test("M02-01 故｜a network failure during recovery leaves the stored credential intact and a retry can complete", async () => {
  const values = installLocalStorage([[TOKEN_STORAGE_KEY, "known-good-local"]]);
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) throw new TypeError("fetch failed: offline");
    return jsonResponse(200, { token: "after-reconnect-local" });
  }) as typeof fetch;

  await assert.rejects(acquireLocalAccessToken("account-proof"), /offline/u);
  assert.equal(values.get(TOKEN_STORAGE_KEY), "known-good-local");

  assert.equal(await acquireLocalAccessToken("account-proof"), "after-reconnect-local");
  assert.equal(values.get(TOKEN_STORAGE_KEY), "after-reconnect-local");
  assert.equal(attempts, 2);
});

test("M02-01 权｜loading a fragment credential scrubs only the secret and preserves unrelated URL state", () => {
  const values = installLocalStorage();
  const historyCalls: Array<{ state: unknown; url: string }> = [];
  const previousState = { route: "overview", counter: 3 };
  const token = loadLocalAccessToken(
    { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } },
    { href: "http://127.0.0.1:4310/?account=1&tab=credits#token=one-shot-secret&section=ledger" },
    {
      state: previousState,
      replaceState: (state, _title, url) => { historyCalls.push({ state, url: String(url) }); },
    },
  );

  assert.equal(token, "one-shot-secret");
  assert.equal(values.get(TOKEN_STORAGE_KEY), "one-shot-secret");
  assert.deepEqual(historyCalls, [{ state: previousState, url: "/?account=1&tab=credits#section=ledger" }]);
  assert.ok(!historyCalls[0]!.url.includes("one-shot-secret"), "the credential must leave the address bar");
  assert.ok(!historyCalls[0]!.url.includes(TOKEN_STORAGE_KEY), "the fragment is removed rather than merely renamed");
});

test("M02-01 存｜a blank fragment never erases a previously saved local credential", () => {
  const values = installLocalStorage([[TOKEN_STORAGE_KEY, "persisted-local"]]);
  const rewritten: string[] = [];
  const loaded = loadLocalAccessToken(
    { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } },
    { href: "http://127.0.0.1:4310/?account=1#token=%20%20" },
    { state: null, replaceState: (_state, _title, url) => { rewritten.push(String(url)); } },
  );

  assert.equal(loaded, "persisted-local", "the next visit still finds the stored machine credential");
  assert.equal(values.get(TOKEN_STORAGE_KEY), "persisted-local");
  assert.deepEqual(rewritten, ["/?account=1"], "the empty credential fragment is still removed from history");
});
