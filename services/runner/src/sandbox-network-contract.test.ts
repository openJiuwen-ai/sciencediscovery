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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";


/** Contract tests for the shared sandbox network policy logic in @sciencediscovery/schema. */

import {
  allowedDomainMatches,
  epochSandboxNetworkAccess,
  isSandboxNetworkMode,
  normalizeAllowedDomains,
  parseAllowedDomain,
  type PermissionEpoch,
} from "@sciencediscovery/schema";

test("allowed domain entries are normalized, de-duplicated and sorted", () => {
  assert.deepEqual(
    normalizeAllowedDomains([" Example.ORG ", "*.example.org", "example.org", "api.example.org:443"]),
    ["*.example.org", "api.example.org:443", "example.org"],
  );
});

test("allowed domain entries reject IP literals, URLs and malformed hosts", () => {
  // Non-loopback IP literals stay rejected: an allowlist filters by domain.
  // The loopback hosts are the one sanctioned exception (issue #2817), with
  // their own dedicated contract test below.
  for (const entry of ["10.0.0.5:8080", "192.168.1.1", "https://example.org", "example.org/path", "example", "*.org"]) {
    assert.throws(() => parseAllowedDomain(entry), new RegExp(""), `expected ${entry} to be rejected`);
  }
  assert.throws(() => parseAllowedDomain("example.org:0"), /invalid port/);
});

test("loopback entries are the one sanctioned IP exception in the allowlist", () => {
  // `127.0.0.1` and `localhost`, with an optional port, authorize exactly
  // that loopback host; they never act as domains and never alias each other.
  for (const entry of ["127.0.0.1", "127.0.0.1:8000", "localhost", "localhost:8000"]) {
    const parsed = parseAllowedDomain(entry);
    assert.equal(parsed.loopback, true, entry);
    assert.equal(parsed.wildcard, false, entry);
  }
  assert.equal(allowedDomainMatches(["127.0.0.1:8000"], "127.0.0.1", 8000), true);
  assert.equal(allowedDomainMatches(["127.0.0.1:8000"], "127.0.0.1", 8001), false);
  assert.equal(allowedDomainMatches(["localhost"], "127.0.0.1", 80), false);
  assert.equal(allowedDomainMatches(["127.0.0.1"], "localhost", 80), false);
  // Malformed loopback-shaped entries are still rejected.
  for (const entry of ["127.0.0.1/path", "localhost:0"]) {
    assert.throws(() => parseAllowedDomain(entry), new RegExp(""), `expected ${entry} to be rejected`);
  }
});

test("exact entries match only the host itself", () => {
  const allowlist = ["example.org"];
  assert.equal(allowedDomainMatches(allowlist, "example.org", 443), true);
  assert.equal(allowedDomainMatches(allowlist, "EXAMPLE.org.", 80), true);
  assert.equal(allowedDomainMatches(allowlist, "api.example.org", 443), false);
  assert.equal(allowedDomainMatches(allowlist, "notexample.org", 443), false);
});

test("wildcard entries match at a label boundary only", () => {
  const allowlist = ["*.example.org"];
  assert.equal(allowedDomainMatches(allowlist, "api.example.org", 443), true);
  assert.equal(allowedDomainMatches(allowlist, "a.b.example.org", 443), true);
  // The apex is a separate grant, and a look-alike suffix must never match.
  assert.equal(allowedDomainMatches(allowlist, "example.org", 443), false);
  assert.equal(allowedDomainMatches(allowlist, "evil-example.org", 443), false);
  assert.equal(allowedDomainMatches(allowlist, "example.org.attacker.test", 443), false);
});

test("a port suffix restricts the entry to that port", () => {
  assert.equal(allowedDomainMatches(["example.org:443"], "example.org", 443), true);
  assert.equal(allowedDomainMatches(["example.org:443"], "example.org", 8080), false);
  assert.equal(allowedDomainMatches(["example.org"], "example.org", 8080), true);
});

test("IP targets never match a domain allowlist", () => {
  assert.equal(allowedDomainMatches(["example.org"], "127.0.0.1", 4310), false);
  assert.equal(allowedDomainMatches(["example.org"], "::1", 4310), false);
});

test("epochs without a policy snapshot read as no network", () => {
  const legacy = {
    createdAt: "2026-01-01T00:00:00.000Z",
    environmentRevisionId: "env",
    id: "epoch",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "Session created",
    secretRefs: [],
    sessionId: "session",
  } satisfies PermissionEpoch;
  assert.deepEqual(epochSandboxNetworkAccess(legacy), {
    allowPrivateNetwork: false,
    allowedDomains: [],
    egressProxyPolicy: "inherit",
    mode: "none",
    revision: "none",
  });
});

test("a snapshot that disagrees with the epoch mode degrades to no network", () => {
  // Defensive: a hand-edited or partially migrated epoch must never widen access.
  assert.equal(epochSandboxNetworkAccess({
    networkAccess: {
      allowPrivateNetwork: false,
      allowedDomains: ["example.org"],
      egressProxyPolicy: "inherit",
      mode: "domain-allowlist",
      revision: "abc",
    },
    networkPolicy: "none",
  }).mode, "none");
});

test("open is a valid sandbox network mode and round-trips through an epoch", () => {
  assert.equal(isSandboxNetworkMode("open"), true);
  assert.equal(isSandboxNetworkMode("bogus"), false);
  // The snapshot is carried as-is when it agrees with the epoch mode, so an
  // open policy survives the trip without falling back to no network.
  const access = epochSandboxNetworkAccess({
    networkAccess: { allowPrivateNetwork: false, allowedDomains: [], egressProxyPolicy: "inherit", mode: "open", revision: "abc" },
    networkPolicy: "open",
  });
  assert.equal(access.mode, "open");
  // A snapshot disagreeing with the epoch mode still degrades to no network.
  assert.equal(epochSandboxNetworkAccess({
    networkAccess: { allowPrivateNetwork: false, allowedDomains: [], egressProxyPolicy: "inherit", mode: "open", revision: "abc" },
    networkPolicy: "none",
  }).mode, "none");
});
