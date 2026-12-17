// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { normalizeSandboxNetworkSettings, resolveSandboxNetworkSettings, sandboxNetworkRevision } from "./store/sandbox-network.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "arch:amd64", "arch:arm64"] });

test("allowlist notes normalize and persist without changing network permission identity", () => {
  const policy = normalizeSandboxNetworkSettings({ mode: "domain-allowlist", allowedDomains: ["EXAMPLE.org"] });
  const noted = normalizeSandboxNetworkSettings({ ...policy, domainNotes: { "EXAMPLE.org": " Research ", "unused.org": "stale" } });
  assert.deepEqual(noted.domainNotes, { "example.org": "Research" });
  assert.equal(sandboxNetworkRevision(noted), sandboxNetworkRevision(policy));
  assert.deepEqual(resolveSandboxNetworkSettings({ mode: "none" }, noted).domainNotes, noted.domainNotes);
  assert.equal(normalizeSandboxNetworkSettings({ ...noted, mode: "none", allowedDomains: [] }).domainNotes, undefined);
  assert.throws(() => normalizeSandboxNetworkSettings({ ...policy, domainNotes: { "example.org": 42 } }), /notes must/);
});

test("the typed address is kept for display without changing what is enforced", () => {
  const policy = normalizeSandboxNetworkSettings({ mode: "domain-allowlist", allowedDomains: ["example.org"] });
  const typed = normalizeSandboxNetworkSettings({
    ...policy,
    domainAddresses: { "EXAMPLE.org": " https://example.org/research ", "unused.org": "https://unused.org" },
  });
  // Only the allowed host keeps its address, and the host rule is still the only
  // thing the network layer reads (#2426 SL-T1).
  assert.deepEqual(typed.domainAddresses, { "example.org": "https://example.org/research" });
  assert.deepEqual(typed.allowedDomains, ["example.org"]);
  assert.equal(sandboxNetworkRevision(typed), sandboxNetworkRevision(policy));
  assert.deepEqual(resolveSandboxNetworkSettings({ mode: "none" }, typed).domainAddresses, typed.domainAddresses);
  assert.throws(() => normalizeSandboxNetworkSettings({ ...policy, domainAddresses: { "example.org": 42 } }), /addresses must/);
});
