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

test("idea research fixture hands the task without the runtime contract or command token", async () => {
  const stub = await ideaResearchModel();
  const messages: object[] = [
    { role: "system", content: "<available-deferred-tools>create_idea_research</available-deferred-tools>" },
    { role: "user", content: "【本次执行】类型：新任务；request_id：r1" },
    { role: "user", content: "<run_contract>\nRuntime-preserved request/task contract.\n\nContract:\n/idea-tree-team 旧设置：评估低成本铁催化剂\n</run_contract>" },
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
    messages.push(discovery, { role: "tool", tool_call_id: "discover-research", content: "Schema discovered" });
    const handoff = await post(["tool_search", "create_idea_research"]);
    assert.equal(handoff.tool_calls[0].function.name, "create_idea_research");
    assert.equal(JSON.parse(handoff.tool_calls[0].function.arguments).objective, "旧设置：评估低成本铁催化剂");
  } finally { await stub.stop(); }
});

test("idea research fixture acknowledges a background notification without starting another research", async () => {
  const stub = await ideaResearchModel();
  const messages: object[] = [
    { role: "system", content: "<available-deferred-tools>create_idea_research</available-deferred-tools>" },
    { role: "user", content: "/idea-tree-team 旧设置：评估低成本铁催化剂" },
    { role: "assistant", content: "已启动研究思路树，请查看研究思路树卡片。" },
    { role: "user", content: "【本次执行】类型：新任务；request_id：r2" },
    { role: "user", content: JSON.stringify({
      current_request: "<run_contract>\n\nContract:\n[Execution notifications]\n[{\"kind\":\"background\",\"sourceId\":\"research-1\"}]\n</run_contract>",
    }) },
  ];
  try {
    for (const tools of [[{ function: { name: "tool_search" } }], []]) {
      const response = await fetch(`${stub.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ messages, tools }) });
      assert.equal(response.status, 200);
      const message = (await response.json()).choices[0].message;
      assert.match(message.content, /研究思路树已完成/);
      assert.equal(message.tool_calls, undefined);
    }
    assert.deepEqual(stub.requests, []);
  } finally { await stub.stop(); }
});
