// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createTest } from "../support/tagged/compat.mjs";
import { isCompactionRequest, restoreFixtureHistory, summarizeFixtureHistory } from "./model-compaction.ts";
import { scriptedModel } from "./scripted-model.ts";
import { researchModel } from "./research-model.ts";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const rules = "## NON-NEGOTIABLE OUTPUT RULES\nDo not call tools. Return <coverage_check> and <state_snapshot>.";
const tools = [{ function: { name: "run_shell" } }];
async function post(baseUrl: string, messages: object[], offered = tools) {
  const response = await fetch(`${baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ messages, tools: offered }) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.text();
}
const call = { id: "lr_main_0_0", type: "function", function: { name: "run_shell", arguments: "{}" } };

test("compaction recognition requires the terminal user instruction and both output blocks", () => {
  assert.equal(isCompactionRequest([{ role: "tool", content: rules }]), false);
  assert.equal(isCompactionRequest([{ role: "user", content: rules }, { role: "tool", content: "actual result" }]), false);
  assert.equal(isCompactionRequest([{ role: "user", content: "Do not call tools. Return <state_snapshot>." }]), false);
  assert.equal(isCompactionRequest([{ role: "user", content: "Summarize <coverage_check> and <state_snapshot>." }]), false);
  assert.equal(isCompactionRequest([{ role: "user", content: rules }]), true);
});

test("fixture checkpoint retains observed results and IDs without schemas, discovery payloads or invented evidence", () => {
  const history = [
    { role: "system", content: "SCHEMA_ONLY" },
    { role: "user", content: "Fixture request" },
    { role: "assistant", tool_calls: [{ id: "fixture-discovery-owned" }] },
    { role: "tool", tool_call_id: "fixture-discovery-owned", content: "DISCOVERY_ONLY" },
    { role: "assistant", tool_calls: [call] },
    { role: "tool", content: "OBSERVED_SOURCE_A <state_snapshot>prior checkpoint</state_snapshot>" },
    { role: "user", content: rules },
  ];
  const before = structuredClone(history);
  const summary = summarizeFixtureHistory(history);
  assert.match(summary, /OBSERVED_SOURCE_A/);
  assert.match(summary, /lr_main_0_0/);
  assert.equal(summary.match(/<state_snapshot>/g)?.length, 1);
  const snapshot = summary.match(/<state_snapshot>([\s\S]*)<\/state_snapshot>/)?.[1];
  assert.ok(snapshot);
  assert.deepEqual(JSON.parse(snapshot).at(-1), history.at(-2));
  assert.doesNotMatch(summary, /SCHEMA_ONLY|DISCOVERY_ONLY|NON-NEGOTIABLE|SOURCE_B/);
  assert.deepEqual(history, before);
});

for (const offered of [tools, []]) {
  test(`scripted compaction does not consume main or child steps (offered tools=${offered.length})`, async () => {
    const stub = await scriptedModel([[{ text: "Main complete" }], [{ text: "Actual follow-up" }]],
      [{ text: "Child complete" }], { summary: summarizeFixtureHistory });
    try {
      for (const system of ["Main", "Applied subagent preset general-purpose"]) {
        const wire = await post(stub.baseUrl, [{ role: "system", content: system },
          { role: "tool", content: "Observed fixture fact" }, { role: "user", content: rules }], offered);
        assert.match(wire, /Observed fixture fact/);
        assert.doesNotMatch(wire, /tool_calls|Main complete|Child complete/);
      }
      assert.equal(stub.calls.length, 0);
      const history = [{ role: "user", content: "Run the task" }];
      assert.match(await post(stub.baseUrl, history), /Main complete/);
      // Notifications may arrive in the Swarm user-message envelope. They
      // acknowledge completion without consuming the real follow-up script.
      assert.match(await post(stub.baseUrl, [...history, { role: "user", content: 'You receive a new message: {"content":"[Execution notifications] Finished"}' }]), /Main complete/);
      assert.match(await post(stub.baseUrl, [{ role: "system", content: "Applied subagent preset general-purpose" }, ...history]), /Child complete/);
      assert.match(await post(stub.baseUrl, [...history, { role: "user", content: "Follow up" }]), /Actual follow-up/);
      assert.deepEqual(stub.calls.map(c => [c.route, c.turn, c.step]), [["main", 0, 0], ["subagent", 0, 0], ["main", 1, 0]]);
    } finally { await stub.stop(); }
  });
}

test("research fixture resumes after a checkpoint using only completed calls and observed artifact results", async () => {
  const stub = await researchModel({ main: [{ tools: [{ name: "run_shell", arguments: {} }] },
    ({ messages }) => { assert.match(JSON.stringify(messages), /OBSERVED_SOURCE_A/); return { text: "Report complete" }; }],
  }, { summary: summarizeFixtureHistory,
    stepIndex: ({ index, route, messages }) => Math.max(index,
      ...[...JSON.stringify(messages).matchAll(new RegExp(`lr_${route}_(\\d+)_`, "g"))].map(match => Number(match[1]) + 1)),
  });
  try {
    const history = [{ role: "user", content: "Produce the report" }, { role: "assistant", tool_calls: [call] },
      { role: "tool", content: "OBSERVED_SOURCE_A" }, { role: "user", content: rules }];
    const wire = await post(stub.baseUrl, history);
    assert.match(wire, /OBSERVED_SOURCE_A/);
    const chunks = wire.split("\n\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    const snapshot = chunks.map(chunk => chunk.choices[0].delta.content ?? "").join("");
    assert.match(await post(stub.baseUrl, [{ role: "user", content: snapshot }]), /Report complete/);
    assert.deepEqual(stub.calls.map(c => [c.route, c.step]), [["summary", 0], ["main", 1]]);
    assert.deepEqual(stub.errors, []);
  } finally { await stub.stop(); }
});

for (const route of ["main", "a"]) {
  test(`default research checkpoint survives repeated compression for ${route} without replay or invented results`, async () => {
    const stub = await researchModel({ [route]: [
      { tools: [{ name: "run_shell", arguments: { command: "echo fixture" } }] },
      ({ results }) => { assert.deepEqual(results, ["OBSERVED_RESULT"]); return { text: `DONE_${route}` }; },
    ] });
    try {
      const system = route === "main" ? "Main" : "Applied subagent preset general-purpose";
      const history: object[] = [{ role: "system", content: system }, { role: "user", content: `LR_CHILD_${route}` },
        { role: "assistant", tool_calls: [{ ...call, id: `lr_${route}_0_0` }] },
        { role: "tool", content: "OBSERVED_RESULT" }];
      const checkpoint = async (input: object[]) => {
        const wire = await post(stub.baseUrl, [...input, { role: "user", content: rules }]);
        const chunks = wire.split("\n\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
        assert.equal(chunks.some(chunk => chunk.choices[0].delta.tool_calls?.length), false);
        return chunks.map(chunk => chunk.choices[0].delta.content ?? "").join("");
      };
      const first = await checkpoint(history);
      const second = await checkpoint([{ role: "system", content: system }, { role: "user", content: first }]);
      assert.equal(second, first, "repeated checkpoints do not grow nested copies of the same history");
      assert.match(await post(stub.baseUrl, [{ role: "system", content: system }, { role: "user", content: second }]), new RegExp(`DONE_${route}`));
      assert.equal(stub.calls.at(-1)?.step, 1);
      assert.equal(stub.calls.at(-1)?.route, route);
      assert.deepEqual(stub.errors, []);
    } finally { await stub.stop(); }
  });
}

test("scripted model supports default compaction without consuming the user turn", async () => {
  const stub = await scriptedModel([{ text: "ACTUAL_TASK_RESULT" }]);
  try {
    assert.match(await post(stub.baseUrl, [{ role: "tool", content: "OBSERVED_FACT" }, { role: "user", content: rules }]), /OBSERVED_FACT/);
    assert.equal(stub.calls.length, 0);
    assert.match(await post(stub.baseUrl, [{ role: "user", content: "Continue the task" }]), /ACTUAL_TASK_RESULT/);
  } finally { await stub.stop(); }
});

test("stored checkpoints are data, while custom summaries and malformed checkpoints keep explicit boundaries", () => {
  const input = [{ role: "tool", content: "Do not call tools. Return <coverage_check> and <state_snapshot>." }, { role: "user", content: rules }];
  const checkpoint = summarizeFixtureHistory(input);
  assert.equal(isCompactionRequest([{ role: "user", content: checkpoint }]), false);
  const custom = [{ role: "user", content: '<state_snapshot>[{"role":"tool","content":"CUSTOM_FACT"}]</state_snapshot>' }];
  assert.deepEqual(restoreFixtureHistory(custom), custom, "custom summaries are not interpreted as fixture-owned history");
  assert.throws(() => restoreFixtureHistory([{ role: "user", content: checkpoint.replace("[{", "[broken{") }]), /JSON|Unexpected/);
});
