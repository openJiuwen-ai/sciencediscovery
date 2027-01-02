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

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SandboxNetworkAccess } from "@sciencediscovery/schema";

import { EgressGateway } from "./egress-gateway.js";

/**
 * Loopback tests for the egress gateway (issue #2817): an allowlist entry of
 * `127.0.0.1`/`localhost` with an optional port authorizes exactly that
 * loopback host and port, and nothing else changes. Socket-level cases pin the
 * direct-vs-proxy route so open mode keeps using its authenticated upstream
 * proxy (issue #2856); bwrap-level behavior stays in the Linux-tagged suites.
 */

function access(overrides: Partial<SandboxNetworkAccess> = {}): SandboxNetworkAccess {
  return {
    allowPrivateNetwork: false,
    allowedDomains: ["example.org"],
    egressProxyPolicy: "inherit",
    mode: "domain-allowlist",
    revision: "test-revision",
    ...overrides,
  };
}

function denyIfDns(): (host: string) => Promise<Array<{ address: string; family: number }>> {
  return async (host) => {
    throw new Error(`unexpected DNS resolution for ${host}`);
  };
}

test("a loopback entry in the allowlist authorizes exactly that host and port", async () => {
  const gateway = new EgressGateway(
    access({ allowedDomains: ["example.org", "127.0.0.1:8000"] }),
    "/unused/loopback-entry.sock",
    { resolveAddresses: denyIfDns() },
  );
  try {
    const decision = await gateway.decide("127.0.0.1", 8000);
    assert.deepEqual(decision, { address: "127.0.0.1", allowed: true });
  } finally {
    // decide() alone does not listen; close is a safe no-op-ish release path.
  }
});

test("a portless loopback entry authorizes any port on that loopback host", async () => {
  const gateway = new EgressGateway(
    access({ allowedDomains: ["localhost"] }),
    "/unused/loopback-portless.sock",
    { resolveAddresses: denyIfDns() },
  );
  const decision = await gateway.decide("localhost", 9310);
  assert.deepEqual(decision, { address: "127.0.0.1", allowed: true });
});

test("loopback authorization is narrow: wrong port, wrong host, non-loopback IP", async () => {
  const gateway = new EgressGateway(
    access({ allowedDomains: ["127.0.0.1:8000"] }),
    "/unused/loopback-narrow.sock",
    { resolveAddresses: denyIfDns() },
  );
  const wrongPort = await gateway.decide("127.0.0.1", 8001);
  assert.equal(wrongPort.allowed, false);
  assert.match(wrongPort.reason ?? "", /loopback|allowed domains/);

  const wrongHost = await gateway.decide("localhost", 8000);
  assert.equal(wrongHost.allowed, false);
  assert.match(wrongHost.reason ?? "", /loopback|allowed domains/);

  const nonLoopbackIp = await gateway.decide("10.0.0.1", 8000);
  assert.equal(nonLoopbackIp.allowed, false);
  assert.match(nonLoopbackIp.reason ?? "", /IP address/);
});

test("without a loopback entry the loopback target is denied with guidance", async () => {
  const gateway = new EgressGateway(
    access({ allowedDomains: ["example.org"] }),
    "/unused/loopback-denied.sock",
    { resolveAddresses: denyIfDns() },
  );
  const decision = await gateway.decide("127.0.0.1", 8000);
  assert.equal(decision.allowed, false);
  assert.match(decision.reason ?? "", /loopback/);
});

test("open mode keeps its own loopback semantics unchanged", async () => {
  // open + allowPrivateNetwork already allows 127.0.0.1; open without it still
  // denies; loopback entries change nothing about open mode.
  const allowed = new EgressGateway(
    access({ mode: "open", allowPrivateNetwork: true }),
    "/unused/open-allowed.sock",
  );
  assert.deepEqual(await allowed.decide("127.0.0.1", 4310), { address: "127.0.0.1", allowed: true });

  const blocked = new EgressGateway(
    access({ mode: "open", allowPrivateNetwork: false }),
    "/unused/open-blocked.sock",
  );
  const decision = await blocked.decide("127.0.0.1", 4310);
  assert.equal(decision.allowed, false);
  assert.match(decision.reason ?? "", /private address/);
});

test("a loopback entry does not open a domain's private resolution or vice versa", async () => {
  const gateway = new EgressGateway(
    access({ allowedDomains: ["127.0.0.1:8000", "mirror.test"] }),
    "/unused/loopback-isolation.sock",
    { resolveAddresses: async () => [{ address: "127.0.0.1", family: 4 }] },
  );
  // mirror.test is allowed as a domain but resolves to loopback and
  // allowPrivateNetwork is off, so it is still denied.
  const domain = await gateway.decide("mirror.test", 80);
  assert.equal(domain.allowed, false);
  assert.match(domain.reason ?? "", /private or loopback/);
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolveListen();
    });
  });
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

