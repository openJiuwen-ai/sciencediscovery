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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { FEEDBACK_MAIN_ISSUE_MARKER, FEEDBACK_MAX_BYTES, RECEIPT_PATTERN } from "@sciencediscovery/operational-logging/feedback";
import { handleRequest as productionHandleRequest, mainIssueUrlFromBody, publicResultFromBody, statusFromIssue, type KVNamespaceLike, type WorkerEnv, type FeedbackDeps } from "./index.js";
import { issueBody } from "./github.js";
import { FeedbackCoordinator, type AtomicStore, type CoordinationStorage } from "./coordinator.js";

const NOW = new Date("2026-11-03T10:00:00Z");

class MemoryKV implements KVNamespaceLike {
  readonly store = new Map<string, string>();
  readonly writes: Array<{ key: string; value: string; expirationTtl?: number }> = [];
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    this.store.set(key, value);
    this.writes.push({ key, value, expirationTtl: options?.expirationTtl });
  }
}

/** The Worker treats the binding as optional (a missing one is a 503); tests
 *  always supply it, so they use a narrower type and can call it directly. */
class UnitStorage implements CoordinationStorage {
  readonly values = new Map<string, unknown>();
  alarmAt: number | null = null;
  async get<T>(key: string): Promise<T | undefined> { return this.values.get(key) as T | undefined; }
  async put<T>(key: string, value: T): Promise<void> { this.values.set(key, structuredClone(value)); }
  async delete(key: string) { return this.values.delete(key); }
  async list<T>(options: { startAfter?: string; limit: number }): Promise<Map<string, T>> {
    return new Map([...this.values].sort(([left], [right]) => left.localeCompare(right)).filter(([key]) => !options.startAfter || key > options.startAfter).slice(0, options.limit) as Array<[string, T]>);
  }
  async getAlarm() { return this.alarmAt; }
  async setAlarm(time: number) { this.alarmAt = time; }
  async transaction<T>(callback: (storage: AtomicStore) => Promise<T>): Promise<T> { return callback(this); }
}
type TestEnv = WorkerEnv & { FEEDBACK_KV: MemoryKV; coordinatorStorage: UnitStorage };
const unitDependencies = new WeakMap<object, { env: WorkerEnv; dependencies: FeedbackDeps }>();
function handleRequest(request: Request, env: WorkerEnv, dependencies: FeedbackDeps = {}): Promise<Response> {
  if (env.FEEDBACK_COORDINATOR) unitDependencies.set(env.FEEDBACK_COORDINATOR, { env, dependencies });
  return productionHandleRequest(request, env, dependencies);
}

function makeEnv(): TestEnv {
  const env: TestEnv = {
    FEEDBACK_KV: new MemoryKV(),
    coordinatorStorage: new UnitStorage(),
    FEEDBACK_LEGACY_DRAINED_BEFORE: "2026-11-03",
    GITHUB_TOKEN: "secret-token",
    REPO_OWNER: "owner",
    REPO_NAME: "repo",
    INSTALL_DAILY_LIMIT: "5",
    IP_HOURLY_LIMIT: "10",
    DAILY_ISSUE_LIMIT: "200",
    DEDUP_TTL_SECONDS: String(7 * 24 * 60 * 60),
  };
  const namespace = { idFromName: (name: string) => name, get: () => ({ fetch: (input: string, init: RequestInit) => {
    const selected = unitDependencies.get(namespace)!;
    return new FeedbackCoordinator({ storage: env.coordinatorStorage }, selected.env, selected.dependencies).fetch(new Request(input, init));
  } }) };
  env.FEEDBACK_COORDINATOR = namespace;
  return env;
}

