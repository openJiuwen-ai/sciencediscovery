// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { Miniflare, Response as RuntimeResponse, type Request as RuntimeRequest } from "miniflare";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { repositoryPath } from "../../../test/helpers/repository.js";

const { test } = createTest(import.meta.url, { tags: ["category:st", "os:linux", "os:windows", "arch:amd64", "arch:arm64", "model:mock"] });
const pause = (milliseconds: number) => new Promise(done => setTimeout(done, milliseconds));
async function until(accepts: () => boolean, message: string) {
  const deadline = Date.now() + 15_000;
  while (!accepts()) { if (Date.now() >= deadline) throw new Error(message); await pause(10); }
}
function gate() { let release!: () => void; const waiting = new Promise<void>(done => { release = done; }); return { waiting, release }; }
const submission = (body = "Actual concurrent feedback report with a retained receipt") => ({
  v: 1, kind: "bug", title: "Owned Worker concurrency", body,
  meta: { installId: "owned-install", version: "st", os: process.platform, locale: "en" },
  clientTs: new Date().toISOString(), images: [{ name: "one.png", mime: "image/png", data: "A".repeat(4000) }],
});

test("R2-PKG-003 independent real Workers share durable duplicate and quota reservations across runtime reload", { timeout: 180_000 }, async context => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-feedback-worker-st-"));
  let release = gate(), issues = 0, uploads = 0, issueStatus = 201, createdIssues = 0, dropIssueResponse = false;
  const liveImages = new Set<string>();
  const observed: Array<{ method: string; path: string; body: unknown }> = [];
  const github = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    observed.push({ method: request.method!, path: request.url!, body });
    response.setHeader("content-type", "application/json");
    if (request.method === "PUT") { uploads++; liveImages.add(request.url!); response.writeHead(201); response.end(JSON.stringify({ content: { html_url: "https://owned.invalid/image.png" } })); return; }
    if (request.method === "POST" && request.url?.endsWith("/issues")) {
      issues++; await release.waiting;
      if (issueStatus === 201) createdIssues++;
      if (dropIssueResponse) {
        // A dropped upstream response represents an ambiguous delivery. Close
        // only this request's socket and tell the client not to reuse it; the
        // test then exercises the same unknown-outcome state without leaking
        // a half-closed keep-alive connection into later runtime reloads.
        response.writeHead(201, { connection: "close" });
        response.flushHeaders();
        response.destroy();
        return;
      }
      response.writeHead(issueStatus);
      response.end(JSON.stringify({ number: issues, html_url: `https://owned.invalid/issues/${issues}` })); return;
    }
    if (request.method === "GET") { response.end('{"sha":"owned-image-sha"}'); return; }
    if (request.method === "DELETE") liveImages.delete(request.url!);
    response.end('{}');
  });
  await new Promise<void>(done => github.listen(0, "127.0.0.1", done));
  const githubOrigin = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
  let runtime: Miniflare | undefined;
  context.after(async () => { release.release(); await runtime?.dispose(); github.closeAllConnections(); await new Promise<void>(done => github.close(() => done())); await rm(root, { recursive: true, force: true }); });
  const bundled = (await build({ entryPoints: [repositoryPath("packages/feedback-worker/src/index.ts")], bundle: true, platform: "browser", format: "esm", target: "es2022", write: false, logLevel: "silent" })).outputFiles[0]!.text;
  // Read-only native storage observation; every submission still runs the
  // production class's constructor and fetch without an intercepted decision.
  const inspected = (await build({ stdin: { resolveDir: repositoryPath("packages/feedback-worker/src"), contents: `
    import worker,{FeedbackCoordinator} from './index.ts'; export default worker;
    export class OwnedFeedbackCoordinator extends FeedbackCoordinator {
      constructor(state,env){super(state,env);this.nativeState=state}
      async alarm(){await this.nativeState.storage.put('owned:alarm-runs',(await this.nativeState.storage.get('owned:alarm-runs')||0)+1);return super.alarm()}
      async fetch(request){
        const path=new URL(request.url).pathname;
        if(path==='/owned-ledger')return Response.json(Object.fromEntries(await this.nativeState.storage.list()));
        if(path==='/owned-expire-and-seed'){
          const values=await this.nativeState.storage.list();const completed=[...values.values()].find(value=>value&&value.state==='committed');
          if(!completed)throw new Error('Owned completed fixture missing');
          const expiresAt=Date.now()-1000;
          for(const [key,value]of values)if(value&&typeof value==='object'&&typeof value.expiresAt==='number')await this.nativeState.storage.put(key,{...value,expiresAt});
          for(let index=0;index<300;index++)await this.nativeState.storage.put('rl:owned-gc-'+String(index).padStart(3,'0'),{count:0,unresolvedCount:0,expiresAt});
          await this.nativeState.storage.setAlarm(Date.now()+25);return Response.json({seeded:300});
        }
        return super.fetch(request)
      }
    }` }, bundle: true, platform: "browser", format: "esm", target: "es2022", write: false, logLevel: "silent" })).outputFiles[0]!.text;
  async function start(directory: string, dailyLimit: string, overrides: Record<string, string> = {}, coordinator = true) {
    const bindings = { GITHUB_TOKEN: "owned-worker-secret", REPO_OWNER: "owned", REPO_NAME: "feedback", INSTALL_DAILY_LIMIT: "2", IP_HOURLY_LIMIT: "10", DAILY_ISSUE_LIMIT: dailyLimit, DEDUP_TTL_SECONDS: "604800", FEEDBACK_LEGACY_DRAINED_BEFORE: "2026-01-01", ...overrides };
    runtime = new Miniflare({
      port: 0, kvPersist: resolve(root, directory, "kv"), durableObjectsPersist: resolve(root, directory, "do"),
      workers: ["coordinator", "public-a", "public-b"].map(name => ({ name, modules: true, script: name === "coordinator" ? inspected : bundled, compatibilityDate: "2026-07-30", bindings, kvNamespaces: { FEEDBACK_KV: "owned-feedback-shared-kv" },
        durableObjects: coordinator ? { FEEDBACK_COORDINATOR: { className: "OwnedFeedbackCoordinator", scriptName: "coordinator", useSQLite: true } } : undefined,
        outboundService: async (request: RuntimeRequest) => {
          const target = new URL(request.url); assert.equal(target.origin, "https://api.github.com");
          const actual = await fetch(githubOrigin + target.pathname, { method: request.method, headers: Object.fromEntries(request.headers), body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer() });
          return new RuntimeResponse(await actual.arrayBuffer(), { status: actual.status, headers: actual.headers });
        },
      })),
    });
    await runtime.ready;
    return runtime;
  }
  const send = async (worker: string, report?: ReturnType<typeof submission>) => {
    const selected = await runtime!.getWorker(worker) as unknown as { fetch(input: string, init: RequestInit): Promise<Response> };
    return selected.fetch("https://feedback.owned/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "192.0.2.73" },
      ...(report === undefined ? {} : { body: JSON.stringify(report) }),
    });
  };
  const problems: string[] = [];
  const day = new Date().toISOString().slice(0, 10), quotaKey = `quota:issues:${day}`;
  const inspect = async () => {
    const namespace = await runtime!.getDurableObjectNamespace("FEEDBACK_COORDINATOR", "public-a") as unknown as { getByName(name: string): { fetch(url: string): Promise<Response> } };
    const state = await (await namespace.getByName("owned/feedback").fetch("https://owned/owned-ledger")).json() as Record<string, { count?: number; state?: string; receipt?: string; unresolvedCount?: number }>;
    assert.ok(!JSON.stringify(state).includes("192.0.2.73")); assert.ok(!JSON.stringify(state).includes("owned-worker-secret"));
    return state;
  };
  await start("duplicate", "20");
  const report = submission(), first = send("public-a", report);
  await until(() => issues === 1, "first actual upstream issue request");
  let secondSettled = false;
  const second = send("public-b", report).then(value => { secondSettled = true; return value; });
  await until(() => secondSettled || issues >= 2, "concurrent duplicate reaches the shared decision");
  release.release();
  const responses = await Promise.all([first, second]), receipts = await Promise.all(responses.map(value => value.json() as Promise<{ receipt?: string }>));
  if (issues !== 1 || uploads !== 1) problems.push(`duplicate produced ${issues} issues/${uploads} attachments instead of 1/1`);
  assert.equal(responses[0]!.status, 201);
  let state = await inspect(); assert.equal(state[quotaKey]!.count, createdIssues);
  assert.equal(state[`rl:install:${day}:owned-install`]!.count, 1);
  assert.ok(Object.values(state).some(value => value.state === "committed" && value.receipt === receipts[0]!.receipt));
  await runtime!.dispose(); await start("duplicate", "20");
  const retry = await send("public-b", report), retryBody = await retry.json() as { receipt?: string };
  assert.equal(retry.status, 409);
  if (retryBody.receipt !== receipts[0]!.receipt) problems.push("duplicate race persisted a receipt different from the first created report");
  const nextReport = submission("A second distinct report must retain the install allowance");
  release = gate(); release.release();
  if ((await send("public-a", nextReport)).status !== 201) problems.push("duplicate race spent the install allowance twice");
  assert.equal((await send("public-b", submission("Third distinct report exceeds the real install allowance"))).status, 429);
  state = await inspect(); assert.equal(state[quotaKey]!.count, createdIssues); assert.equal(createdIssues, 2);
  await runtime!.dispose();
  issues = 0; uploads = 0; createdIssues = 0; liveImages.clear(); release = gate();
  await start("quota", "1");
  const quotaFirst = send("public-a", submission("Only remaining shared quota is reserved before upstream I/O"));
  await until(() => issues === 1, "reserved shared quota enters actual upstream");
  let quotaSecondSettled = false;
  const quotaSecond = send("public-b", submission("Another distinct report cannot pass the shared last slot")).then(value => { quotaSecondSettled = true; return value; });
  await until(() => quotaSecondSettled || issues >= 2, "shared quota concurrent decision"); release.release();
  const quotaResponses = await Promise.all([quotaFirst, quotaSecond]);
  if (issues !== 1 || uploads !== 1) problems.push(`shared quota produced ${issues} issues/${uploads} attachments instead of 1/1`);
  if (quotaResponses.filter(value => value.status === 201).length !== 1) problems.push("shared quota admitted more than one success");
  await runtime!.dispose(); await start("quota", "1");
  const beyondQuota = submission("Reloaded quota still refuses any further distinct report"); beyondQuota.meta.installId = "other-install";
  assert.equal((await send("public-a", beyondQuota)).status, 503);
  assert.equal((await inspect())[quotaKey]!.count, createdIssues); assert.equal(createdIssues, 1);

  await runtime!.dispose(); issues = 0; uploads = 0; createdIssues = 0; liveImages.clear();
  release = gate(); release.release(); dropIssueResponse = true;
  await start("uncertain", "1");
  const uncertainReport = submission("Issue commits but its HTTP response is lost before the Worker observes it");
  const uncertain = await send("public-a", uncertainReport), uncertainBody = await uncertain.json() as { receipt: string };
  assert.equal(uncertain.status, 502); assert.equal(createdIssues, 1); assert.equal(liveImages.size, 1);
  assert.ok(!JSON.stringify(uncertainBody).includes("owned-worker-secret"));
  await runtime!.dispose(); dropIssueResponse = false; await start("uncertain", "1");
  const uncertainRetry = await send("public-b", uncertainReport), uncertainRetryBody = await uncertainRetry.json() as { receipt: string; error: string };
  assert.equal(uncertainRetry.status, 503); assert.equal(uncertainRetryBody.receipt, uncertainBody.receipt); assert.equal(uncertainRetryBody.error, "delivery_unverified");
  assert.equal(issues, 1); assert.equal(uploads, 1);
  const afterUncertain = submission("Unverified delivery continues to reserve the last shared quota slot"); afterUncertain.meta.installId = "another-install";
  assert.equal((await send("public-a", afterUncertain)).status, 503);
  state = await inspect(); assert.equal(state[quotaKey]!.count, createdIssues);
  assert.ok(Object.values(state).some(value => value.state === "unverified" && value.receipt === uncertainBody.receipt));

  await runtime!.dispose(); issues = 0; uploads = 0; createdIssues = 0; liveImages.clear(); issueStatus = 401;
  await start("rejected", "1");
  const rejectedReport = submission("A definitive GitHub rejection releases the exact failed reservation");
  assert.equal((await send("public-a", rejectedReport)).status, 502); assert.equal(createdIssues, 0); assert.equal(liveImages.size, 0);
  assert.equal((await inspect())[quotaKey]!.count, 0);
  issueStatus = 201;
  assert.equal((await send("public-b", rejectedReport)).status, 201); assert.equal(createdIssues, 1); assert.equal(liveImages.size, 1);
  assert.equal((await inspect())[quotaKey]!.count, createdIssues);

  // These are real completed, response-lost, and still-running deliveries.
  // Only owned persisted deadlines are moved into the past; production TTLs
  // and the runtime clock stay unchanged. Extra expired metadata forces pages.
  await runtime!.dispose(); issues = 0; uploads = 0; createdIssues = 0; liveImages.clear();
  await start("garbage-collection", "20");
  release = gate(); release.release();
  const completedReport = submission("Completed delivery metadata may expire without replaying its issue"); completedReport.meta.installId = "gc-completed-install";
  const completedResponse = await send("public-a", completedReport), completedReceipt = (await completedResponse.json() as { receipt: string }).receipt; assert.equal(completedResponse.status, 201);
  dropIssueResponse = true;
  const gcUnknownReport = submission("Unknown delivery and its expired quota reservation must survive garbage collection"); gcUnknownReport.meta.installId = "gc-unverified-install";
  const unknownResponse = await send("public-b", gcUnknownReport), unknownReceipt = (await unknownResponse.json() as { receipt: string }).receipt; assert.equal(unknownResponse.status, 502);
  dropIssueResponse = false; release = gate();
  const pendingReport = submission("A real upstream request remains pending while expired metadata is collected"); pendingReport.meta.installId = "gc-pending-install";
  const pendingResponse = send("public-a", pendingReport); void pendingResponse.catch(() => undefined);
  await until(() => issues === 3, "pending delivery reaches the actual held upstream");
  const beforeCollection = await inspect(), pendingReceipt = Object.values(beforeCollection).find(value => value.state === "pending")!.receipt!;
  assert.equal(beforeCollection[quotaKey]!.unresolvedCount, 2);
  const nativeNamespace = await runtime!.getDurableObjectNamespace("FEEDBACK_COORDINATOR", "public-a") as unknown as { getByName(name: string): { fetch(url: string): Promise<Response> } };
  assert.equal((await nativeNamespace.getByName("owned/feedback").fetch("https://owned/owned-expire-and-seed")).status, 200);
  let collected = await inspect();
  const collectionDeadline = Date.now() + 15_000;
  while (!(collected["owned:alarm-runs"] as unknown as number) || !collected["gc:sweep"]) {
    assert.ok(Date.now() < collectionDeadline, "the first bounded native alarm page runs"); await pause(10); collected = await inspect();
  }
  assert.equal(collected[`rl:install:${day}:gc-completed-install`], undefined, "expired fully settled counters are removed");
  assert.ok(Object.values(collected).some(value => value.receipt === unknownReceipt && value.state === "unverified"));
  assert.ok(Object.values(collected).some(value => value.receipt === pendingReceipt && value.state === "pending"));
  assert.equal(collected[quotaKey]!.count, 3); assert.equal(collected[quotaKey]!.unresolvedCount, 2);
  assert.equal(collected[`rl:install:${day}:gc-pending-install`]!.unresolvedCount, 1);
  assert.equal(collected[`rl:install:${day}:gc-unverified-install`]!.unresolvedCount, 1);
  assert.equal((await send("public-b", gcUnknownReport)).status, 503); assert.equal(issues, 3);
  // Settle a record whose key the first page already visited, while later
  // pages still own the cursor. Its cleanup notification must survive them.
  release.release(); assert.equal((await pendingResponse).status, 201);
  const settledDeadline = Date.now() + 15_000;
  do { await pause(30); collected = await inspect(); assert.ok(Date.now() < settledDeadline, "resolved pending receipt becomes eligible for native cleanup"); }
  while (Object.keys(collected).some(key => key.startsWith("rl:owned-gc-")) || collected["gc:sweep"] || Object.values(collected).some(value => value.receipt === pendingReceipt || value.receipt === completedReceipt));
  assert.ok((collected["owned:alarm-runs"] as unknown as number) >= 4, "bounded pages plus a persisted notification revisit a delivery that settled behind the cursor");
  assert.equal(collected[quotaKey]!.unresolvedCount, 1); assert.equal(collected[quotaKey]!.count, createdIssues); assert.equal(createdIssues, 3);
  await runtime!.dispose(); await start("garbage-collection", "20");
  collected = await inspect(); assert.equal(collected[quotaKey]!.unresolvedCount, 1);
  assert.ok(Object.values(collected).some(value => value.receipt === unknownReceipt && value.state === "unverified"));
  assert.equal((await send("public-b", gcUnknownReport)).status, 503); assert.equal(issues, 3);

  await runtime!.dispose(); const beforeControls = observed.length;
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  // Both guards run before body parsing. A bodyless POST lets Miniflare
  // return the rejection without cancelling an in-progress upload.
  await start("cutover", "1", { FEEDBACK_LEGACY_DRAINED_BEFORE: tomorrow });
  const cutover = await send("public-a");
  assert.equal(cutover.status, 503);
  assert.equal(cutover.headers.get("Retry-After"), "3600");
  assert.deepEqual(await cutover.json(), { error: "unavailable" });
  assert.equal(observed.length, beforeControls, "cutover rejects the write before reaching the upstream service");
  await runtime!.dispose(); await start("missing-binding", "1", {}, false);
  const missingBinding = await send("public-a");
  assert.equal(missingBinding.status, 503);
  assert.deepEqual(await missingBinding.json(), { error: "misconfigured" });
  assert.equal(observed.length, beforeControls, "a missing coordinator never enables uncoordinated GitHub delivery");
  await runtime!.dispose(); await start("legacy-quota", "1");
  const legacy = await runtime!.getKVNamespace("FEEDBACK_KV", "public-a") as unknown as { put(key: string, value: string): Promise<void> };
  await legacy.put(quotaKey, "1");
  assert.equal((await send("public-b", submission("A legacy quota value cannot reset at coordinator cutover"))).status, 503);
  assert.equal(observed.length, beforeControls);
  assert.ok(observed.every(value => value.path.startsWith("/repos/owned/feedback/")));
  assert.deepEqual(problems, []);
});
