// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare, Response as RuntimeResponse, type Request as RuntimeRequest } from "miniflare";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { repositoryPath } from "../../../test/helpers/repository.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock"] });
const repository = "/repos/owned/feedback";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const report = () => ({
  v: 1, kind: "bug", title: "Feedback delivery evidence", body: "A reproducible report with screenshot evidence.",
  meta: { installId: "owned-feedback-install", version: "st", os: process.platform, locale: "en" },
  clientTs: new Date().toISOString(), images: [{ name: "first.png", mime: "image/png", data: "A".repeat(4000) }],
});

async function feedbackRuntime(context: TestContext) {
  const directory = await mkdtemp(resolve(tmpdir(), "sd-feedback-delivery-"));
  let runtime: Miniflare | undefined;
  context.after(async () => {
    await runtime?.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const uploads: string[] = [];
  const issues: string[] = [];
  const issueAttempts: Array<{ body: string; title: string; labels?: string[]; path: string }> = [];
  const removals: string[] = [];
  const upstreamHeaders: string[] = [];
  const issueStatuses: number[] = [];
  let failedImage: number | undefined;
  let imageLookupStatus = 200;
  let useDownloadUrl = false;
  const bundled = await build({
    stdin: {
      resolveDir: repositoryPath("packages/feedback-worker/src"),
      contents: `
        import worker, { FeedbackCoordinator } from './index.ts';
        export default worker;
        export class FeedbackWithReplyFault extends FeedbackCoordinator {
          constructor(state, env) {
            super(state, env);
            this.dropReply = env.OWNED_DROP_COMMITTED_REPLY === 'yes';
          }
          async fetch(request) {
            const response = await super.fetch(request);
            if (this.dropReply && response.status === 201) {
              throw new Error('Owned coordinator reply interrupted after commit');
            }
            return response;
          }
        }
      `,
    },
    bundle: true, platform: "browser", format: "esm", target: "es2022", write: false, logLevel: "silent",
  });

  async function start(dropCommittedReply = false, bindings: Record<string, string> = {}) {
    await runtime?.dispose();
    runtime = new Miniflare({
      port: 0, modules: true, script: bundled.outputFiles[0]!.text, compatibilityDate: "2026-07-30",
      bindings: {
        GITHUB_TOKEN: "owned-worker-secret", REPO_OWNER: "owned", REPO_NAME: "feedback",
        INSTALL_DAILY_LIMIT: "1", IP_HOURLY_LIMIT: "10", DAILY_ISSUE_LIMIT: "1", DEDUP_TTL_SECONDS: "604800",
        FEEDBACK_LEGACY_DRAINED_BEFORE: "2026-01-01", OWNED_DROP_COMMITTED_REPLY: dropCommittedReply ? "yes" : "no",
        ...bindings,
      },
      kvNamespaces: { FEEDBACK_KV: "owned-feedback-legacy" }, kvPersist: resolve(directory, "kv"),
      durableObjects: { FEEDBACK_COORDINATOR: { className: "FeedbackWithReplyFault", useSQLite: true } },
      durableObjectsPersist: resolve(directory, "durable"),
      outboundService: async (request: RuntimeRequest) => {
        const url = new URL(request.url);
        assert.equal(url.origin, "https://api.github.com");
        upstreamHeaders.push(request.headers.get("authorization") ?? "");
        const repo = "/repos/owned/" + (bindings.REPO_NAME ?? "feedback");
        const isAttachment = url.pathname.startsWith(`${repo}/contents/feedback-images/`);
        if (request.method === "PUT" && isAttachment) {
          uploads.push(url.pathname);
          if (url.pathname.endsWith(`/${failedImage}.png`)) return RuntimeResponse.json({ message: "owned upload refusal" }, { status: 422 });
          const attachment = url.pathname.split("/contents/")[1];
          const location = useDownloadUrl
            ? { download_url: `https://media.owned.invalid/${attachment}` }
            : { html_url: `https://github.com/owned/feedback/blob/main/${attachment}` };
          return RuntimeResponse.json({ content: location }, { status: 201 });
        }
        if (request.method === "GET" && isAttachment) {
          return RuntimeResponse.json({ sha: "owned-image-lookup" }, { status: imageLookupStatus });
        }
        if (request.method === "DELETE" && isAttachment) {
          removals.push(url.pathname);
          assert.equal((await request.json() as { sha: string }).sha, "owned-image-lookup");
          return RuntimeResponse.json({ ok: true });
        }
        assert.equal(request.method, "POST");
        assert.equal(url.pathname, `${repo}/issues`);
        const input = await request.json() as Omit<(typeof issueAttempts)[number], "path">;
        issueAttempts.push({ ...input, path: url.pathname });
        const status = issueStatuses.shift() ?? 201;
        if (status === 201) issues.push(input.body);
        return RuntimeResponse.json({ number: issues.length }, { status });
      },
    });
    await runtime.ready;
  }

  async function request(method: string, input?: string, headers: Record<string, string> = {}) {
    // Miniflare's mapped Workers types lose fetch and KV methods under TS 7.
    const worker = await runtime!.getWorker() as unknown as {
      fetch(input: string, init: RequestInit): Promise<Response>;
    };
    return worker.fetch("https://feedback.owned/api/feedback", {
      method, headers: { "content-type": "application/json", ...headers }, body: input,
    });
  }
  const publicRequest = (method: string, origin: string, input?: ReturnType<typeof report>) => runtime!.ready.then(address =>
    fetch(new URL("/api/feedback", address), {
      method, headers: { origin, "content-type": "application/json" },
      body: input && JSON.stringify(input),
    }));
  const send = (input: ReturnType<typeof report>, headers?: Record<string, string>) => request("POST", JSON.stringify(input), headers);

  return {
    start, send, publicRequest, uploads, issues, issueAttempts, removals, upstreamHeaders, issueStatuses,
    failImage: (position: number) => { failedImage = position; },
    failImageLookup: (status: number) => { imageLookupStatus = status; },
    enableDownloadUrl: () => { useDownloadUrl = true; },
    legacy: async () => await runtime!.getKVNamespace("FEEDBACK_KV") as unknown as {
      put(key: string, value: string): Promise<void>;
      delete(key: string): Promise<void>;
    },
  };
}

test("a pre-cutover KV receipt survives Worker restart without spending the durable issue allowance", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  const key = `dedup:${hash(`${input.meta.installId}\n${input.kind}\n${input.body}\n${hash(input.images[0]!.data)}`)}`;
  await fixture.start();
  await (await fixture.legacy()).put(key, "FB-LEGC-2345");
  await fixture.start();

  const duplicate = await fixture.send(input);
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), { error: "duplicate", receipt: "FB-LEGC-2345" });
  assert.equal(fixture.uploads.length, 0);
  assert.equal(fixture.issues.length, 0);

  const distinct = await fixture.send({ ...input, body: "A distinct report can use the single available allowance." });
  assert.equal(distinct.status, 201, await distinct.clone().text());
  assert.equal(fixture.uploads.length, 1);
  assert.equal(fixture.issues.length, 1);
});

