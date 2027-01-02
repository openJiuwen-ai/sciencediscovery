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

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { isEvolveRunLive } from "./evolution.js";

// Declared through the repository harness so the UT slice plans, audits and runs
// this file: `category:ut` is what `nodeSourcesForCategories(["ut"])` selects, and
// a direct `node:test` import is rejected by `test/support/tagged/audit-node.mjs`.
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("a run restored from a package is never a live search, whatever status it carries", () => {
  // A run this installation started is live while its status is not terminal.
  assert.equal(isEvolveRunLive({ status: "running" }), true);
  assert.equal(isEvolveRunLive({ status: "pending" }), true);
  assert.equal(isEvolveRunLive({ status: "stopped" }), false);
  assert.equal(isEvolveRunLive({ status: "succeeded" }), false);
  // A snapshot copy is a record of the package even if its stored status says
  // "running" (older packages could carry that): it must not make the Session
  // look busy, or the user cannot start a search in it (#1368).
  assert.equal(isEvolveRunLive({ status: "running", sourceRunId: "run-1" }), false);
  assert.equal(isEvolveRunLive({ status: "pending", sourceRunId: "run-1" }), false);
});