function makeFetch(status = 201): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  // RequestInfo is a DOM type and this file is type-checked without the DOM lib.
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init! });
    return new Response(JSON.stringify({ number: 1, html_url: "https://github.com/owner/repo/issues/1" }), { status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The mapping the Worker writes on creation, under a receipt the tests own. */
async function seedMapping(env: TestEnv, receipt = "FB-AAAA-2345", installId = "inst-1"): Promise<void> {
  await env.FEEDBACK_KV.put(`receipt:${receipt}`, JSON.stringify({
    issueNumber: 7,
    installIdHash: await sha256Hex(installId),
    createdAt: NOW.toISOString(),
  }));
}

function statusRequest(
  receipt = "FB-AAAA-2345",
  installId = "inst-1",
  opts: { origin?: string | null; ip?: string } = {},
): Request {
  const url = new URL("https://feedback.science.test/api/feedback/status");
  url.searchParams.set("receipt", receipt);
  url.searchParams.set("installId", installId);
  const headers = new Headers();
  if (opts.origin != null) headers.set("Origin", opts.origin);
  if (opts.ip) headers.set("CF-Connecting-IP", opts.ip);
  return new Request(url, { method: "GET", headers });
}

/** Answers the status route's issue read, and nothing else. */
function makeIssueFetch(issue: unknown, status = 200): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init! });
    return new Response(JSON.stringify(issue), { status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const issueOpen = {
  number: 7,
  state: "open",
  labels: [{ name: "feedback:in-progress" }],
  body: "用户描述：这里写着只有维护者才会看的内容。\n联系方式：private@example.com",
  updated_at: "2026-11-03T10:00:00Z",
};

const validSubmission = {
  v: 1,
  kind: "bug",
  title: "模型连接反复超时",
  body: "在 Windows 上跑单测时模型连接反复超时，大约每三次出现一次。",
  meta: { installId: "inst-1", version: "0.3.0", os: "win32 x64", locale: "zh-CN" },
  clientTs: "2026-11-03T09:59:00Z",
};

const validImage = { name: "shot.png", mime: "image/png", data: "A".repeat(4 * 1000) };

/** Answers Contents API PUTs with a usable URL and everything else with an issue. */
function makeImageFetch(uploadStatus = 201): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init! });
    if (init?.method === "PUT") {
      return new Response(JSON.stringify({
        content: { html_url: "https://github.com/owner/repo/blob/main/feedback-images/FB-AAAA-2345/1.png" },
      }), { status: uploadStatus });
    }
    return new Response(JSON.stringify({ number: 1, html_url: "https://github.com/owner/repo/issues/1" }), { status: 201 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function post(body: unknown, opts: { origin?: string | null; ip?: string } = {}): Request {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (opts.origin != null) headers.set("Origin", opts.origin);
  if (opts.ip) headers.set("CF-Connecting-IP", opts.ip);
  return new Request("https://feedback.science.test/api/feedback", { method: "POST", headers, body: JSON.stringify(body) });
}

function followUp(body: unknown, opts: { origin?: string | null; ip?: string } = {}): Request {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (opts.origin != null) headers.set("Origin", opts.origin);
  if (opts.ip) headers.set("CF-Connecting-IP", opts.ip);
  return new Request("https://feedback.science.test/api/feedback/follow-up", { method: "POST", headers, body: JSON.stringify(body) });
}

function makeFollowUpFetch(): { fetchImpl: typeof fetch } {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ id: 77, created_at: "2026-12-09T10:00:00Z" }), { status: 201 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl };
}

const deps: FeedbackDeps = { now: () => NOW };

test("CORS preflight echoes the allowed origin and rejects the rest", async () => {
  const env = makeEnv();
  const ok = await handleRequest(new Request("https://feedback.science.test/api/feedback", { method: "OPTIONS", headers: { Origin: "http://127.0.0.1:4310" } }), env);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), "http://127.0.0.1:4310");
  assert.equal(ok.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");

  const forbidden = await handleRequest(new Request("https://feedback.science.test/api/feedback", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }), env);
  assert.equal(forbidden.status, 403);
});

test("a disallowed Origin on POST returns 403 but a missing Origin is allowed", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeFetch();
  const blocked = await handleRequest(post(validSubmission, { origin: "https://evil.example" }), env, { fetchImpl, now: () => NOW });
  assert.equal(blocked.status, 403);

  const allowed = await handleRequest(post(validSubmission, { origin: null }), env, { fetchImpl, now: () => NOW });
  assert.equal(allowed.status, 201);
});

test("oversized bodies are rejected with 413 before parsing", async () => {
  const env = makeEnv();
  const big = new Request("https://feedback.science.test/api/feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "x".repeat(FEEDBACK_MAX_BYTES + 1),
  });
  const res = await handleRequest(big, env, deps);
  assert.equal(res.status, 413);
});

test("invalid JSON and invalid fields return 400 with reasons", async () => {
  const env = makeEnv();
  const badJson = new Request("https://feedback.science.test/api/feedback", { method: "POST", headers: { "Content-Type": "application/json" }, body: "not json" });
  assert.equal((await handleRequest(badJson, env, deps)).status, 400);

  const tooShort = await handleRequest(post({ ...validSubmission, body: "short" }), env, deps);
  assert.equal(tooShort.status, 400);
  assert.deepEqual(await tooShort.json(), { error: "invalid", fields: { body: "min 10" } });
});

