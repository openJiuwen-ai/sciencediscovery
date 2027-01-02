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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { normalizePersistedSubagent } from "./subagents.js";

test("normalizer keeps a whitelisted stopReason and drops unknown values", () => {
  const base = {
    id: "child",
    status: "timed_out",
    input: { description: "Work", prompt: "Work", subagentType: "general-purpose" },
  };
  assert.equal(
    normalizePersistedSubagent({ ...base, stopReason: "gateway_idle" })?.stopReason,
    "gateway_idle",
    "a persisted terminal reason survives the reload whitelist",
  );
  assert.equal(
    "stopReason" in normalizePersistedSubagent({ ...base, stopReason: "not_a_reason" })!,
    false,
    "an unknown stopReason is discarded instead of becoming a machine-readable lie",
  );
});
