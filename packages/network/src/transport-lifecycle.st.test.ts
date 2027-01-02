// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer, request as send, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { redactNetworkError, withProxyFetch } from "./index.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

const direct = { mode: "direct" } as const;

type Request = { path: string; method: string; headers: IncomingHttpHeaders; body: string };

async function origin(t: TestContext, handle: (request: Request, response: ServerResponse) => void) {
  const requests: Request[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const data of request) chunks.push(Buffer.from(data));
    const observed = {
      path: request.url!, method: request.method!, headers: request.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    requests.push(observed);
    handle(observed, response);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${port}`, port, requests };
}

async function forwarder(t: TestContext, destination: number, deny = false) {
  const forwarded: { host: string; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!);
    const { "proxy-authorization": authorization, ...headers } = request.headers;
    forwarded.push({ host: url.host, authorization });
    if (deny) {
      response.writeHead(407, { "proxy-authenticate": 'Basic realm="owned relay"' }).end();
      return;
    }
    // The fixture maps a single test host to the separately owned origin.
    if (url.host !== "measurements.invalid" && url.host !== "redirects.invalid") {
      response.writeHead(403).end();
      return;
    }
    const upstream = send({
      hostname: "127.0.0.1", port: destination, path: url.pathname + url.search, method: request.method, headers,
    }, service => {
      response.writeHead(service.statusCode!, service.headers);
      service.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${port}`, forwarded };
}

function redirect(response: ServerResponse, status: number, location: string) {
  response.writeHead(status, { location }).end("Intermediate download response");
}

test("a relative redirect resolves against the original document path and preserves its query encoding", async t => {
  const target = await origin(t, (request, response) => {
    if (request.path.startsWith("/v1/releases/current")) redirect(response, 302, "../assets/analysis%20notes.csv?version=2%2B3");
    else response.end("concentration\n0.25\n");
  });
  const text = await withProxyFetch(direct, async fetch => (await fetch(target.url + "/v1/releases/current")).text());
  assert.equal(text, "concentration\n0.25\n");
  assert.deepEqual(target.requests.map(request => request.path), ["/v1/releases/current", "/v1/assets/analysis%20notes.csv?version=2%2B3"]);
});

test("a same-origin redirect keeps the download credential and ordinary content negotiation", async t => {
  const target = await origin(t, (request, response) => {
    if (request.path === "/entry") redirect(response, 301, "/results.json");
    else response.end('{"accepted":true}');
  });
  const payload = await withProxyFetch(direct, async fetch => (await fetch(target.url + "/entry", {
    headers: { authorization: "Bearer owned-download", accept: "application/json" },
  })).json());
  assert.deepEqual(payload, { accepted: true });
  assert.equal(target.requests[1]?.headers.authorization, "Bearer owned-download");
  assert.equal(target.requests[1]?.headers.accept, "application/json");
});

test("a cross-port redirect keeps media negotiation while clearing original origin credentials", async t => {
  const child = await origin(t, (_request, response) => response.end("Relocated result"));
  const start = await origin(t, (_request, response) => redirect(response, 302, child.url + "/result"));
  const result = await withProxyFetch(direct, async fetch => (await fetch(start.url, {
    headers: {
      authorization: "Bearer owned-origin", cookie: "sid=owned-session",
      "proxy-authorization": "Basic b3duZWQ6b25seQ==", accept: "text/plain",
    },
  })).text());
  assert.equal(result, "Relocated result");
  assert.equal(start.requests[0]?.headers.authorization, "Bearer owned-origin");
  assert.equal(start.requests[0]?.headers.cookie, "sid=owned-session");
  assert.deepEqual(child.requests.map(request => ({
    path: request.path, authorization: request.headers.authorization, cookie: request.headers.cookie,
    proxyAuthorization: request.headers["proxy-authorization"], accept: request.headers.accept,
  })), [{ path: "/result", authorization: undefined, cookie: undefined, proxyAuthorization: undefined, accept: "text/plain" }]);
});

