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

/**
 * #2056 — readiness and enforceable network isolation are two facts.
 *
 * A direct-execution Runner is ready to run code *and* has no network boundary:
 * the proxy environment variables filter only clients that honour them. These
 * cases pin the two halves of that answer on the platform-neutral surface, so
 * a regression that turns `ready: true` back into "sandbox available", or that
 * advertises an allowlist the host cannot enforce, fails here.
 */
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { RunnerReadiness } from "./readiness.js";
import { sandboxNetworkBanner, sandboxNetworkCapability } from "./server.js";

const gateways = { socketPath: () => "/tmp/sd-capability-test.sock" };

test("direct execution advertises only the mode the host can enforce", async () => {
  const capability = await sandboxNetworkCapability("none", gateways);
  assert.equal(capability.available, true);
  // Domain allowlists and open network need a namespace or firewall; a
  // proxy-only launch must not offer them (#2056).
  assert.deepEqual(capability.modes, ["none"]);
  assert.equal(capability.enforced, false);
  assert.equal(capability.enforcement, "proxy");
  assert.match(capability.unavailableReason ?? "", /no network namespace or firewall/);
});

test("a sandboxed provider reports a host-enforced boundary", async () => {
  const seatbelt = await sandboxNetworkCapability("seatbelt", gateways);
  assert.equal(seatbelt.enforced, true);
  assert.equal(seatbelt.enforcement, "seatbelt");
  assert.deepEqual(seatbelt.modes, ["none", "domain-allowlist", "open"]);
});

test("readiness separates execution from network isolation", async () => {
  const capability = await new RunnerReadiness("none", "unused-executable").get();
  assert.equal(capability.ready, true, "the Python channel is what ready means");
  assert.equal(capability.sandboxUsable, false);
  assert.equal(capability.networkIsolation, "proxy-only");
});

test("the startup banner does not advertise a boundary the host cannot hold", async () => {
  const direct = sandboxNetworkBanner(await sandboxNetworkCapability("none", gateways));
  assert.match(direct, /domain-allowlist unavailable/);
  assert.match(direct, /no network namespace or firewall/);
  assert.doesNotMatch(direct, /domain-allowlist and open available/);

  const seatbelt = sandboxNetworkBanner(await sandboxNetworkCapability("seatbelt", gateways));
  assert.equal(seatbelt, ", domain-allowlist and open available");

  // An answer that does not say whether the host enforces it is not evidence
  // that it does: the banner fails closed rather than advertising the modes.
  const unknown = sandboxNetworkBanner({ available: true, modes: ["none", "domain-allowlist", "open"] });
  assert.match(unknown, /domain-allowlist unavailable/);
  assert.doesNotMatch(unknown, /and open available/);
});