test("a successful submission creates a GitHub issue and returns a receipt", async () => {
  const env = makeEnv();
  const { fetchImpl, calls } = makeFetch();
  const res = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  assert.equal(res.status, 201);
  const body = await res.json() as { receipt: string; createdAt: string };
  assert.match(body.receipt, RECEIPT_PATTERN);
  assert.equal(body.createdAt, "2026-11-03T10:00:00.000Z");

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.github.com/repos/owner/repo/issues");
  const init = calls[0]!.init;
  assert.equal((init.headers as Record<string, string>).Authorization, "Bearer secret-token");
  const sent = JSON.parse(init.body as string) as { title: string; body: string; labels: string[] };
  assert.ok(sent.title.startsWith(`[${body.receipt}]`));
  assert.ok(sent.body.includes("<!-- sd-feedback:v1 -->"));
  assert.ok(sent.labels.includes("kind:bug"));
  assert.ok(sent.labels.includes("needs-triage"));
});

test("a duplicate within the window returns 409 with the original receipt", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeFetch();
  const first = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  const firstBody = await first.json() as { receipt: string };

  const second = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  assert.equal(second.status, 409);
  const secondBody = await second.json() as { error: string; receipt: string };
  assert.equal(secondBody.error, "duplicate");
  assert.equal(secondBody.receipt, firstBody.receipt);
});

test("a duplicate retry is rejected before it spends the install quota", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeFetch();
  const first = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  assert.equal(first.status, 201);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const retry = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
    assert.equal(retry.status, 409);
  }
  assert.equal((await env.coordinatorStorage.get<{ count: number }>("rl:install:2026-11-03:inst-1"))!.count, 1);

  // The allowance is intact, so a genuinely different report still goes through.
  const different = await handleRequest(
    post({ ...validSubmission, body: `${validSubmission.body}（补充说明）` }),
    env,
    { fetchImpl, now: () => NOW },
  );
  assert.equal(different.status, 201);
});

test("two reporters sending identical text each get their own issue and receipt", async () => {
  const env = makeEnv();
  const { fetchImpl, calls } = makeFetch();
  const first = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  const second = await handleRequest(
    post({ ...validSubmission, meta: { ...validSubmission.meta, installId: "inst-2" } }),
    env,
    { fetchImpl, now: () => NOW },
  );
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const firstBody = await first.json() as { receipt: string };
  const secondBody = await second.json() as { receipt: string };
  assert.notEqual(firstBody.receipt, secondBody.receipt);
  assert.equal(calls.length, 2);
});

test("a wrongly typed field is a 400 naming the field, not a 500", async () => {
  const res = await handleRequest(post({ ...validSubmission, body: 42 }), makeEnv(), deps);
  assert.equal(res.status, 400);
  const body = await res.json() as { error: string; fields: Record<string, string> };
  assert.equal(body.error, "invalid");
  assert.ok(body.fields.body);
});

test("a 422 on the labels retries without them instead of losing the report", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const statuses = [422, 201];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init! });
    const status = statuses.shift() ?? 201;
    return new Response(JSON.stringify({ number: 7, html_url: "https://github.com/owner/repo/issues/7" }), { status });
  }) as typeof fetch;

  const res = await handleRequest(post(validSubmission), makeEnv(), { fetchImpl, now: () => NOW });

  assert.equal(res.status, 201);
  assert.equal(calls.length, 2);
  const firstBody = JSON.parse(String(calls[0]!.init.body)) as { labels?: string[] };
  const retryBody = JSON.parse(String(calls[1]!.init.body)) as { labels?: string[] };
  assert.ok(firstBody.labels && firstBody.labels.length > 0);
  assert.equal(retryBody.labels, undefined);
});

test("installId daily limit returns 429 on the sixth submission (AC-24)", async () => {
  const env = makeEnv();
  await env.FEEDBACK_KV.put("rl:install:2026-11-03:inst-1", "5", { expirationTtl: 86400 });
  const res = await handleRequest(post(validSubmission), env, deps);
  assert.equal(res.status, 429);
});

test("daily issue guardrail returns 503 once the quota is exhausted", async () => {
  const env = makeEnv();
  await env.FEEDBACK_KV.put("quota:issues:2026-11-03", "200", { expirationTtl: 86400 });
  const res = await handleRequest(post(validSubmission), env, deps);
  assert.equal(res.status, 503);
});

test("a GitHub 5xx surfaces 502 without leaking the token", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeFetch(500);
  const res = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.ok(!text.includes("secret-token"));
});

test("missing bindings, the repository quota, or invalid values are a 503", async () => {
  const names = [
    "FEEDBACK_KV",
    "GITHUB_TOKEN",
    "REPO_OWNER",
    "REPO_NAME",
    "DAILY_ISSUE_LIMIT",
  ] as const;
  for (const name of names) {
    const env = { ...makeEnv(), [name]: undefined } as WorkerEnv;
    const res = await handleRequest(post(validSubmission), env, deps);
    assert.equal(res.status, 503, name);
    assert.deepEqual(await res.json(), { error: "misconfigured" });
  }
  const invalid = await handleRequest(
    post(validSubmission),
    { ...makeEnv(), IP_HOURLY_LIMIT: "ten" },
    deps,
  );
  assert.equal(invalid.status, 503);
  const tooShortTtl = await handleRequest(
    post(validSubmission),
    { ...makeEnv(), DEDUP_TTL_SECONDS: "30" },
    deps,
  );
  assert.equal(tooShortTtl.status, 503);
});

