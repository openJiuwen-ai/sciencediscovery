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
 * P07: sequence and structure channel status.
 *
 * Unavailable or closed channels must read as degradation. Native retrieval
 * that has not been verified must not be labelled as passed.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import { readResearchHistoryStatus, type ResearchHistoryStatus } from "../src/api/research-history.js";
import { setLanguage, TEXT } from "../src/text.js";
import { historyChannelLabel, HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

const status = (): ResearchHistoryStatus => ({
  scopeId: "project:p1",
  generation: 1,
  nativeVerified: false,
  channels: [
    { channel: "sequence", status: "unavailable", reason: "native MMseqs2 is unverified" },
    { channel: "structure", status: "unavailable", reason: "native Foldseek is unverified" },
  ],
});

describe("the history channel status line", () => {
  it("asks the server for the scope of the session it was given", async () => {
    const stub = new StubClient().reply(status());
    await readResearchHistoryStatus(stub.asClient(), "s-1");
    assert.equal(stub.calls[0]!.path, "/api/sessions/s-1/research-history");
  });

  it("names unavailable channels as degradation, not as a native pass", () => {
    setLanguage("zh-CN");
    assert.equal(
      historyChannelLabel(status().channels[0]!),
      TEXT.researchHistory.unavailable("序列通道", "native MMseqs2 is unverified"),
    );
    assert.equal(
      historyChannelLabel({ channel: "structure", status: "closed", reason: "channel closed" }),
      TEXT.researchHistory.closed("结构通道", "channel closed"),
    );
    assert.equal(TEXT.researchHistory.nativeUnverified.includes("尚未验证"), true);
    assert.equal(TEXT.researchHistory.nativeUnverified.includes("已通过"), false);
  });

  it("shows both channels and the unverified native notice", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient().reply(status());
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.researchHistory.nativeUnverified));
      assert.ok(html.includes("序列通道不可用"));
      assert.ok(html.includes("结构通道不可用"));
      assert.ok(!html.includes("已通过"));
    } finally {
      await act(async () => view.unmount());
    }
  });
});