/** Speak the gateway's proxy protocol over its Unix socket. */
function overSocket(socketPath: string, payload: string): Promise<string> {
  return new Promise((resolvePayload, reject) => {
    const client = connect(socketPath);
    let received = "";
    client.on("connect", () => client.write(payload));
    client.on("data", (chunk) => { received += chunk.toString(); });
    client.on("error", reject);
    client.on("close", () => resolvePayload(received));
    setTimeout(() => client.destroy(), 2_000).unref();
  });
}

test("open mode loopback targets use the authenticated upstream proxy for HTTP and CONNECT", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sciencediscovery-loopback-proxy-"));
  let originHits = 0;
  const origin = createServer((_request, response) => {
    originHits++;
    response.end("direct origin");
  });
  const originPort = await listen(origin);
  const proxyRequests: Array<{ auth: string | undefined; url: string | undefined }> = [];
  const proxyConnects: Array<{ auth: string | undefined; url: string | undefined }> = [];
  const proxy = createServer((request, response) => {
    proxyRequests.push({
      auth: request.headers["proxy-authorization"] as string | undefined,
      url: request.url,
    });
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("proxied");
  });
  proxy.on("connect", (request, clientSocket) => {
    proxyConnects.push({
      auth: request.headers["proxy-authorization"] as string | undefined,
      url: request.url,
    });
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSocket.once("data", (chunk) => clientSocket.end(`tunneled through proxy ${chunk.toString()}`));
  });
  const proxyPort = await listen(proxy);
  const gateway = new EgressGateway(
    access({ allowedDomains: [], mode: "open", allowPrivateNetwork: true }),
    join(directory, "open-loopback.sock"),
    { proxy: { mode: "url", url: `http://owned:secret@127.0.0.1:${proxyPort}` } },
  );
  await gateway.listen();
  const expected = "Basic b3duZWQ6c2VjcmV0";
  try {
    const forwarded = await overSocket(
      gateway.socketPath,
      `GET http://127.0.0.1:${originPort}/through HTTP/1.1\r\n`
      + `Host: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(forwarded, /^HTTP\/1\.1 200/);
    assert.match(forwarded, /proxied/);
    assert.deepEqual(proxyRequests, [{ auth: expected, url: `http://127.0.0.1:${originPort}/through` }]);

    const tunnelled = await overSocket(
      gateway.socketPath,
      `CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n\r\n`
      + `GET /through HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(tunnelled, /^HTTP\/1\.1 200 Connection Established/);
    assert.match(tunnelled, /tunneled through proxy GET \/through/);
    assert.deepEqual(proxyConnects, [{ auth: expected, url: `127.0.0.1:${originPort}` }]);
    assert.equal(originHits, 0, "loopback origin must not be reached directly");
  } finally {
    await gateway.close();
    await closeServer(proxy);
    await closeServer(origin);
    await rm(directory, { force: true, recursive: true });
  }
});

test("a domain-allowlist loopback entry still dials loopback directly with a proxy configured", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sciencediscovery-loopback-direct-"));
  let originHits = 0;
  const origin = createServer((request, response) => {
    originHits++;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`direct ${request.url}`);
  });
  const originPort = await listen(origin);
  let proxyHits = 0;
  const proxy = createServer((_request, response) => {
    proxyHits++;
    response.end("proxied");
  });
  proxy.on("connect", (_request, clientSocket) => {
    proxyHits++;
    clientSocket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  const proxyPort = await listen(proxy);
  const gateway = new EgressGateway(
    access({ allowedDomains: [`127.0.0.1:${originPort}`] }),
    join(directory, "direct-loopback.sock"),
    { proxy: { mode: "url", url: `http://127.0.0.1:${proxyPort}` } },
  );
  await gateway.listen();
  try {
    const forwarded = await overSocket(
      gateway.socketPath,
      `GET http://127.0.0.1:${originPort}/direct HTTP/1.1\r\n`
      + `Host: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.match(forwarded, /^HTTP\/1\.1 200/);
    assert.match(forwarded, /direct \/direct/);

    const tunnelled = await overSocket(
      gateway.socketPath,
      `CONNECT 127.0.0.1:${originPort} HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\n\r\n`
      + `GET /tunnel HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
    );
    assert.match(tunnelled, /^HTTP\/1\.1 200 Connection Established/);
    assert.match(tunnelled, /direct \/tunnel/);
    assert.equal(originHits, 2);
    assert.equal(proxyHits, 0, "the domain-allowlist loopback entry must not use the outbound proxy");
  } finally {
    await gateway.close();
    await closeServer(proxy);
    await closeServer(origin);
    await rm(directory, { force: true, recursive: true });
  }
});
