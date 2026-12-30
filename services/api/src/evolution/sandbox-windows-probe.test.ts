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
 * The AppContainer probe, exercised where it exists.
 *
 * `probeEvolveSandbox` runs the launcher to find out whether it works, so this
 * case can only mean something on Windows, where there is a launcher to run.
 * The file is therefore tagged `os:windows` alone: a plan for another system
 * never selects it, instead of selecting it and reporting a runtime skip — which
 * the shared plan treats as a failure. The decision the probe feeds is covered
 * on every host by `sandbox-windows.test.ts`, which needs no launcher.
 */

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { probeEvolveSandbox } from "./sandbox.js";

test("the probe never hands down a launcher it could not verify", async () => {
  // A path that is not a launcher: the probe must refuse it rather than trust it.
  const capability = await probeEvolveSandbox("bwrap", { sdboxPath: "Z:\\does-not-exist\\sdbox.exe" });
  assert.equal(capability.backend, null);
  assert.match(capability.reason ?? "", /could not verify its AppContainer sandbox launcher/);
});