test("a POST redirected with 303 arrives as a bodyless GET with the original framing removed", async t => {
  const target = await origin(t, (request, response) => {
    if (request.path === "/submit") redirect(response, 303, "/receipt");
    else response.end("Receipt checked");
  });
  const result = await withProxyFetch(direct, async fetch => (await fetch(target.url + "/submit", {
    method: "POST", body: "measurements=µm", headers: { "content-type": "text/plain", accept: "text/plain" },
  })).text());
  assert.equal(result, "Receipt checked");
  const [submit, receipt] = target.requests;
  assert.equal(submit?.body, "measurements=µm");
  assert.deepEqual([receipt?.method, receipt?.path, receipt?.body], ["GET", "/receipt", ""]);
  assert.equal(receipt?.headers["content-type"], undefined);
  assert.equal(receipt?.headers["content-length"], undefined);
  assert.equal(receipt?.headers.accept, "text/plain");
});

test("a HEAD request remains HEAD when a 303 supplies the canonical metadata URL", async t => {
  const target = await origin(t, (request, response) => {
    if (request.path === "/metadata") redirect(response, 303, "/canonical");
    else response.writeHead(200, { "x-file-sha": "owned-metadata" }).end();
  });
  const result = await withProxyFetch(direct, async fetch => {
    const response = await fetch(target.url + "/metadata", { method: "HEAD" });
    return { digest: response.headers.get("x-file-sha"), body: await response.text() };
  });
  assert.deepEqual(result, { digest: "owned-metadata", body: "" });
  assert.deepEqual(target.requests.map(request => request.method), ["HEAD", "HEAD"]);
});

test("a temporary method-preserving redirect keeps the scientific request bytes and Content-Type", async t => {
  const target = await origin(t, (request, response) => {
    if (request.path === "/queued") redirect(response, 307, "/active");
    else response.end("Accepted");
  });
  const upload = '{"value":"θ","unit":"°C"}';
  const result = await withProxyFetch(direct, async fetch => (await fetch(target.url + "/queued", {
    method: "PUT", body: upload, headers: { "content-type": "application/json" },
  })).text());
  assert.equal(result, "Accepted");
  assert.deepEqual(target.requests.map(request => [request.path, request.method, request.body, request.headers["content-type"]]), [
    ["/queued", "PUT", upload, "application/json"], ["/active", "PUT", upload, "application/json"],
  ]);
});

test("manual redirect mode returns the original status, location and body without visiting the target", async t => {
  const destination = await origin(t, (_request, response) => response.end("Unused"));
  const start = await origin(t, (_request, response) => redirect(response, 308, destination.url + "/manual"));
  const result = await withProxyFetch(direct, async fetch => {
    const response = await fetch(start.url, { redirect: "manual" });
    return { status: response.status, location: response.headers.get("location"), body: await response.text() };
  });
  assert.deepEqual(result, { status: 308, location: destination.url + "/manual", body: "Intermediate download response" });
  assert.deepEqual(destination.requests, []);
});

test("error redirect mode refuses the first hop and a new direct download can still proceed", async t => {
  const target = await origin(t, (request, response) => {
    if (request.path === "/blocked") redirect(response, 302, "/recover");
    else response.end("Available");
  });
  await assert.rejects(withProxyFetch(direct, fetch => fetch(target.url + "/blocked", { redirect: "error" })), /redirect limit exceeded/i);
  assert.deepEqual(target.requests.map(request => request.path), ["/blocked"]);
  assert.equal(await withProxyFetch(direct, async fetch => (await fetch(target.url + "/recover")).text()), "Available");
});

test("a redirect status without Location keeps the upstream diagnostic response intact", async t => {
  const target = await origin(t, (_request, response) => response.writeHead(307).end("The mirror gave no location"));
  const actual = await withProxyFetch(direct, async fetch => {
    const response = await fetch(target.url);
    return { status: response.status, message: await response.text() };
  });
  assert.deepEqual(actual, { status: 307, message: "The mirror gave no location" });
  assert.equal(target.requests.length, 1);
});

test("an HTTP redirect loop ends at the documented hop limit and does not start an extra transfer", async t => {
  const target = await origin(t, (request, response) => {
    redirect(response, 302, `/hop/${Number(request.path.split("/").at(-1)) + 1}`);
  });
  await assert.rejects(withProxyFetch(direct, fetch => fetch(target.url + "/hop/0")), /redirect limit exceeded/i);
  assert.deepEqual(target.requests.map(request => request.path), Array.from({ length: 11 }, (_, index) => `/hop/${index}`));
});

