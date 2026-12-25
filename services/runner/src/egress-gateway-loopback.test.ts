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

import type { SandboxNetworkAccess } from "@sciencediscovery/schema";

import { EgressGateway } from "./egress-gateway.js";

/**
 * Loopback decision tests for the egress gateway (issue #2817): an allowlist
 * entry of `127.0.0.1`/`localhost` with an optional port authorizes exactly
 * that loopback host and port, and nothing else changes. Pure `decide()`
 * coverage, so these run on every platform; the socket-level and bwrap-level
 * behavior stays in the Linux-tagged suites.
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
