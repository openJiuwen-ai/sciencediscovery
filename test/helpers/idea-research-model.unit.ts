// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { ideaResearchModel } from "./idea-research-model.ts";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("idea research fixture discovers the tool before handoff and waits for its result", async () => {
  const stub = await ideaResearchModel();
  const messages: object[] = [
    { role: "system", content: "<available-deferred-tools>create_idea_research</available-deferred-tools>" },
    { role: "user", content: "Compare Fe and Mn catalysts" },
  ];
  const post = async (names: string[]) => {
    const response = await fetch(`${stub.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({
      messages, tools: names.map(name => ({ function: { name } })),
    }) });
    assert.equal(response.status, 200);
    return (await response.json()).choices[0].message;
  };
  try {
    const discovery = await post(["tool_search"]);
    assert.equal(discovery.tool_calls[0].function.name, "tool_search");
    assert.deepEqual(JSON.parse(discovery.tool_calls[0].function.arguments), { query: "select:create_idea_research" });
    messages.push(discovery, { role: "tool", tool_call_id: "discover-research", content: "Schema discovered" });
    const handoff = await post(["tool_search", "create_idea_research"]);
    assert.equal(handoff.tool_calls[0].function.name, "create_idea_research");
    assert.equal(JSON.parse(handoff.tool_calls[0].function.arguments).objective, "Compare Fe and Mn catalysts");
    messages.push(handoff, { role: "tool", tool_call_id: "create-research", content: "Research created" });
    assert.match((await post(["tool_search", "create_idea_research"])).content, /已启动研究思路树/);
    assert.deepEqual(stub.requests, []);
  } finally { await stub.stop(); }
});