test("an explicit HTTP proxy forwards the logical target while keeping its login at the relay boundary", async t => {
  const target = await origin(t, (_request, response) => response.end("Relayed measurements"));
  const relay = await forwarder(t, target.port);
  const configuration = new URL(relay.url);
  configuration.username = "fixture-reader";
  configuration.password = "owned-secret";
  const result = await withProxyFetch({ mode: "url", url: configuration.toString() }, async fetch => {
    return (await fetch("http://measurements.invalid/collection")).text();
  }, {});
  assert.equal(result, "Relayed measurements");
  assert.deepEqual(relay.forwarded, [{
    host: "measurements.invalid", authorization: "Basic " + Buffer.from("fixture-reader:owned-secret").toString("base64"),
  }]);
  assert.equal(target.requests[0]?.headers["proxy-authorization"], undefined);
});

test("loopback stays direct while a separate non-loopback request uses the same policy's relay", async t => {
  const target = await origin(t, (request, response) => response.end(request.path));
  const relay = await forwarder(t, target.port);
  const results = await withProxyFetch({ mode: "url", url: relay.url }, async fetch => {
    const responses = await Promise.all([fetch(target.url + "/local"), fetch("http://measurements.invalid/relayed")]);
    return Promise.all(responses.map(response => response.text()));
  }, {});
  assert.deepEqual(results, ["/local", "/relayed"]);
  assert.deepEqual(relay.forwarded.map(hop => hop.host), ["measurements.invalid"]);
  assert.deepEqual(target.requests.map(request => request.path).sort(), ["/local", "/relayed"]);
});

test("redirecting from a relayed hostname to a local dependency recomputes the route without forwarding twice", async t => {
  const local = await origin(t, (_request, response) => response.end("Direct dependency bytes"));
  const target = await origin(t, (_request, response) => redirect(response, 302, local.url + "/final"));
  const relay = await forwarder(t, target.port);
  const actual = await withProxyFetch({ mode: "environment" }, async fetch => {
    return (await fetch("http://redirects.invalid/first")).text();
  }, { HTTP_PROXY: relay.url });
  assert.equal(actual, "Direct dependency bytes");
  assert.deepEqual(relay.forwarded.map(hop => hop.host), ["redirects.invalid"]);
  assert.deepEqual(local.requests.map(request => request.path), ["/final"]);
});

test("closing one aborted HTTP operation does not close a simultaneous independent download", { timeout: 15_000 }, async t => {
  let entered!: () => void;
  let disconnected!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const target = await origin(t, (request, response) => {
    if (request.path === "/held") {
      entered();
      response.on("close", disconnected);
    } else response.end("Complete and independent");
  });
  const controller = new AbortController();
  const ongoing = withProxyFetch(direct, fetch => fetch(target.url + "/held", { signal: controller.signal }));
  try {
    await started;
    const healthy = withProxyFetch(direct, async fetch => (await fetch(target.url + "/next")).text());
    controller.abort();
    await assert.rejects(ongoing, { name: "AbortError" });
    await closed;
    assert.equal(await healthy, "Complete and independent");
  } finally {
    controller.abort();
  }
});

test("a proxy authentication refusal surfaces a sanitized diagnostic and leaves the destination untouched", async t => {
  const sink = await origin(t, (_request, response) => response.end("Unexpected direct request"));
  const relay = await forwarder(t, sink.port, true);
  const configuration = new URL(relay.url);
  configuration.username = "owned-operator";
  configuration.password = "owned-private";
  await assert.rejects(withProxyFetch({ mode: "url", url: configuration.toString() }, fetch => {
    return fetch("http://measurements.invalid/results", { signal: AbortSignal.timeout(2000) });
  }, {}), error => {
    const visible = redactNetworkError(error);
    assert.match(visible, /proxy authentication required \(407\)/i);
    assert.doesNotMatch(visible, /owned-operator|owned-private/);
    return true;
  });
  assert.deepEqual(relay.forwarded.map(hop => hop.host), ["measurements.invalid"]);
  assert.deepEqual(sink.requests, []);
});
