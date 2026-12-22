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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  MAX_SUBAGENT_TIMEOUT_SECONDS,
} from "@sciencediscovery/orchestration";

import {
  classifySubagentFailure,
  SUBAGENT_PARENT_TIMEOUT_MARGIN_MS,
  subagentCapableParentRunTimeoutMs,
} from "@sciencediscovery/specialist";
import { DEFAULT_AGENT_IDLE_TIMEOUT_MS as DEFAULT_GATEWAY_IDLE_TIMEOUT_MS } from "./agent-run/agent-runtime.js";

test("parent gateway deadline exceeds the largest allowed subagent timeout", () => {
  assert.equal(SUBAGENT_PARENT_TIMEOUT_MARGIN_MS, 60_000);
  assert.equal(
    subagentCapableParentRunTimeoutMs(),
    MAX_SUBAGENT_TIMEOUT_SECONDS * 1_000 + SUBAGENT_PARENT_TIMEOUT_MARGIN_MS,
  );
  assert.ok(subagentCapableParentRunTimeoutMs() > DEFAULT_GATEWAY_IDLE_TIMEOUT_MS);
  assert.ok(subagentCapableParentRunTimeoutMs() > MAX_SUBAGENT_TIMEOUT_SECONDS * 1_000);
});

test("subagent lifecycle distinguishes timeout and max-turn caps", () => {
  assert.deepEqual(
    classifySubagentFailure(new Error("Agent run timeout: gateway turn exceeded 20 ms"), {
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      maxTurnsExceeded: false,
      parentAborted: false,
    }),
    { error: "Agent run timeout: gateway turn exceeded 20 ms", status: "timed_out" },
  );
  assert.deepEqual(
    classifySubagentFailure(new Error("Agent run cancelled"), {
      maxTurns: 3,
      maxTurnsExceeded: true,
      parentAborted: false,
    }),
    { error: "Subagent exceeded maxTurns=3", status: "timed_out" },
  );
  // The engine now reports its own exhaustion (#1106). The observer that sets
  // `maxTurnsExceeded` never runs for a bound inside the ceiling, so the message
  // alone has to classify as a budget stop rather than as an ordinary failure.
  assert.deepEqual(
    classifySubagentFailure(new Error("Agent exceeded maxTurns=128"), {
      maxTurns: 128,
      maxTurnsExceeded: false,
      parentAborted: false,
    }),
    { error: "Agent exceeded maxTurns=128", status: "timed_out" },
  );
  // The idle watchdog says "stalled", not "timeout". It is still a timeout stop
  // and must not fall through to the generic `failed` branch (#2702).
  assert.deepEqual(
    classifySubagentFailure(new Error("Agent run stalled: no gateway progress for 900000 ms"), {
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      maxTurnsExceeded: false,
      parentAborted: false,
    }),
    { error: "Agent run stalled: no gateway progress for 900000 ms", status: "timed_out" },
  );
  assert.equal(
    classifySubagentFailure(new Error("Provider stream stalled"), {
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      maxTurnsExceeded: false,
      parentAborted: false,
    }).status,
    "timed_out",
  );
  // Anything else still lands in `failed`, so the new branch is not a catch-all.
  assert.deepEqual(
    classifySubagentFailure(new Error("Agent exceeded the retry budget"), {
      maxTurns: 128,
      maxTurnsExceeded: false,
      parentAborted: false,
    }),
    { error: "Agent exceeded the retry budget", status: "failed" },
  );
});

test("subagent lifecycle maps parent abort to cancelled and preserves other failures", () => {
  assert.equal(
    classifySubagentFailure(new Error("Agent run cancelled"), {
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      maxTurnsExceeded: false,
      parentAborted: true,
    }).status,
    "cancelled",
  );
  assert.equal(
    classifySubagentFailure(new Error("Provider rejected request"), {
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      maxTurnsExceeded: false,
      parentAborted: false,
    }).status,
    "failed",
  );
});
