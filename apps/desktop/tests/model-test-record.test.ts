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
import type { ModelConnectivityTestRecord } from "../src/api/types.js";
import { formatRelativeTime, TEXT } from "../src/text.js";
import {
  modelTestDestinationChanged,
  modelTestDiagnostics,
  modelTestRecordLine,
} from "../src/views/model-test-record.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const record: ModelConnectivityTestRecord = {
  category: "timeout",
  destination: { apiProtocol: "openai-chat-completions", apiVariant: "openai", baseUrl: "https://gw.example/v1" },
  latencyMs: 30_012,
  message: "The endpoint did not answer before the probe limit",
  ok: false,
  testedAt: "2026-12-07T00:00:00.000Z",
  timeoutMs: 30_000,
};

const profile = {
  apiProtocol: "openai-chat-completions" as const,
  apiVariant: "openai" as const,
  baseUrl: "https://gw.example/v1",
  model: "slow-model",
  name: "Slow model",
};

describe("a stored model test result", () => {
  it("states the failure with the category sentence and the API diagnosis", () => {
    const line = modelTestRecordLine(record);
    assert.ok(line.includes(TEXT.wizard.testCategories.timeout!));
    assert.ok(line.includes(record.message));
  });

  it("notices when the profile moved away from the tested destination", () => {
    assert.equal(modelTestDestinationChanged(record, profile), false);
    assert.equal(modelTestDestinationChanged(record, { ...profile, baseUrl: "https://other.example/v1" }), true);
    assert.equal(modelTestDestinationChanged(record, { ...profile, apiVariant: "deepseek" }), true);
  });

  it("builds a plain-text diagnosis, matrix included", () => {
    const text = modelTestDiagnostics({
      ...record,
      protocols: [{
        apiProtocol: "openai-chat-completions",
        basic: { category: "timeout", message: "basic", ok: false },
        streaming: { category: "ok", message: "streaming", ok: true },
        tools: { category: "invalid_response", message: "tools", ok: false },
        usage: "unknown",
      }],
    }, profile);
    assert.match(text, /^Slow model \(slow-model\)\n/);
    assert.match(text, /failed · timeout · 30012 ms/);
    assert.match(text, /endpoint: https:\/\/gw\.example\/v1/);
    assert.match(text, /protocol: openai-chat-completions \/ openai/);
    assert.match(text, /probe limit: 30000 ms/);
    assert.match(text, /openai-chat-completions: basic=timeout streaming=ok tools=invalid_response usage=unknown/);
  });

  it("prints the age of the result the way the workspace list does", () => {
    assert.equal(formatRelativeTime(new Date().toISOString()), TEXT.workspace.justNow);
    assert.equal(
      formatRelativeTime(new Date(Date.now() - 5 * 60_000).toISOString()),
      TEXT.workspace.minutesAgo(5),
    );
  });
});
