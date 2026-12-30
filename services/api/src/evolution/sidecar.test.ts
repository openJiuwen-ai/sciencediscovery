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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";


import type { EvolveEventRecord } from "@sciencediscovery/schema";

import { parseNdjsonStream, refusal } from "./sidecar.js";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(chunks: string[], warn?: (message: string) => void) {
  const records = [];
  for await (const record of parseNdjsonStream(streamOf(chunks), warn)) records.push(record);
  return records;
}

const LINE = (sequence: number) =>
  `${JSON.stringify({ createdAt: "2026-08-19T00:00:00.000Z", event: { level: "info", message: "x", type: "log" }, sequence })}\n`;

test("a record split across chunk boundaries is not lost", async () => {
  const whole = LINE(1) + LINE(2) + LINE(3);
  const cut = Math.floor(whole.length / 2);
  const records = await collect([whole.slice(0, cut), whole.slice(cut)]);
  assert.deepEqual(records.map((record) => record.sequence), [1, 2, 3]);
});

test("one byte at a time still yields whole records", async () => {
  const records = await collect((LINE(1) + LINE(2)).split(""));
  assert.deepEqual(records.map((record) => record.sequence), [1, 2]);
});

test("a malformed line is skipped and reported, the rest survive", async () => {
  const warnings: string[] = [];
  const records = await collect([LINE(1), "{not json\n", LINE(2)], (message) => warnings.push(message));
  assert.deepEqual(records.map((record) => record.sequence), [1, 2]);
  assert.equal(warnings.length, 1);
});

test("a record that is not an event is skipped", async () => {
  const warnings: string[] = [];
  const records = await collect([
    LINE(1),
    `${JSON.stringify({ createdAt: "2026-08-19T00:00:00.000Z", event: {}, sequence: 2 })}\n`,
  ], (message) => warnings.push(message));
  assert.deepEqual(records.map((record) => record.sequence), [1]);
  assert.equal(warnings.length, 1);
});

test("a torn trailing line is dropped rather than parsed", async () => {
  const warnings: string[] = [];
  const records = await collect([LINE(1), '{"sequence":2,"createdAt":'], (message) => warnings.push(message));
  assert.deepEqual(records.map((record) => record.sequence), [1]);
  assert.match(warnings[0] ?? "", /torn trailing line/);
});

test("a keep-alive keeps the socket warm without becoming a record", async () => {
  // One expansion is minutes of silence on a real model, and the client's HTTP
  // stack cannot tell that apart from a dead sidecar — undici's body timeout is
  // 300 seconds. The sidecar sends a bare newline; this is the half that has to
  // ignore it, so the log holds exactly what the engine produced.
  const records: EvolveEventRecord[] = [];
  const warnings: string[] = [];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode("\n\n"));
      controller.enqueue(encoder.encode(`${JSON.stringify({
        createdAt: "2026-08-20T00:00:00.000Z",
        event: { algorithm: "puct", scorecardHash: "h", type: "search_started" },
        sequence: 1,
      })}\n`));
      controller.enqueue(encoder.encode("\n"));
      controller.close();
    },
  });

  for await (const record of parseNdjsonStream(stream, (message) => warnings.push(message))) {
    records.push(record);
  }

  assert.equal(records.length, 1);
  assert.equal(records[0]?.sequence, 1);
  // Not even a warning: a blank line is expected traffic, not a malformed one.
  assert.deepEqual(warnings, []);
});

test("a sidecar refusal reaches the user as its sentence, not as a response body", async () => {
  // The one sidecar error a user is expected to read and act on — it stands
  // between them and starting a run. What they saw was
  // `{"detail":{"code":"probe_failed","message":"…"}}` pasted onto the screen,
  // with the sentence buried inside the wrapper.
  const wrapped = new Response(
    JSON.stringify({ detail: { code: "probe_failed", message: "the starting point does not run. It reported: SyntaxError" } }),
    { status: 400 },
  );
  assert.equal(
    await refusal(wrapped, "the discrimination probe could not be taken"),
    "the starting point does not run. It reported: SyntaxError",
  );
});