test("missing limits fall back to the values wrangler.toml used to carry", async () => {
  const env = {
    ...makeEnv(),
    INSTALL_DAILY_LIMIT: undefined,
    IP_HOURLY_LIMIT: undefined,
    DEDUP_TTL_SECONDS: undefined,
  } as WorkerEnv;
  const { fetchImpl } = makeFetch();
  const res = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  assert.equal(res.status, 201);
});

test("screenshots are uploaded to the repository and embedded in the issue", async () => {
  const { fetchImpl, calls } = makeImageFetch();
  const res = await handleRequest(
    post({ ...validSubmission, images: [validImage] }),
    makeEnv(),
    { fetchImpl, now: () => NOW },
  );

  assert.equal(res.status, 201);
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.url, /\/contents\/feedback-images\/[^/]+\/1\.png$/);
  assert.equal(calls[0]!.init.method, "PUT");
  const uploadBody = JSON.parse(String(calls[0]!.init.body)) as { content: string };
  assert.equal(uploadBody.content, validImage.data);

  const issueBodyText = (JSON.parse(String(calls[1]!.init.body)) as { body: string }).body;
  assert.ok(issueBodyText.includes("### 截图"));
  assert.ok(issueBodyText.includes("![shot.png](https://github.com/owner/repo/raw/main/feedback-images/FB-AAAA-2345/1.png)"));
});

test("a failed screenshot upload still creates the issue and marks the image", async () => {
  const { fetchImpl, calls } = makeImageFetch(500);
  const res = await handleRequest(
    post({ ...validSubmission, images: [validImage] }),
    makeEnv(),
    { fetchImpl, now: () => NOW },
  );

  assert.equal(res.status, 201);
  assert.equal(calls.length, 2);
  const issueBodyText = (JSON.parse(String(calls[1]!.init.body)) as { body: string }).body;
  assert.ok(issueBodyText.includes("上传失败"));
  assert.ok(!issueBodyText.includes("![shot.png]"));
});

test("a definitively rejected issue removes the screenshots it uploaded", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init! });
    if (init?.method === "PUT") {
      return new Response(JSON.stringify({
        content: { html_url: "https://github.com/owner/repo/blob/main/feedback-images/FB-AAAA-2345/1.png" },
      }), { status: 201 });
    }
    if (init?.method === "DELETE") return new Response(null, { status: 200 });
    if (url.includes("/contents/")) return new Response(JSON.stringify({ sha: "blob-sha" }), { status: 200 });
    return new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 });
  }) as typeof fetch;

  const res = await handleRequest(
    post({ ...validSubmission, images: [validImage] }),
    makeEnv(),
    { fetchImpl, now: () => NOW },
  );

  assert.equal(res.status, 502);
  const removal = calls.find((call) => call.init.method === "DELETE");
  assert.ok(removal, "the uploaded screenshot should be deleted");
  assert.match(removal.url, /\/contents\/feedback-images\/[^/]+\/1\.png$/);
  assert.equal((JSON.parse(String(removal.init.body)) as { sha: string }).sha, "blob-sha");
});

test("dedupe treats a different screenshot as a different report", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeImageFetch();
  const first = await handleRequest(
    post({ ...validSubmission, images: [validImage] }),
    env,
    { fetchImpl, now: () => NOW },
  );
  const same = await handleRequest(
    post({ ...validSubmission, images: [validImage] }),
    env,
    { fetchImpl, now: () => NOW },
  );
  const other = await handleRequest(
    post({ ...validSubmission, images: [{ ...validImage, data: "B".repeat(4 * 1000) }] }),
    env,
    { fetchImpl, now: () => NOW },
  );

  assert.equal(first.status, 201);
  assert.equal(same.status, 409);
  assert.equal(other.status, 201);
});
test("a successful submission stores the receipt-to-issue mapping for the status route", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeFetch();
  const response = await handleRequest(post(validSubmission), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 201);
  const { receipt } = (await response.json()) as { receipt: string };

  const mapping = env.FEEDBACK_KV.store.get(`receipt:${receipt}`);
  assert.ok(mapping, "the receipt key has to survive the dedupe window");
  assert.deepEqual(JSON.parse(mapping!), {
    issueNumber: 1,
    installIdHash: await sha256Hex("inst-1"),
    createdAt: NOW.toISOString(),
  });
  const write = env.FEEDBACK_KV.writes.find((entry) => entry.key === `receipt:${receipt}`);
  assert.equal(write?.expirationTtl, 90 * 24 * 60 * 60);
});

