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
 * The Windows decision, exercised on every host.
 *
 * `sandboxForPlatform` is a pure function: it turns a probe verdict into the
 * backend a run is handed, and touches nothing on disk. That is what lets the
 * Windows cases be decided here on a Linux or macOS runner, where the
 * AppContainer launcher does not exist — the alternative is a branch that only
 * Windows CI can ever fail.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { probeEvolveSandbox, sandboxForPlatform, toSidecarCapability } from "./sandbox.js";

const SDBOX = "C:\\Program Files\\ScienceDiscovery\\resources\\backend\\native\\sdbox\\sdbox.exe";

test("Windows confines through AppContainer once its launcher is verified", () => {
  const confined = sandboxForPlatform("win32", { appContainerUsable: true, sdboxPath: SDBOX });
  assert.ok(confined);
  assert.equal(confined.backend, "appcontainer");
  // The path that was probed, not a name to look up again on the other side.
  assert.equal(confined.sdboxPath, SDBOX);
  const wire = toSidecarCapability(confined);
  assert.equal(wire.backend, "appcontainer");
  assert.equal(wire.sdbox_path, SDBOX);

  // An installation that turned direct execution on gets it, launcher or not.
  const optedIn = sandboxForPlatform("win32", { appContainerUsable: true, sdboxPath: SDBOX, unisolated: true });
  assert.equal(optedIn?.backend, "direct");
});

test("Windows without a verified launcher has no backend unless the installation opted in", () => {
  // The opt-in is the desktop's own, never a default: a server deployment that
  // happened to run on Windows must not start executing model-written code
  // unconfined because the launcher is missing.
  const refused = sandboxForPlatform("win32", { appContainerUsable: false, sdboxPath: SDBOX });
  assert.equal(refused?.backend, null);
  assert.match(refused?.reason ?? "", /could not verify its AppContainer sandbox launcher/);
  // No launcher path is handed down for a backend that does not exist.
  assert.equal("sdbox_path" in toSidecarCapability(refused as NonNullable<typeof refused>), false);

  const unprobed = sandboxForPlatform("win32");
  assert.equal(unprobed?.backend, null);

  const optedIn = sandboxForPlatform("win32", { unisolated: true });
  assert.ok(optedIn);
  assert.equal(optedIn.backend, "direct");
  assert.equal(toSidecarCapability(optedIn).backend, "direct");
  // An explicit `false` is not a truthy accident either.
  assert.equal(sandboxForPlatform("win32", { unisolated: false })?.backend, null);
});

test("the wire shape of the other backends is unchanged", () => {
  // `sdbox_path` is read by the `appcontainer` backend alone. Every other
  // backend must keep sending exactly what it sent before the field existed.
  const seatbelt = sandboxForPlatform("darwin");
  assert.ok(seatbelt);
  assert.deepEqual(toSidecarCapability(seatbelt), {
    backend: "seatbelt", bwrap_path: "bwrap", disable_userns: false, proc_mode: "proc",
  });
  const direct = sandboxForPlatform("win32", { unisolated: true });
  assert.ok(direct);
  assert.equal("sdbox_path" in toSidecarCapability(direct), false);
});

test("the probe never hands down a launcher it could not verify", async (t) => {
  // Only meaningful where the probe runs: on Windows it is the real thing, and
  // elsewhere the decision is covered by the cases above. The skip is decided
  // inside the case so that the registration itself stays static.
  if (process.platform !== "win32") {
    t.skip("the AppContainer probe exists on Windows alone");
    return;
  }
  // A path that is not a launcher: the probe must refuse it rather than trust it.
  const capability = await probeEvolveSandbox("bwrap", { sdboxPath: "Z:\\does-not-exist\\sdbox.exe" });
  assert.equal(capability.backend, null);
  assert.match(capability.reason ?? "", /could not verify its AppContainer sandbox launcher/);
});
