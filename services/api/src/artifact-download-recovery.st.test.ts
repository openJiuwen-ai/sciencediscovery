// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { dirname } from "node:path";
import { proxyFetch } from "@sciencediscovery/data-source";
import type { ArtifactCandidate, ArtifactJob, ScientificArtifact } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { seedInterruptedDownload } from "./download.fixture.js";
import { apiFixture, ownedHttp } from "./http.fixture.js";
import { waitFor } from "./native-artifact.fixture.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "swarm:required", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});

const pdf = Buffer.from(`%PDF-1.4\n${"Owned numerical measurement\n".repeat(150)}`);
const digest = (value: Buffer) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
type Call = { path: string; offset: number; sourceHost: string };

function payload(response: ServerResponse, bytes: Buffer = pdf, offset = 0) {
  response.writeHead(offset === 0 ? 200 : 206, {
    "content-type": "application/pdf",
    "content-length": bytes.length - offset,
    ...(offset ? { "content-range": `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}),
  });
  response.end(bytes.subarray(offset));
}

async function setup(t: Parameters<typeof apiFixture>[0], react: (call: Call, response: ServerResponse) => void,
  options: { bytes?: Buffer; existing?: number; candidate?: Partial<ArtifactCandidate>; beforeStart?: (seed: Awaited<ReturnType<typeof seedInterruptedDownload>>) => Promise<void> } = {}) {
  const calls: Call[] = [];
  const source = await ownedHttp((request, response) => {
    const call = {
      path: request.url ?? "/",
      offset: Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0),
      sourceHost: String(request.headers["x-owned-source-host"] ?? ""),
    };
    calls.push(call);
    react(call, response);
  });
  t.after(source.close);
  const api = await apiFixture(t, {}, { connectorFetch: (input, init) => {
    const original = new URL(input instanceof Request ? input.url : input);
    const destination = new URL(original.pathname + original.search, source.url);
    const headers = new Headers(init?.headers);
    headers.set("x-owned-source-host", original.hostname);
    return proxyFetch(destination, { ...init, headers });
  } });
  await api.stop();
  const seed = await seedInterruptedDownload(api.root, options.bytes ?? pdf, "running", options.existing ?? 0, options.candidate);
  await options.beforeStart?.(seed);
  await api.start();
  const session = `/api/sessions/${seed.session.id}`;
  const path = `${session}/mcp/artifact-jobs/${seed.job.id}`;
  const job = async () => {
    const response = await api.request(path);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as ArtifactJob;
  };
  const terminal = () => waitFor(job, current => ["completed", "failed", "cancelled"].includes(current.state));
  const artifacts = async () => await (await api.request(`${session}/artifacts`)).json() as ScientificArtifact[];
  return { api, calls, seed, path, job, terminal, artifacts };
}

test("a resumed authorized download keeps its byte range over a relative redirect and publishes one verified artifact", async t => {
  const f = await setup(t, (call, response) => {
    if (call.path === "/owned-recovery.pdf") response.writeHead(302, { location: "/final-copy.pdf?revision=2" }).end();
    else payload(response, pdf, call.offset);
  }, { existing: 128 });
  const end = await f.terminal();
  assert.equal(end.state, "completed", end.error?.message ?? "The resumed job did not complete");
  assert.equal(end.actualChecksum, digest(pdf));
  assert.deepEqual(f.calls, ["/owned-recovery.pdf", "/final-copy.pdf?revision=2"].map(path => ({
    path, offset: 128, sourceHost: "eutils.ncbi.nlm.nih.gov",
  })));
  assert.deepEqual(await readFile(f.seed.final), pdf);
  assert.equal((await f.artifacts()).length, 1);
});

test("an upstream range refusal discards the partial staging bytes and retries the full download in the same job", async t => {
  const f = await setup(t, (call, response) => {
    if (call.offset) response.writeHead(416, { "content-range": `bytes */${pdf.length}` }).end();
    else payload(response);
  }, { existing: 123 });
  const end = await f.terminal();
  assert.equal(end.state, "completed", end.error?.message ?? "The full download did not complete");
  assert.deepEqual(f.calls.map(call => call.offset), [123, 0]);
  assert.equal(end.progress.bytesDownloaded, pdf.byteLength);
  assert.deepEqual(await readFile(f.seed.final), pdf);
  await assert.rejects(access(f.seed.staging), { code: "ENOENT" });
});

test("an expired persisted download fails before opening an upstream connection and keeps the artifact catalog empty", async t => {
  const f = await setup(t, (_call, response) => payload(response), {
    candidate: { expiresAt: "2001-01-01T00:00:00.000Z" }, existing: 257,
  });
  const end = await f.terminal();
  assert.equal(end.state, "failed");
  assert.equal(end.error?.code, "NOT_FOUND");
  assert.match(end.error?.message ?? "", /URL has expired/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.artifacts(), []);
  await assert.rejects(access(f.seed.final), { code: "ENOENT" });
});

test("a redirect without a Location ends at the original provider and records a persistent retryable failure", async t => {
  const f = await setup(t, (_call, response) => response.writeHead(302).end());
  const end = await f.terminal();
  assert.equal(end.state, "failed");
  assert.match(end.error?.message ?? "", /redirect 302 has no Location/);
  assert.equal(f.calls.length, f.seed.job.maxAttempts - f.seed.job.attempts);
  assert.ok(f.calls.every(call => call.path === "/owned-recovery.pdf"));
  await f.api.stop(); await f.api.start();
  assert.deepEqual(await f.job(), end);
});

test("an upstream redirect loop trips the hop limit within each attempt before writing a final artifact", async t => {
  const f = await setup(t, (call, response) => {
    response.writeHead(302, { location: call.path === "/circular.pdf" ? "/owned-recovery.pdf" : "/circular.pdf" }).end();
  });
  const end = await f.terminal();
  assert.equal(end.state, "failed");
  assert.match(end.error?.message ?? "", /exceeded five redirects/);
  const tries = f.seed.job.maxAttempts - f.seed.job.attempts;
  assert.equal(f.calls.length, tries * 6);
  assert.equal(f.calls.filter(call => call.path === "/circular.pdf").length, tries * 3);
  assert.deepEqual(await f.artifacts(), []);
});

test("a candidate redirect outside its provider catalog is blocked before any request to that destination", async t => {
  const f = await setup(t, (_call, response) => response.writeHead(302, { location: "https://owned-other.test/calibration.pdf" }).end());
  const end = await f.terminal();
  assert.equal(end.state, "failed");
  assert.equal(end.error?.code, "LICENSE_BLOCKED");
  assert.deepEqual(f.calls.map(call => call.sourceHost), ["eutils.ncbi.nlm.nih.gov"]);
  assert.deepEqual(await f.artifacts(), []);
});

test("a full transfer of same-size changed content fails checksum validation and never publishes after restart", async t => {
  const changed = Buffer.from(pdf);
  changed[changed.length - 2] = 0x21;
  const f = await setup(t, (_call, response) => payload(response, changed));
  const end = await f.terminal();
  assert.equal(end.state, "failed");
  assert.equal(end.error?.code, "NORMALIZATION_FAILED");
  assert.match(end.error?.message ?? "", /checksum verification failed/i);
  assert.equal(end.progress.bytesDownloaded, pdf.length);
  await f.api.stop(); await f.api.start();
  assert.equal((await f.job()).state, "failed");
  assert.deepEqual(await f.artifacts(), []);
  await assert.rejects(access(f.seed.final), { code: "ENOENT" });
});

test("an HTML success response with the same length and digest as its declared candidate fails the PDF header check", async t => {
  const authenticationPage = Buffer.from("<!doctype html><html><title>Sign in to continue</title></html>");
  const f = await setup(t, (_call, response) => payload(response, authenticationPage), { bytes: authenticationPage });
  const end = await f.terminal();
  assert.equal(end.state, "failed");
  assert.equal(end.error?.code, "NORMALIZATION_FAILED");
  assert.match(end.error?.message ?? "", /no PDF header/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.artifacts(), []);
});

test("short but otherwise valid PDF bytes cannot become a version when the expected size is larger", async t => {
  const short = pdf.subarray(0, pdf.length - 39);
  const f = await setup(t, (_call, response) => payload(response, short));
  const end = await f.terminal();
  assert.equal(end.state, "failed");
  assert.equal(end.error?.code, "NORMALIZATION_FAILED");
  assert.match(end.error?.message ?? "", new RegExp(`expected ${pdf.length}, received ${short.length}`));
  assert.equal(f.calls.length, 1);
  await assert.rejects(access(f.seed.final), { code: "ENOENT" });
});

test("an explicit job retry after upstream recovery clears the old terminal error and publishes only one version", async t => {
  let ready = false;
  const f = await setup(t, (_call, response) => {
    if (!ready) response.writeHead(503).end();
    else payload(response);
  });
  const first = await f.terminal();
  assert.equal(first.state, "failed");
  assert.match(first.error?.message ?? "", /HTTP 503/);
  ready = true;
  const retry = await f.api.json(`${f.path}/retry`, {}, "POST");
  assert.equal(retry.status, 200, await retry.clone().text());
  const queued = await retry.json() as ArtifactJob;
  assert.equal(queued.error, undefined);
  assert.equal(queued.finishedAt, undefined);
  const end = await f.terminal();
  assert.equal(end.state, "completed", end.error?.message ?? "The recovered job did not complete");
  assert.equal(end.id, first.id);
  assert.equal(end.attempts, 1);
  assert.deepEqual(await readFile(f.seed.final), pdf);
  assert.equal((await f.artifacts()).length, 1);
});

test("a destination occupied by user bytes is preserved until deliberate removal lets the retried download commit", async t => {
  const existing = Buffer.from("Owned workspace file, preserve on download collision");
  const f = await setup(t, (_call, response) => payload(response), { beforeStart: async seed => {
    await mkdir(dirname(seed.final), { recursive: true });
    await writeFile(seed.final, existing);
  } });
  const failed = await f.terminal();
  assert.equal(failed.state, "failed");
  assert.equal(failed.error?.code, "INVALID_INPUT");
  assert.deepEqual(await readFile(f.seed.final), existing);
  assert.deepEqual(f.calls, []);
  await rm(f.seed.final);
  const retry = await f.api.json(`${f.path}/retry`, {}, "POST");
  assert.equal(retry.status, 200);
  assert.equal((await f.terminal()).state, "completed");
  assert.deepEqual(await readFile(f.seed.final), pdf);
});