test("losing the coordinator reply after committing returns the original receipt on retry", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  await fixture.start(true);
  const unavailable = await fixture.send(input);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: "unavailable" });
  assert.equal(fixture.uploads.length, 1);
  assert.equal(fixture.issues.length, 1);

  await fixture.start();
  const retry = await fixture.send(input);
  assert.equal(retry.status, 409);
  const duplicate = await retry.json() as { error: string; receipt: string };
  assert.equal(duplicate.error, "duplicate");
  assert.match(duplicate.receipt, /^FB-/);
  assert.ok(fixture.issues[0]!.includes(duplicate.receipt), "the receipt identifies the issue already delivered upstream");
  assert.equal(fixture.uploads.length, 1);
  assert.equal(fixture.issues.length, 1);
});

test("a partially delivered attachment set keeps one durable receipt and exposes the failed image", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  input.images.push({ name: "second.png", mime: "image/png", data: "B".repeat(4000) });
  fixture.failImage(2);
  await fixture.start();

  const created = await fixture.send(input);
  assert.equal(created.status, 201, await created.clone().text());
  const { receipt } = await created.json() as { receipt: string };
  assert.equal(fixture.uploads.length, 2);
  assert.equal(fixture.issues.length, 1);
  assert.match(fixture.issues[0]!, /!\[first\.png\]\(.+\/1\.png\)/);
  assert.match(fixture.issues[0]!, /second\.png（上传失败/);
  assert.doesNotMatch(fixture.issues[0]!, /!\[second\.png\]/);

  await fixture.start();
  const retry = await fixture.send(input);
  assert.equal(retry.status, 409);
  assert.deepEqual(await retry.json(), { error: "duplicate", receipt });
  assert.equal(fixture.uploads.length, 2);
  assert.equal(fixture.issues.length, 1);
});