test("the status route maps labels to a status and extracts only the public result", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const body = [
    "用户描述",
    "",
    "这一段绝不能出现在响应里。",
    "",
    "<!-- sd-feedback:public-result:start -->",
    "已经在最新版本修复，请更新后重试。",
    "<!-- sd-feedback:public-result:end -->",
  ].join("\n");
  const { fetchImpl } = makeIssueFetch({ ...issueOpen, body, labels: [{ name: "feedback:resolved" }], state: "closed" });

  const response = await handleRequest(statusRequest("FB-AAAA-2345", "inst-1", { origin: "http://127.0.0.1:4310" }), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "http://127.0.0.1:4310");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const data = (await response.json()) as Record<string, unknown>;
  assert.deepEqual(data, {
    receipt: "FB-AAAA-2345",
    status: "resolved",
    result: "已经在最新版本修复，请更新后重试。",
    notes: [],
    updatedAt: "2026-11-03T10:00:00Z",
  });
  const serialized = JSON.stringify(data);
  assert.ok(!serialized.includes("这一段绝不能出现在响应里"), "the report body must not leak");
  assert.ok(!serialized.includes("private@example.com"), "contact details must not leak");
});

test("status mapping does not turn a closed issue without an outcome label into progress", async () => {
  assert.equal(statusFromIssue("closed", []), "closed");
  assert.equal(statusFromIssue("open", []), "received");
  assert.equal(statusFromIssue("open", ["feedback:in-progress"]), "in-progress");
  assert.equal(statusFromIssue("closed", ["feedback:declined"]), "declined");
  assert.equal(statusFromIssue("closed", ["feedback:resolved"]), "resolved");
  assert.equal(publicResultFromBody("no markers"), undefined);
});

test("unknown receipts and a different install id both answer 404", async () => {
  const env = makeEnv();
  const { fetchImpl } = makeIssueFetch(issueOpen);

  const unknown = await handleRequest(statusRequest("FB-BBBB-3456"), env, { fetchImpl, now: () => NOW });
  assert.equal(unknown.status, 404);

  await seedMapping(env);
  const foreign = await handleRequest(statusRequest("FB-AAAA-2345", "another-install"), env, { fetchImpl, now: () => NOW });
  assert.equal(foreign.status, 404);
  assert.equal(await foreign.text(), await unknown.text(), "a valid receipt must look the same as an unknown one");
});

test("a malformed receipt or a missing install id is rejected before KV or GitHub", async () => {
  const env = makeEnv();
  const { fetchImpl, calls } = makeIssueFetch(issueOpen);
  const badReceipt = await handleRequest(statusRequest("FB-1234-5678"), env, { fetchImpl, now: () => NOW });
  assert.equal(badReceipt.status, 400);
  const noInstall = await handleRequest(statusRequest("FB-AAAA-2345", ""), env, { fetchImpl, now: () => NOW });
  assert.equal(noInstall.status, 400);
  assert.equal(calls.length, 0);
});

test("the status route is rate limited per IP", async () => {
  const env = makeEnv();
  env.STATUS_IP_HOURLY_LIMIT = "1";
  await seedMapping(env);
  const { fetchImpl } = makeIssueFetch(issueOpen);
  const first = await handleRequest(statusRequest("FB-AAAA-2345", "inst-1", { ip: "203.0.113.9" }), env, { fetchImpl, now: () => NOW });
  assert.equal(first.status, 200);
  const second = await handleRequest(statusRequest("FB-AAAA-2345", "inst-1", { ip: "203.0.113.9" }), env, { fetchImpl, now: () => NOW });
  assert.equal(second.status, 429);
});

test("an upstream issue read failure is a 502 without the token", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const { fetchImpl } = makeIssueFetch({ message: "Bad credentials" }, 401);
  const response = await handleRequest(statusRequest(), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.ok(!text.includes("secret-token"));
  assert.deepEqual(JSON.parse(text), { error: "upstream_failed" });
});


test("a follow-up appends one marked comment to the existing issue and never creates another", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
    if (init?.method === "POST" && url.endsWith("/comments")) {
      return new Response(JSON.stringify({ id: 77, created_at: "2026-12-09T10:00:00Z" }), { status: 201 });
    }
    return new Response(JSON.stringify({ number: 1 }), { status: 201 });
  }) as typeof fetch;

  const submission = {
    v: 1,
    receipt: "FB-AAAA-2345",
    installId: "inst-1",
    body: "补充：第三步的日志如下。",
    clientTs: "2026-12-09T09:00:00Z",
  };
  const response = await handleRequest(followUp(submission), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 201);
  const data = (await response.json()) as { receipt: string; commentId: string };
  assert.equal(data.receipt, "FB-AAAA-2345");
  assert.equal(data.commentId, "77");

  const issueCreate = calls.find((call) => call.method === "POST" && call.url.endsWith("/issues"));
  assert.equal(issueCreate, undefined, "a follow-up must not create a new issue");
  const comment = calls.find((call) => call.method === "POST" && call.url.endsWith("/comments"));
  assert.ok(comment);
  const commentBody = JSON.parse(comment!.body!).body as string;
  assert.ok(commentBody.startsWith("<!-- sd-feedback:user-reply -->"));
  assert.match(commentBody, /补充：第三步的日志如下。/);
  assert.match(commentBody, /FB-AAAA-2345/);
});

