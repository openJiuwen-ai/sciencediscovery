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

import assert from "node:assert/strict";
import test from "node:test";

import {
  allowedDomainMatches,
  formatAllowedDomain,
  normalizeAllowedDomains,
  parseAllowedDomain,
} from "./sandbox-network.js";

// Loopback entries: the narrow class that makes local scoring services
// (issue #2817) reachable from a sandbox through the existing allowlist
// pipeline. Everything else about IP literals stays rejected.

test("loopback entries parse with an optional port", () => {
  assert.deepEqual(parseAllowedDomain("127.0.0.1"), { host: "127.0.0.1", loopback: true, wildcard: false });
  assert.deepEqual(parseAllowedDomain("127.0.0.1:8000"), { host: "127.0.0.1", loopback: true, port: 8000, wildcard: false });
  assert.deepEqual(parseAllowedDomain("localhost"), { host: "localhost", loopback: true, wildcard: false });
  assert.deepEqual(parseAllowedDomain("localhost:8000"), { host: "localhost", loopback: true, port: 8000, wildcard: false });
});

test("loopback entries survive the format round trip", () => {
  for (const entry of ["127.0.0.1", "127.0.0.1:8000", "localhost", "localhost:8000"]) {
    assert.equal(formatAllowedDomain(parseAllowedDomain(entry)), entry);
  }
});

test("non-loopback IP literals are still rejected as allowed domains", () => {
  for (const entry of ["10.0.0.1", "10.0.0.1:80", "192.168.1.1", "172.16.0.1", "127.0.0.1/path", "[::1]"]) {
    assert.throws(() => parseAllowedDomain(entry), /must be a domain name, not an IP address|not a valid domain name|bare host|invalid port/, entry);
  }
});

test("allowed domain matching accepts loopback targets exactly", () => {
  assert.equal(allowedDomainMatches(["127.0.0.1:8000"], "127.0.0.1", 8000), true);
  assert.equal(allowedDomainMatches(["127.0.0.1"], "127.0.0.1", 8000), true);
  assert.equal(allowedDomainMatches(["localhost:8000"], "localhost", 8000), true);
});

test("allowed domain matching keeps loopback narrow", () => {
  // Wrong port
  assert.equal(allowedDomainMatches(["127.0.0.1:8000"], "127.0.0.1", 8001), false);
  // localhost is not an alias for 127.0.0.1 and vice versa
  assert.equal(allowedDomainMatches(["localhost"], "127.0.0.1", 80), false);
  assert.equal(allowedDomainMatches(["127.0.0.1"], "localhost", 80), false);
  // A domain entry never matches a loopback target
  assert.equal(allowedDomainMatches(["mirror.test"], "127.0.0.1", 80), false);
  // A loopback entry never matches a non-loopback IP target
  assert.equal(allowedDomainMatches(["127.0.0.1"], "10.0.0.1", 80), false);
});

test("normalizeAllowedDomains deduplicates loopback entries alongside domains", () => {
  assert.deepEqual(
    normalizeAllowedDomains(["127.0.0.1:8000", "B.example.org", "a.example.org", "B.example.org", "127.0.0.1:8000"]),
    ["127.0.0.1:8000", "a.example.org", "b.example.org"],
  );
});