test("a label refusal retries one issue without labels and leaves one durable receipt and uploaded attachment", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  fixture.issueStatuses.push(422, 201);
  await fixture.start();
  const response = await fixture.send(input);
  assert.equal(response.status, 201, await response.clone().text());
  const { receipt } = await response.json() as { receipt: string };
  assert.equal(fixture.uploads.length, 1);
  assert.equal(fixture.issues.length, 1);
  assert.equal(fixture.issueAttempts.length, 2);
  assert.ok(fixture.issueAttempts[0]!.labels?.length);
  assert.equal(fixture.issueAttempts[1]!.labels, undefined);
  assert.equal(fixture.issueAttempts[1]!.body, fixture.issueAttempts[0]!.body);
  assert.equal(fixture.issueAttempts[1]!.title, fixture.issueAttempts[0]!.title);
  assert.ok(fixture.issues[0]!.includes(receipt));
  assert.ok(fixture.upstreamHeaders.every(header => header === "Bearer owned-worker-secret"));
  await fixture.start();
  const retry = await fixture.send(input);
  assert.equal(retry.status, 409);
  assert.deepEqual(await retry.json(), { error: "duplicate", receipt });
  assert.equal(fixture.issueAttempts.length, 2);
});

test("an explicit upstream timeout remains uncertain after Worker reload without deleting attachments", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  fixture.issueStatuses.push(408);
  await fixture.start();
  const initial = await fixture.send(input);
  assert.equal(initial.status, 502);
  const { receipt } = await initial.json() as { receipt: string };
  assert.match(receipt, /^FB-/);
  assert.equal(fixture.uploads.length, 1);
  assert.deepEqual(fixture.removals, []);
  await fixture.start();
  const retry = await fixture.send(input);
  assert.equal(retry.status, 503);
  assert.equal(retry.headers.get("retry-after"), "5");
  assert.deepEqual(await retry.json(), { error: "delivery_unverified", receipt });
  assert.equal(fixture.issueAttempts.length, 1);
  assert.equal(fixture.uploads.length, 1);
});

test("best-effort screenshot lookup failure after a definitive issue rejection keeps the reservation retryable", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  fixture.issueStatuses.push(400, 201);
  fixture.failImageLookup(403);
  await fixture.start();
  const failed = await fixture.send(input);
  assert.equal(failed.status, 502);
  const first = await failed.json() as { error: string; receipt: string };
  assert.equal(first.error, "upstream_failed");
  assert.deepEqual(fixture.removals, []);
  await fixture.start();
  const corrected = await fixture.send(input);
  assert.equal(corrected.status, 201, await corrected.clone().text());
  const second = await corrected.json() as { receipt: string };
  assert.notEqual(second.receipt, first.receipt);
  assert.equal(fixture.uploads.length, 2);
  assert.equal(fixture.issues.length, 1);
});

test("the Worker keeps different reporter receipts for identical text and schedules the second report independently", async context => {
  const fixture = await feedbackRuntime(context);
  const first = report();
  const second = { ...first, meta: { ...first.meta, installId: "owned-second-reporter" } };
  await fixture.start(false, { DAILY_ISSUE_LIMIT: "2" });
  const responses = await Promise.all([fixture.send(first), fixture.send(second)]);
  assert.deepEqual(responses.map(response => response.status), [201, 201]);
  const receipts = await Promise.all(responses.map(response => response.json() as Promise<{ receipt: string }>));
  assert.notEqual(receipts[0]!.receipt, receipts[1]!.receipt);
  assert.equal(fixture.issues.length, 2);
  const old = await fixture.send(first);
  assert.equal(old.status, 409);
  assert.deepEqual(await old.json(), { error: "duplicate", receipt: receipts[0]!.receipt });
});

test("changing screenshot bytes admits an independent attachment while a title-only edit keeps the original receipt", async context => {
  const fixture = await feedbackRuntime(context);
  const first = report();
  await fixture.start(false, { DAILY_ISSUE_LIMIT: "3", INSTALL_DAILY_LIMIT: "3" });
  const original = await fixture.send(first);
  assert.equal(original.status, 201);
  const { receipt } = await original.json() as { receipt: string };
  const titleChanged = { ...first, title: "An edited but duplicate title" };
  const duplicate = await fixture.send(titleChanged);
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), { error: "duplicate", receipt });
  const attachmentChanged = { ...titleChanged, images: [{ ...first.images[0]!, data: "B".repeat(4000) }] };
  const distinct = await fixture.send(attachmentChanged);
  assert.equal(distinct.status, 201);
  assert.equal(fixture.uploads.length, 2);
  assert.equal(fixture.issues.length, 2);
});