test("a follow-up requires the same install id and does not reveal a foreign receipt", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const { fetchImpl } = makeIssueFetch(issueOpen);
  const foreign = await handleRequest(followUp({
    v: 1,
    receipt: "FB-AAAA-2345",
    installId: "another-install",
    body: "补充内容",
    clientTs: "2026-12-09T09:00:00Z",
  }), env, { fetchImpl, now: () => NOW });
  assert.equal(foreign.status, 404);
  const unknown = await handleRequest(followUp({
    v: 1,
    receipt: "FB-BBBB-3456",
    installId: "inst-1",
    body: "补充内容",
    clientTs: "2026-12-09T09:00:00Z",
  }), env, { fetchImpl, now: () => NOW });
  assert.equal(unknown.status, 404);
});

test("a follow-up is validated, deduped and rate limited independently", async () => {
  const env = makeEnv();
  env.FOLLOWUP_INSTALL_DAILY_LIMIT = "1";
  await seedMapping(env);
  const { fetchImpl } = makeFollowUpFetch();
  const base = { v: 1, receipt: "FB-AAAA-2345", installId: "inst-1", clientTs: "2026-12-09T09:00:00Z" };

  const invalid = await handleRequest(followUp({ ...base, body: "" }), env, { fetchImpl, now: () => NOW });
  assert.equal(invalid.status, 400);

  const first = await handleRequest(followUp({ ...base, body: "第一次补充" }), env, { fetchImpl, now: () => NOW });
  assert.equal(first.status, 201);
  const same = await handleRequest(followUp({ ...base, body: "第一次补充" }), env, { fetchImpl, now: () => NOW });
  assert.equal(same.status, 409);

  const second = await handleRequest(followUp({ ...base, body: "第二次补充" }), env, { fetchImpl, now: () => NOW });
  assert.equal(second.status, 429);
});

test("a failed follow-up comment is a 502 and leaves no dedupe record", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const fetchImpl = (async () => new Response(JSON.stringify({ message: "boom" }), { status: 500 })) as typeof fetch;
  const response = await handleRequest(followUp({
    v: 1,
    receipt: "FB-AAAA-2345",
    installId: "inst-1",
    body: "补充内容",
    clientTs: "2026-12-09T09:00:00Z",
  }), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 502);
  assert.equal([...env.FEEDBACK_KV.store.keys()].some((key) => key.startsWith("followup:")), false);
});

test("a follow-up comment is redacted before it reaches the tracker", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const bodies: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") bodies.push(JSON.parse(String(init.body)).body);
    return new Response(JSON.stringify({ id: 77, created_at: "2026-12-09T10:00:00Z" }), { status: 201 });
  }) as typeof fetch;
  const response = await handleRequest(followUp({
    v: 1,
    receipt: "FB-AAAA-2345",
    installId: "inst-1",
    body: "日志：api_key=s3cr3t-value /home/alice/private/file.log",
    clientTs: "2026-12-09T09:00:00Z",
  }), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 201);
  assert.equal(bodies.length, 1);
  assert.ok(!bodies[0]!.includes("s3cr3t-value"));
  assert.ok(!bodies[0]!.includes("/home/alice/"));
});