test("an older handler's bare string detail reads the same way", async () => {
  const bare = new Response(JSON.stringify({ detail: "this scorecard has no criteria" }), { status: 400 });
  assert.equal(
    await refusal(bare, "the discrimination probe could not be taken"),
    "this scorecard has no criteria",
  );
});

test("a body that is not the shape we expect still says something", async () => {
  // A proxy page, a validation array, an empty body: none of them has a
  // sentence to lift, and silence would be worse than the status code.
  const html = new Response("<html>502 Bad Gateway</html>", { status: 502 });
  assert.match(
    await refusal(html, "the discrimination probe could not be taken"),
    /the discrimination probe could not be taken \(502\)/,
  );

  const validation = new Response(JSON.stringify({ detail: [{ loc: ["body"] }] }), { status: 422 });
  assert.match(
    await refusal(validation, "the discrimination probe could not be taken"),
    /the discrimination probe could not be taken \(422\)/,
  );
});

test("actual probe refusals classify 401/403 safely and preserve non-auth diagnostic sentences", async () => {
  const { createServer } = await import("node:http");
  const { EvolveSidecarClient, EvolveSidecarError } = await import("./sidecar.js");
  const internalToken = randomUUID();
  let status = 403; const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url!); assert.equal(request.headers.authorization, `Bearer ${internalToken}`);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ detail: { message: status === 400 ? "fixture baseline cannot execute" : "synthetic-private-refusal" } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const client = new EvolveSidecarClient({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, internalToken });
    for (status of [401, 403, 400]) {
      await assert.rejects(client.probe({ algorithm: "puct", expansions: 1, scorecardHash: "fixture", searchId: "fixture" }), error => {
        assert(error instanceof EvolveSidecarError); assert.equal(error.status, status);
        assert.equal(error.message, status === 400 ? "fixture baseline cannot execute" : "Evolve authentication failed. Check the configured service or retry Init Evolve.");
        assert(!error.message.includes("synthetic-private")); return true;
      });
    }
    assert.deepEqual(requests, ["/probe", "/probe", "/probe"]);
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});

test("a probe that is still working is awaited, not cut off", async () => {
  const { createServer } = await import("node:http");
  const { EvolveSidecarClient } = await import("./sidecar.js");
  // `/probe` says nothing until the work is done, so waiting for its headers
  // is waiting for the probe. The request used to be a plain `fetch`, whose own
  // limit on that wait (300 seconds) is shorter than a judged probe on a slow
  // judge; this is the same shape on a scale a test can sit through.
  const answer = { baseline: 0.5, flat: false, label: "content replaced with empty phrases", worsened: 0.2 };
  const server = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(answer));
    }, 400);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const client = new EvolveSidecarClient({
      internalToken: randomUUID(), url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    const started = Date.now();
    assert.deepEqual(await client.probe({ algorithm: "puct", expansions: 1, scorecardHash: "fixture", searchId: "fixture" }), answer);
    assert.ok(Date.now() - started >= 350, "the answer arrives only when the work does");
  } finally { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});