test("an hourly address limit applies across installation IDs while an unrelated address remains eligible", async context => {
  const fixture = await feedbackRuntime(context);
  const base = report();
  await fixture.start(false, { DAILY_ISSUE_LIMIT: "4", IP_HOURLY_LIMIT: "1" });
  const first = { "CF-Connecting-IP": "192.0.2.21", "X-Forwarded-For": "192.0.2.28" };
  const second = { "CF-Connecting-IP": "192.0.2.21", "X-Forwarded-For": "192.0.2.29" };
  const third = { "CF-Connecting-IP": "192.0.2.22" };
  const own = await fixture.send(base, first);
  assert.equal(own.status, 201, await own.clone().text());
  const input = { ...base, meta: { ...base.meta, installId: "owned-other-ip-fixture" } };
  const denied = await fixture.send(input, second);
  assert.equal(denied.status, 429, await denied.clone().text());
  assert.deepEqual(await denied.json(), { error: "rate_limited" });
  const routed = await fixture.send(input, third);
  assert.equal(routed.status, 201, await routed.clone().text());
  assert.equal(fixture.issues.length, 2);
});

test("deploying allowlisted browser origins adds response CORS to the durable receipt without admitting a foreign origin", async context => {
  const fixture = await feedbackRuntime(context);
  const allowed = "https://owned-browser.invalid";
  await fixture.start(false, { ALLOWED_ORIGINS: `  ${allowed} , ` });
  const preflight = await fixture.publicRequest("OPTIONS", allowed);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), allowed);
  const forbidden = await fixture.publicRequest("POST", "https://unlisted.invalid", report());
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get("access-control-allow-origin"), null);
  assert.equal(fixture.issues.length, 0);
  const authorized = await fixture.publicRequest("POST", allowed, report());
  assert.equal(authorized.status, 201, await authorized.clone().text());
  assert.equal(authorized.headers.get("vary"), "Origin");
  assert.equal(authorized.headers.get("access-control-allow-origin"), allowed);
  assert.equal(fixture.issues.length, 1);
});

test("an invalid legacy installation counter refuses without publishing and repair makes the same report eligible", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  const key = `rl:install:${new Date().toISOString().slice(0, 10)}:${input.meta.installId}`;
  await fixture.start();
  const legacy = await fixture.legacy();
  await legacy.put(key, "invalid-legacy-counter");
  const refused = await fixture.send(input);
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: "unavailable" });
  assert.equal(fixture.issueAttempts.length, 0);
  await legacy.delete(key);
  const repaired = await fixture.send(input);
  assert.equal(repaired.status, 201, await repaired.clone().text());
  assert.equal(fixture.issues.length, 1);
});

test("changing the configured repository selects a separate durable allowance and original receipts stay in their repository", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  await fixture.start();
  const first = await fixture.send(input);
  assert.equal(first.status, 201);
  const receipt = (await first.json() as { receipt: string }).receipt;
  await fixture.start(false, { REPO_NAME: "independent" });
  const other = await fixture.send(input);
  assert.equal(other.status, 201);
  assert.notEqual((await other.json() as { receipt: string }).receipt, receipt);
  assert.deepEqual(fixture.issueAttempts.map(entry => entry.path), [repository + "/issues", "/repos/owned/independent/issues"]);
  await fixture.start();
  const original = await fixture.send(input);
  assert.equal(original.status, 409);
  assert.deepEqual(await original.json(), { error: "duplicate", receipt });
});

test("an attachment with only a raw URL renders the verified download in the issue created by a real Worker", async context => {
  const fixture = await feedbackRuntime(context);
  const input = report();
  input.images = [{ name: "measurement.jpeg", mime: "image/jpeg", data: "A".repeat(4000) }];
  fixture.enableDownloadUrl();
  await fixture.start();
  const created = await fixture.send(input);
  assert.equal(created.status, 201, await created.clone().text());
  const receipt = (await created.json() as { receipt: string }).receipt;
  assert.match(fixture.uploads[0]!, /\/1\.jpg$/u);
  assert.ok(fixture.issues[0]!.includes(`![measurement.jpeg](https://media.owned.invalid/feedback-images/${receipt}/1.jpg)`));
  assert.doesNotMatch(fixture.issues[0]!, /上传失败/u);
});
