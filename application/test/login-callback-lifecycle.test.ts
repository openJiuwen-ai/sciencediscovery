// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/**
 * M02-02 华为账号登录、系统浏览器回调与取消 — 本机一次性回调契约补盲。
 * These cases exercise the real loopback HTTP server, not a simulated bridge.
 */

import assert from "node:assert/strict";
import { createTest } from "../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

import { startSignInCallbackServer } from "../src/signin-callback.ts";

type SignInResult = { flowId: string; ticket?: string; error?: string };

function resultUrlOf(callbackUrl: string): string {
  return callbackUrl.replace("/callback/", "/result/");
}

function postResult(callbackUrl: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(resultUrlOf(callbackUrl), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("M02-02 正｜a same-origin browser callback delivers the trimmed ticket and marks the response no-store", async () => {
  const results: SignInResult[] = [];
  let logged: string[] = [];
  const server = await startSignInCallbackServer({ onResult: (result) => results.push(result), log: (line) => logged.push(line) });
  try {
    const origin = new URL(server.callbackUrl).origin;
    const response = await postResult(server.callbackUrl, JSON.stringify({ ticket: "  owned-ticket +/=  " }), {
      origin,
      "sec-fetch-site": "same-origin",
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ok: true });
    assert.deepEqual(results, [{ flowId: server.flowId, ticket: "owned-ticket +/=" }]);
    assert.ok(!logged.join("\n").includes("owned-ticket"), "logs report receipt without copying the credential");
  } finally {
    server.stop();
  }
});

test("M02-02 边｜malformed JSON is rejected without settling the flow, and a corrected ticket can still complete", async () => {
  const results: SignInResult[] = [];
  const server = await startSignInCallbackServer({ onResult: (result) => results.push(result) });
  try {
    const malformed = await postResult(server.callbackUrl, '{"ticket":');
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { ok: false, error: "invalid_json" });
    assert.deepEqual(results, []);

    const corrected = await postResult(server.callbackUrl, JSON.stringify({ ticket: "ticket-after-malformed" }));
    assert.equal(corrected.status, 200);
    assert.deepEqual(results, [{ flowId: server.flowId, ticket: "ticket-after-malformed" }]);
  } finally {
    server.stop();
  }
});

test("M02-02 边｜an oversized callback body is refused without settling, and the same flow still accepts a valid retry", async () => {
  const results: SignInResult[] = [];
  const server = await startSignInCallbackServer({ onResult: (result) => results.push(result) });
  try {
    const oversized = JSON.stringify({ ticket: "x".repeat(20 * 1024) });
    let status: number | undefined;
    let transportError: unknown;
    try {
      const response = await postResult(server.callbackUrl, oversized);
      status = response.status;
    } catch (error) {
      transportError = error;
    }
    assert.ok(status === undefined || status === 400, `oversized input must not be accepted, got ${String(status)}`);
    if (transportError !== undefined) assert.match(String(transportError), /fetch failed|socket|closed/iu);
    assert.deepEqual(results, [], "an over-limit body never reaches onResult");

    const retry = await postResult(server.callbackUrl, JSON.stringify({ ticket: "ticket-after-oversized" }));
    assert.equal(retry.status, 200);
    assert.deepEqual(results, [{ flowId: server.flowId, ticket: "ticket-after-oversized" }]);
  } finally {
    server.stop();
  }
});

test("M02-02 并｜two concurrent valid posts produce exactly one winner and one delivered ticket", async () => {
  const results: SignInResult[] = [];
  const server = await startSignInCallbackServer({ onResult: (result) => results.push(result) });
  try {
    const settled = await Promise.allSettled([
      postResult(server.callbackUrl, JSON.stringify({ ticket: "concurrent-first" })),
      postResult(server.callbackUrl, JSON.stringify({ ticket: "concurrent-second" })),
    ]);
    const statuses = settled.flatMap((item) => item.status === "fulfilled" ? [item.value.status] : []);
    assert.equal(statuses.filter((status) => status === 200).length, 1, `exactly one post may win, got ${statuses.join(",")}`);
    for (const status of statuses.filter((status) => status !== 200)) assert.equal(status, 409);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.flowId, server.flowId, "the winner is bound to the callback nonce it arrived on");
    assert.ok(["concurrent-first", "concurrent-second"].includes(results[0]?.ticket ?? ""));
  } finally {
    server.stop();
  }
});

test("M02-02 故｜a callback that never arrives times out by itself and releases the loopback port", async () => {
  const results: SignInResult[] = [];
  const lines: string[] = [];
  const server = await startSignInCallbackServer({
    onResult: (result) => results.push(result),
    log: (line) => lines.push(line),
    timeoutMs: 40,
  });
  const callbackUrl = server.callbackUrl;
  await pause(180);
  assert.deepEqual(results, [], "timeout is not a ticket or an authentication error from the account service");
  assert.ok(lines.includes("sign-in callback timed out"));
  await assert.rejects(fetch(callbackUrl), /fetch failed|ECONNREFUSED|socket/iu);
});

test("M02-02 权｜a cross-origin post is refused without poisoning the flow, and the genuine callback then succeeds", async () => {
  const results: SignInResult[] = [];
  const server = await startSignInCallbackServer({ onResult: (result) => results.push(result) });
  try {
    const forged = await postResult(server.callbackUrl, JSON.stringify({ ticket: "attacker-ticket" }), {
      origin: "https://attacker.example",
    });
    assert.equal(forged.status, 403);
    assert.deepEqual(await forged.json(), { ok: false, error: "cross_origin" });
    assert.deepEqual(results, [], "the rejected request cannot consume the single-use server");

    const genuine = await postResult(server.callbackUrl, JSON.stringify({ ticket: "owned-after-refusal" }));
    assert.equal(genuine.status, 200);
    assert.deepEqual(results, [{ flowId: server.flowId, ticket: "owned-after-refusal" }]);
  } finally {
    server.stop();
  }
});

test("M02-02 存｜each sign-in gets a fresh nonce and the callback page forbids caching or leaking its fragment", async () => {
  const first = await startSignInCallbackServer({ onResult: () => {} });
  const second = await startSignInCallbackServer({ onResult: () => {} });
  try {
    assert.notEqual(first.callbackUrl, second.callbackUrl);
    assert.notEqual(first.flowId, second.flowId);
    assert.notEqual(first.callbackUrl.split("/").pop(), second.callbackUrl.split("/").pop());
    assert.ok(first.callbackUrl.endsWith("/callback/" + first.flowId), "the opaque flow id is the per-flow callback nonce");
    assert.ok(second.callbackUrl.endsWith("/callback/" + second.flowId));
    const page = await fetch(first.callbackUrl);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/u);
    assert.match(csp, /connect-src 'self'/u);
    const html = await page.text();
    assert.match(html, /history\.replaceState/u, "the browser page removes the ticket-bearing fragment after reading it");
    assert.match(html, /fetch\(endpoint/u, "the served page posts the fragment result only to its own per-flow endpoint");
  } finally {
    first.stop();
    second.stop();
  }
});