test("a probe nobody answers is reported as the service falling silent, with the wait and no verdict", async () => {
  const { createServer } = await import("node:http");
  const { EvolveSidecarClient, EvolveSidecarError } = await import("./sidecar.js");
  let held: import("node:http").ServerResponse | undefined;
  const server = createServer((request, response) => { request.resume(); held = response; });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const client = new EvolveSidecarClient({
      internalToken: randomUUID(), probeTimeoutMs: 300, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    await assert.rejects(client.probe({ algorithm: "puct", expansions: 1, scorecardHash: "fixture", searchId: "fixture" }), error => {
      assert(error instanceof EvolveSidecarError);
      assert.equal(error.message, "the Evolve service did not answer within 0.3 seconds");
      // Not a 4xx: `proposal.ts` reads one of those as the probe's verdict on
      // the design, and nothing here is.
      assert.equal(error.status, 504);
      return true;
    });
  } finally { held?.end(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});

test("a probe whose reply stalls or drops after response headers is mapped to a mid-reply incident", async () => {
  const { createServer } = await import("node:http");
  const { EvolveSidecarClient, EvolveSidecarError } = await import("./sidecar.js");
  let mode: "stall" | "drop" = "stall";
  let held: import("node:http").ServerResponse | undefined;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"baseline":');
    if (mode === "drop") {
      response.destroy();
      return;
    }
    held = response;
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const client = new EvolveSidecarClient({
      internalToken: randomUUID(),
      probeBodyTimeoutMs: 150,
      probeTimeoutMs: 2_000,
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    const spec = { algorithm: "puct", expansions: 1, scorecardHash: "fixture", searchId: "fixture" };
    await assert.rejects(client.probe(spec), error => {
      assert(error instanceof EvolveSidecarError);
      assert.equal(error.message, "the Evolve service stopped answering mid-reply");
      assert.equal(error.status, 504);
      return true;
    });
    held?.destroy();
    mode = "drop";
    await assert.rejects(client.probe(spec), error => {
      assert(error instanceof EvolveSidecarError);
      assert.match(error.message, /^the Evolve service could not be reached \(.+\)$/);
      assert.equal(error.status, 504);
      return true;
    });
  } finally { held?.destroy(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});

test("a sidecar that cannot be reached is an incident too, and it names the socket's reason", async () => {
  const { createServer } = await import("node:http");
  const { EvolveSidecarClient, EvolveSidecarError } = await import("./sidecar.js");
  // A port that was listening a moment ago is not: nothing answers on it.
  const server = createServer();
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  await new Promise<void>(done => server.close(() => done()));
  const client = new EvolveSidecarClient({ internalToken: randomUUID(), url: `http://127.0.0.1:${port}` });

  await assert.rejects(client.probe({ algorithm: "puct", expansions: 1, scorecardHash: "fixture", searchId: "fixture" }), error => {
    assert(error instanceof EvolveSidecarError);
    assert.match(error.message, /^the Evolve service could not be reached \(.+\)$/);
    assert.equal(error.status, 504);
    return true;
  });
});

test("a probe that went unanswered says how long it waited, in the units a person reads", async () => {
  const { PROBE_TIMEOUT_MS, probeIncident } = await import("./sidecar.js");
  assert.equal(PROBE_TIMEOUT_MS, 20 * 60_000);
  // `fetch` wraps the real failure as the `cause` of a "fetch failed" TypeError,
  // which on its own says nothing a reader can act on.
  const wrapped = (cause: unknown) => Object.assign(new TypeError("fetch failed"), { cause });
  assert.equal(probeIncident(wrapped({ code: "UND_ERR_HEADERS_TIMEOUT" }), PROBE_TIMEOUT_MS), "the Evolve service did not answer within 20 minutes");
  assert.equal(probeIncident(wrapped({ code: "UND_ERR_HEADERS_TIMEOUT" }), 60_000), "the Evolve service did not answer within 1 minute");
  assert.equal(probeIncident(wrapped({ code: "UND_ERR_BODY_TIMEOUT" }), PROBE_TIMEOUT_MS), "the Evolve service stopped answering mid-reply");
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4313"), { code: "ECONNREFUSED" });
  assert.equal(probeIncident(wrapped(refused), PROBE_TIMEOUT_MS), "the Evolve service could not be reached (ECONNREFUSED)");
  assert.equal(probeIncident(new Error("getaddrinfo ENOTFOUND evolve"), PROBE_TIMEOUT_MS), "the Evolve service could not be reached (getaddrinfo ENOTFOUND evolve)");
});

test("run stream refusals name Evolve and retain status without exposing upstream bodies", async () => {
  const { createServer } = await import("node:http");
  const { EvolveSidecarClient, EvolveSidecarError } = await import("./sidecar.js");
  let status = 500;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    request.resume();
    requests.push(`${request.method} ${request.url}`);
    assert.equal(request.headers.authorization, "Bearer synthetic-stream-only");
    response.writeHead(status, { "content-type": "text/plain" });
    response.end(status === 200 ? LINE(1) + LINE(2) : "synthetic-private-upstream-body");
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const client = new EvolveSidecarClient({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, internalToken: "synthetic-stream-only" });
    const spec = { algorithm: "puct", expansions: 1, scorecardHash: "fixture", searchId: "fixture" };
    const collectRun = async () => { const events = []; for await (const event of client.stream(spec)) events.push(event); return events; };
    for (status of [500, 401, 403, 400, 429, 503, 204]) {
      await assert.rejects(collectRun(), error => {
        assert(error instanceof EvolveSidecarError);
        assert.equal(error.status, status);
        assert.match(error.message, /Evolve/);
        assert.doesNotMatch(error.message, /synthetic-private|synthetic-stream|upstream-body/);
        if (status === 401 || status === 403) assert.equal(error.message, "Evolve authentication failed. Check the configured service or retry Init Evolve.");
        else {
          assert.match(error.message, new RegExp(`HTTP ${status}`));
          assert.match(error.message, status === 204 ? /no run stream/ : /refused the run/);
        }
        return true;
      });
    }
    status = 200;
    assert.deepEqual((await collectRun()).map(event => event.sequence), [1, 2]);
    assert.deepEqual(requests, Array(8).fill("POST /runs"));
    const abort = new AbortController(); abort.abort();
    await assert.rejects(async () => { for await (const event of client.stream(spec, abort.signal)) void event; }, { name: "AbortError" });
    assert.equal(requests.length, 8, "a cancelled request is not sent");
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await assert.rejects(collectRun(), error => {
      assert(error instanceof TypeError); assert.equal(error.message, "fetch failed");
      assert(!(error instanceof EvolveSidecarError), "transport failure must not be misreported as an HTTP refusal");
      return true;
    });
  } finally { server.closeAllConnections(); if (server.listening) await new Promise<void>(done => server.close(() => done())); }
});

test("a refused response still reports Evolve and its status when discarding its body fails", async () => {
  const { EvolveSidecarClient, EvolveSidecarError } = await import("./sidecar.js");
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    cancel() { cancelled = true; throw new Error("synthetic-private-discard-fault"); },
  }), { status: 502 });
  try {
    const client = new EvolveSidecarClient({ url: "http://fixture.invalid", internalToken: "synthetic-only" });
    await assert.rejects(async () => {
      for await (const event of client.stream({ algorithm: "puct", expansions: 1, scorecardHash: "fixture", searchId: "fixture" })) void event;
    }, error => {
      assert(error instanceof EvolveSidecarError); assert.equal(error.status, 502);
      assert.match(error.message, /Evolve service.*HTTP 502/);
      assert.doesNotMatch(error.message, /synthetic-private-discard/); return true;
    });
    assert.equal(cancelled, true);
  } finally { globalThis.fetch = original; }
});

test("a stop request nobody answers times out as not accepted instead of hanging the caller", async () => {
  const { createServer } = await import("node:http");
  const { EvolveSidecarClient, STOP_TIMEOUT_MS } = await import("./sidecar.js");
  assert.equal(STOP_TIMEOUT_MS, 10_000);
  let held: import("node:http").ServerResponse | undefined;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    request.resume();
    held = response;
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const client = new EvolveSidecarClient({
      internalToken: "synthetic-stop-timeout",
      stopTimeoutMs: 80,
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    const started = Date.now();
    assert.equal(await client.stop("run-1", { cause: "budget", reason: "token budget reached" }), false);
    assert.ok(Date.now() - started < 1_000, "the stalled stop request was bounded");
    assert.deepEqual(requests, ["POST /runs/run-1/stop"]);
  } finally { held?.destroy(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
});