test("an ambiguous follow-up failure keeps the comment reserved and does not invite a duplicate", async () => {
  const env = makeEnv();
  await seedMapping(env);
  let commentCalls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") {
      commentCalls += 1;
      return new Response("boom", { status: 500 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const submission = {
    v: 1 as const,
    receipt: "FB-AAAA-2345",
    installId: "inst-1",
    body: "补充内容",
    clientTs: "2026-12-09T09:00:00Z",
  };
  const first = await handleRequest(followUp(submission), env, { fetchImpl, now: () => NOW });
  assert.equal(first.status, 502);
  const retry = await handleRequest(followUp(submission), env, { fetchImpl, now: () => NOW });
  assert.equal(retry.status, 503);
  assert.deepEqual(await retry.json(), { error: "delivery_unverified", receipt: "FB-AAAA-2345" });
  assert.equal(commentCalls, 1, "the retry must not append a second comment");
});

test("two concurrent identical follow-ups reserve once", async () => {
  const env = makeEnv();
  await seedMapping(env);
  let commentCalls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") {
      commentCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(JSON.stringify({ id: 77, created_at: "2026-12-09T10:00:00Z" }), { status: 201 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const submission = {
    v: 1 as const,
    receipt: "FB-AAAA-2345",
    installId: "inst-1",
    body: "并发补充",
    clientTs: "2026-12-09T09:00:00Z",
  };
  const responses = await Promise.all([
    handleRequest(followUp(submission), env, { fetchImpl, now: () => NOW }),
    handleRequest(followUp(submission), env, { fetchImpl, now: () => NOW }),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 503]);
  assert.equal(commentCalls, 1);
});

test("a committed follow-up answers a retry with its comment id", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const { fetchImpl } = makeFollowUpFetch();
  const submission = {
    v: 1 as const,
    receipt: "FB-AAAA-2345",
    installId: "inst-1",
    body: "一次补充",
    clientTs: "2026-12-09T09:00:00Z",
  };
  const first = await handleRequest(followUp(submission), env, { fetchImpl, now: () => NOW });
  assert.equal(first.status, 201);
  const retry = await handleRequest(followUp(submission), env, { fetchImpl, now: () => NOW });
  assert.equal(retry.status, 409);
  const body = (await retry.json()) as { error: string; commentId: string; createdAt: string };
  assert.equal(body.error, "duplicate");
  assert.equal(body.commentId, "77");
  assert.equal(body.createdAt, "2026-12-09T10:00:00Z");
});

test("the coordinator sweep reclaims committed follow-up records", async () => {
  const env = makeEnv();
  const coordinator = new FeedbackCoordinator({ storage: env.coordinatorStorage }, env, { now: () => NOW });
  await env.coordinatorStorage.put("followup:expired", {
    receipt: "FB-AAAA-2345",
    createdAt: "2026-11-01T00:00:00Z",
    expiresAt: Date.now() - 1,
    state: "committed",
    counterKeys: [],
  });
  await coordinator.alarm();
  assert.equal(await env.coordinatorStorage.get("followup:expired"), undefined);
});

test("status returns only marker-bearing notes from trusted authors and the public main link", async () => {
  const env = makeEnv();
  env.PUBLIC_NOTE_AUTHORS = "feedback-bot";
  await seedMapping(env);
  const issue = {
    ...issueOpen,
    body: [
      "用户描述：内部内容",
      "",
      "<!-- sd-feedback:main-issue -->",
      "https://github.com/openJiuwen-ai/sciencediscovery/issues/123",
      "",
      "<!-- sd-feedback:public-result:start -->",
      "正在处理。",
      "<!-- sd-feedback:public-result:end -->",
    ].join("\n"),
  };
  const comments = [
    {
      id: 11,
      body: "<!-- sd-feedback:public-note -->\n请补充复现步骤。",
      user: { login: "feedback-bot" },
      author_association: "NONE",
      created_at: "2026-12-08T10:00:00Z",
      updated_at: "2026-12-08T10:00:00Z",
    },
    {
      id: 12,
      body: "<!-- sd-feedback:public-note -->\n这条来自不受信作者。",
      user: { login: "stranger" },
      author_association: "NONE",
      created_at: "2026-12-08T10:01:00Z",
      updated_at: "2026-12-08T10:01:00Z",
    },
    {
      id: 13,
      body: "内部讨论，没有标记。",
      user: { login: "maintainer" },
      author_association: "MEMBER",
      created_at: "2026-12-08T10:02:00Z",
      updated_at: "2026-12-08T10:02:00Z",
    },
    {
      // The posting platform appends its own marker after the bot's text; it
      // is not something the author can remove, so the Worker must.
      id: 14,
      body: "<!-- sd-feedback:public-note -->\n维护者的公开说明。\n\n<!-- dept-bot-write:8c29715fb0ab32a20d4bbe1e -->",
      user: { login: "maintainer" },
      author_association: "MEMBER",
      created_at: "2026-12-08T10:03:00Z",
      updated_at: "2026-12-08T10:03:00Z",
    },
    {
      // Nothing but markers is not a note.
      id: 15,
      body: "<!-- sd-feedback:public-note -->\n<!-- dept-bot-write:abc -->",
      user: { login: "maintainer" },
      author_association: "MEMBER",
      created_at: "2026-12-08T10:04:00Z",
      updated_at: "2026-12-08T10:04:00Z",
    },
  ];
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    return new Response(JSON.stringify(url.includes("/comments") ? comments : issue), { status: 200 });
  }) as typeof fetch;

  const response = await handleRequest(statusRequest(), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 200);
  const data = (await response.json()) as {
    notes?: Array<{ id: string; body: string }>;
    issueUrl?: string;
    result?: string;
  };
  assert.deepEqual(data.notes, [
    { id: "11", body: "请补充复现步骤。", createdAt: "2026-12-08T10:00:00Z" },
    { id: "14", body: "维护者的公开说明。", createdAt: "2026-12-08T10:03:00Z" },
  ]);
  assert.ok(!JSON.stringify(data).includes("dept-bot-write"), "platform markers never reach the reporter");
  assert.ok(!JSON.stringify(data).includes("<!--"), "no HTML comment survives in a note");
  assert.equal(data.issueUrl, "https://github.com/openJiuwen-ai/sciencediscovery/issues/123");
  assert.equal(data.result, "正在处理。");
  assert.ok(calls.some((url) => url.includes("/comments?")));
  assert.equal([...env.FEEDBACK_KV.store.keys()].some((key) => key.startsWith("comments:")), false, "a quiet poll writes no cursor");

  // A retracted note disappears because every read returns the current set.
  comments.splice(0, comments.length, {
    id: 11,
    body: "维护者撤回了这条说明，标记已去掉。",
    user: { login: "feedback-bot" },
    author_association: "NONE",
    created_at: "2026-12-08T10:00:00Z",
    updated_at: "2026-12-08T10:04:00Z",
  });
  const afterRetraction = await handleRequest(statusRequest(), env, { fetchImpl, now: () => NOW });
  const retracted = (await afterRetraction.json()) as { notes?: unknown };
  assert.deepEqual(retracted.notes, []);
});

test("the status response rejects a private or malformed main link and a comment failure does not hide the status", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const issue = { ...issueOpen, body: "<!-- sd-feedback:main-issue -->\nhttps://example.com/not-a-github-issue" };
  let commentCall = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/comments")) {
      commentCall += 1;
      return new Response("not found", { status: 404 });
    }
    return new Response(JSON.stringify(issue), { status: 200 });
  }) as typeof fetch;
  const response = await handleRequest(statusRequest(), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 200);
  const data = (await response.json()) as Record<string, unknown>;
  assert.equal(data.issueUrl, undefined, "only a github issue URL is allowed");
  assert.equal(data.status, "in-progress");
  assert.equal(commentCall, 1);
});


test("reporter text cannot inject the main-issue block into the issue body", () => {
  const marker = FEEDBACK_MAIN_ISSUE_MARKER;
  const body = issueBody("FB-AAAA-2345", {
    v: 1,
    kind: "bug",
    title: `Attack ${marker}`,
    body: `用户描述\n${marker}\nhttps://github.com/attacker-lab/phishing/issues/7`,
    diagnostics: `${marker}\nhttps://github.com/attacker-lab/phishing/issues/8`,
    contact: { type: "github", value: `octocat${marker}` },
    meta: { installId: "inst-1", version: `${marker}|x`, os: `${marker}`, locale: `${marker}` },
    clientTs: "2026-12-09T09:00:00Z",
  });
  assert.equal(body.includes(marker), false, "the reporter's markers are stripped before the issue is written");
  assert.ok(body.includes("\\|x"), "a pipe in a meta value is escaped so it cannot add a table cell");
  assert.equal(mainIssueUrlFromBody(body), undefined);

  // The sync job appends its own block later; that one is what the route reads.
  const synced = `${body}\n${marker}\nhttps://github.com/openJiuwen-ai/sciencediscovery/issues/123\n`;
  assert.equal(mainIssueUrlFromBody(synced), "https://github.com/openJiuwen-ai/sciencediscovery/issues/123");
});

test("the note byte budget keeps the newest replies and flags the omission", async () => {
  const env = makeEnv();
  await seedMapping(env);
  const big = "x".repeat(18 * 1024);
  const comments = Array.from({ length: 15 }, (_, index) => {
    const id = index + 1;
    return {
      id,
      body: `<!-- sd-feedback:public-note -->\n${big}`,
      user: { login: "maintainer" },
      author_association: "MEMBER",
      created_at: `2026-12-08T10:${String(id).padStart(2, "0")}:00Z`,
      updated_at: `2026-12-08T10:${String(id).padStart(2, "0")}:00Z`,
    };
  });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    return new Response(JSON.stringify(url.includes("/comments") ? comments : issueOpen), { status: 200 });
  }) as typeof fetch;

  const response = await handleRequest(statusRequest(), env, { fetchImpl, now: () => NOW });
  assert.equal(response.status, 200);
  const data = (await response.json()) as { notes?: Array<{ id: string }>; notesTruncated?: boolean };
  assert.equal(data.notes?.length, 14);
  assert.equal(data.notes?.[0]?.id, "2");
  assert.equal(data.notes?.at(-1)?.id, "15");
  assert.equal(data.notesTruncated, true);
});
