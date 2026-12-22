// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { SessionRun, Subagent, SubagentBrief } from "../../packages/schema/src/index.js";
import { ownedModelToolNames } from "../../services/api/src/http.fixture.js";
import { nativeArtifactFixture, waitFor } from "../../services/api/src/native-artifact.fixture.js";
import { modelToolText } from "../helpers/swarm-model-result.fixture.js";
import { createTest } from "../support/tagged/compat.mjs";
import { verifySwarmRuntime } from "./swarm-runtime.fixture.js";

const { test, before } = createTest(import.meta.url, {
  tags: ["category:st", "tier:l2", "os:linux", "arch:amd64", "arch:arm64", "model:mock", "swarm:required", "status:external"],
});
before(verifySwarmRuntime);

type ModelMessage = { role: string; content: string; tool_call_id?: string };
type Reply = string | { id: string; name: string; args: Record<string, unknown> };
type TaskSummary = Pick<Subagent, "id" | "status" | "resultValidation" | "structuredResult" | "rawStructuredResult"> & {
  finalText?: string;
  subagent_stop_reason?: string;
  subagent_turn_budget?: { configured: number; effective: number };
};

function modelReply(response: ServerResponse, reply: Reply) {
  const delta = typeof reply === "string" ? { role: "assistant", content: reply } : {
    role: "assistant", tool_calls: [{ index: 0, id: reply.id, type: "function", function: { name: reply.name, arguments: JSON.stringify(reply.args) } }],
  };
  const chunks = [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }];
  response.setHeader("content-type", "text/event-stream");
  response.end(chunks.map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join("") + "data: [DONE]\n\n");
}

const structured: SubagentBrief = {
  goal: "Report the owned calibration measurement.",
  constraints: ["Use the supplied observation."],
  outputRequirements: ["Include the numeric measurement and a unit."],
  collaborationRules: ["Return a compact handoff."],
  outputJsonSchema: { type: "object", required: ["measurement", "unit"], additionalProperties: false,
    properties: { measurement: { type: "number" }, unit: { type: "string" } } },
};

async function setup(t: TestContext, scenario: string, childReplies: Reply[], params: Record<string, unknown> = {}, held = false) {
  const parentPrompt = `Start the delegated calibration case ${scenario}.`;
  const childPrompt = `Perform the child calibration case ${scenario}.`;
  const name = `Owned calibration ${scenario}`;
  const parentFinish = "The parent received the calibration handoff.";
  const taskKey = `owned-task-${scenario}`;
  const parentTurns: ModelMessage[][] = [];
  const childTurns: Array<{ messages: ModelMessage[]; tools: string[] }> = [];
  let taskFailure: Error | undefined;
  let taskSummary: TaskSummary | undefined;
  let release = () => {};
  const barrier = held ? new Promise<void>(done => { release = done; }) : undefined;
  t.after(() => release());
  const api = await nativeArtifactFixture(t, {}, async (body, response) => {
    const messages = body.messages as ModelMessage[] | undefined;
    const user = messages?.findLast(message => message.role === "user")?.content;
    if (!messages || typeof user !== "string" || body.stream === false) return false;
    if (messages.some(message => message.role === "user" && typeof message.content === "string"
      && message.content.includes(childPrompt) && message.content.includes("Workspace ID:"))) {
      const tools = (body.tools as Array<{ function: { name: string } }> | undefined)?.map(tool => tool.function.name) ?? [];
      const reply = childReplies[childTurns.length];
      childTurns.push({ messages, tools });
      if (barrier) await barrier;
      if (!response.destroyed) modelReply(response, reply ?? "Unexpected additional delegate request.");
      return true;
    }
    if (!user.includes(parentPrompt)) return false;
    parentTurns.push(messages);
    if (parentTurns.length === 1) {
      const tools = ownedModelToolNames(body);
      if (tools.filter(tool => tool === "task").length !== 1) {
        taskFailure = new Error(`${scenario}: expected exactly one task tool on the parent's first turn; got ${JSON.stringify(tools)}`);
      } else {
        modelReply(response, { id: taskKey, name: "task", args: { description: name, prompt: childPrompt, ...params } });
        return true;
      }
    } else if (!taskSummary && !taskFailure) {
      const receipt = messages.find(message => message.role === "tool" && message.tool_call_id === taskKey);
      if (receipt) {
        let text = receipt.content;
        try {
          text = await modelToolText(text);
          const value: unknown = JSON.parse(text);
          assert.ok(value && typeof value === "object" && "id" in value && "status" in value, "expected a task summary");
          taskSummary = value as TaskSummary;
        } catch (cause) {
          taskFailure = new Error(`${scenario}: invalid task receipt: ${JSON.stringify(String(text).slice(0, 600))}`, { cause });
        }
      }
    }
    modelReply(response, parentFinish);
    return true;
  });
  const root = `/api/sessions/${api.sessionId}/subagents`;
  const children = async () => await (await api.api.request(root)).json() as Subagent[];
  const finish = async (run: SessionRun) => {
    const result = await api.settle(run, 60_000);
    if (taskFailure) throw taskFailure;
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.ok(taskSummary, `${scenario}: no delegation receipt after ${parentTurns.length} parent turn(s)`);
    return taskSummary;
  };
  const waitForChild = () => waitFor(async () => {
    if (taskFailure) throw taskFailure;
    return childTurns.length;
  }, count => count === 1, 30_000);
  return { ...api, root, children, begin: () => api.start(parentPrompt), finish, release, parentTurns, childTurns, waitForChild };
}

test("a Swarm delegate's valid structured result reaches the parent model and the child record survives reopening Control", async t => {
  const value = { measurement: 7.25, unit: "mL" };
  const f = await setup(t, "structured-pass", [JSON.stringify(value)], { brief: structured });
  const run = await f.begin();
  const receipt = await f.finish(run);
  assert.equal(receipt.status, "completed");
  assert.deepEqual(receipt.structuredResult, value);
  assert.equal(receipt.resultValidation?.status, "passed");
  assert.equal(f.childTurns.length, 1);
  const child = (await f.children())[0];
  assert.ok(child?.contextRef);
  assert.equal(child.id, receipt.id);
  assert.equal(child.parentTurnId, run.id);
  await f.api.stop();
  await f.api.start();
  const read = await f.api.request(`${f.root}/${receipt.id}`);
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), child);
});

test("a Swarm delegate's schema-invalid JSON reaches the parent as validation feedback and retains its original output", async t => {
  const faulty = '{"measurement":"7.25","unit":"mL"}';
  const f = await setup(t, "structured-refusal", [faulty, faulty, faulty], { brief: structured });
  const receipt = await f.finish(await f.begin());
  assert.equal(receipt.resultValidation?.status, "failed");
  assert.match(JSON.stringify(receipt.resultValidation), /measurement/);
  assert.equal(receipt.rawStructuredResult, faulty);
  assert.equal(receipt.structuredResult, undefined);
  const child = (await f.children())[0];
  assert.equal(child?.rawStructuredResult, faulty);
  assert.deepEqual(child?.resultValidation, receipt.resultValidation);
});

test("a JSON array from the actual Swarm child is rejected before object schema validation", async t => {
  const array = '[{"measurement":7.25,"unit":"mL"}]';
  const f = await setup(t, "structured-array", [array, array, array], { brief: structured });
  const receipt = await f.finish(await f.begin());
  assert.equal(receipt.resultValidation?.status, "failed");
  assert.deepEqual(receipt.resultValidation?.errors, ["Subagent final text must be a single JSON object"]);
  assert.equal(receipt.rawStructuredResult, array);
  assert.equal((await f.children())[0]?.structuredResult, undefined);
});

test("a delegated Swarm read receives the selected workspace snapshot and the other parent input stays outside the handoff", async t => {
  const read = { id: "owned-child-file", name: "read_file", args: { path: "inputs/selected.txt" } };
  const f = await setup(t, "selected-handoff", [read, "Selected observation verified."], { inputPaths: ["/workspace/selected.txt", "unavailable.txt"] });
  await f.upload("selected.txt", "Owned selected reading Ω = 11.\n");
  await f.upload("other.txt", "Owned unrelated reading = 83.\n");
  const receipt = await f.finish(await f.begin());
  assert.equal(receipt.finalText, "Selected observation verified.");
  const returned = f.childTurns.at(-1)?.messages.find(message => message.role === "tool" && message.tool_call_id === read.id);
  assert.ok(returned);
  assert.match(await modelToolText(returned.content), /Owned selected reading Ω = 11/u);
  const child = (await f.children())[0];
  assert.deepEqual(child?.handoff?.inputPaths, ["inputs/selected.txt"]);
  assert.deepEqual(child?.handoff?.skippedInputPaths?.map(file => file.path), ["unavailable.txt"]);
  assert.ok(child?.steps.some(step => step.toolName === "read_file" && step.status === "completed"));
});

test("relative aliases for the same calibration input produce one committed Swarm handoff entry", async t => {
  const path = "owned-aliased-input.txt";
  const read = { id: "owned-handoff-manifest", name: "read_file", args: { path: "handoff.json" } };
  const f = await setup(t, "handoff-aliases", [read, "The calibration input has one handoff record."], {
    inputPaths: [path, `./${path}`, `/workspace/${path}`],
  });
  await f.upload(path, "Owned calibration reference\n");
  assert.equal((await f.finish(await f.begin())).status, "completed");
  const [child] = await f.children();
  assert.deepEqual(child?.handoff?.inputPaths, [`inputs/${path}`]);
  assert.equal(child?.handoff?.skippedInputPaths?.length ?? 0, 0);
  const returned = f.childTurns.at(-1)?.messages.find(message => message.role === "tool" && message.tool_call_id === read.id);
  assert.ok(returned);
  assert.match(await modelToolText(returned.content), new RegExp(`inputs/${path.replaceAll(".", "\\.")}`));
});

test("a Swarm child tool allowlist applies to the child model without removing the parent delegation tool", async t => {
  const f = await setup(t, "child-tool-policy", ["Observation recorded without additional tools."], { tools: ["read_file"] });
  const receipt = await f.finish(await f.begin());
  assert.equal(receipt.status, "completed");
  assert.ok(f.childTurns[0]?.tools.includes("read_file"), JSON.stringify(f.childTurns[0]?.tools));
  assert.ok(!f.childTurns[0]?.tools.includes("run_shell"));
  assert.ok(!f.childTurns[0]?.tools.includes("task"));
  assert.equal((await f.children())[0]?.input.tools?.[0], "read_file");
  assert.equal(f.parentTurns.length, 2);
});

test("repeating a child stop while the Swarm provider is waiting leaves one cancelled child receipt and one parent completion", async t => {
  const f = await setup(t, "stop-waiting-child", ["A cancelled provider reply must not be accepted."], {}, true);
  const started = await f.begin();
  await f.waitForChild();
  const child = (await f.children())[0];
  assert.equal(child?.status, "running");
  const stop = `${f.root}/${child!.id}/stop`;
  try {
    const response = await f.api.json(stop, {}, "POST");
    assert.equal(response.status, 200, await response.clone().text());
    const accepted = await response.json();
    const summary = await f.finish(started);
    assert.equal(summary.id, child!.id);
    assert.equal(summary.status, "cancelled");
    const again = await f.api.json(stop, {}, "POST");
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), accepted);
    assert.deepEqual((await f.children()).map(row => [row.id, row.status]), [[child!.id, "cancelled"]]);
    assert.equal(f.parentTurns.length, 2);
  } finally {
    f.release();
  }
});

test("stopping a live Swarm child through a different session is refused while the owning run can still complete", async t => {
  const f = await setup(t, "stop-wrong-owner", ["Owner's child delivered its result."], {}, true);
  const other = await f.api.json(`/api/projects/${f.project.id}/sessions`, { title: "Separate calibration session" }, "POST");
  assert.equal(other.status, 201, await other.clone().text());
  const sibling = await other.json() as { id: string };
  const started = await f.begin();
  try {
    await f.waitForChild();
    const [child] = await f.children();
    assert.equal(child?.status, "running");
    const foreign = `/api/sessions/${sibling.id}/subagents/${child!.id}`;
    assert.equal((await f.api.request(foreign)).status, 404);
    assert.equal((await f.api.json(`${foreign}/stop`, {}, "POST")).status, 404);
    assert.equal((await f.children())[0]?.status, "running");
  } finally {
    f.release();
  }
  const summary = await f.finish(started);
  assert.equal(summary.status, "completed");
  assert.equal(summary.finalText, "Owner's child delivered its result.");
});

test("a Swarm delegate that exceeds its wall-clock budget reports a timeout before its late reply reaches the parent", async t => {
  const late = "Late calibration output after the child deadline.";
  const f = await setup(t, "wall-clock-child", [late], { timeout_seconds: 4 }, true);
  const started = await f.begin();
  try {
    await f.waitForChild();
    const summary = await f.finish(started);
    assert.equal(summary.status, "timed_out");
    assert.doesNotMatch(JSON.stringify(summary), /Late calibration output/u);
    const saved = (await f.children())[0];
    assert.equal(saved?.timeoutSeconds, 4);
    assert.match(saved?.error ?? "", /wall-clock timeout after 4 seconds/);
  } finally {
    f.release();
  }
});

test("a one-turn Swarm delegate returns a budget stop to the parent after the actual workspace tool finishes", async t => {
  const path = "budget-calibration.txt";
  const read = { id: "owned-budget-file", name: "read_file", args: { path } };
  const f = await setup(t, "low-turn-budget", [read, "Extra child model answer."], {
    inputPaths: [path], max_turns: 1, subagent_type: "general",
  });
  await f.upload(path, "Owned reading for the one-turn child.\n");
  const summary = await f.finish(await f.begin());
  assert.equal(summary.status, "timed_out");
  assert.deepEqual(summary.subagent_turn_budget, { configured: 1, effective: 1 });
  assert.equal(summary.subagent_stop_reason, "turn_capped");
  assert.equal(f.childTurns.length, 1);
  const [child] = await f.children();
  assert.equal(child?.turnCount, 1);
  assert.ok(child?.steps.some(step => step.toolName === "read_file" && step.status === "completed"));
});

type DelegationFixture = Awaited<ReturnType<typeof setup>>;

async function parentFile(f: DelegationFixture, path: string, text: string) {
  const target = resolve(f.api.config.dataDir, "projects", f.project.id, "sessions", f.sessionId, "workspace", path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text, "utf8");
}

function handoffBrief(goal: string): SubagentBrief {
  return { goal, constraints: structured.constraints, outputRequirements: structured.outputRequirements,
    collaborationRules: structured.collaborationRules };
}

test("an explicit path in a Swarm brief resolves one nested handoff while an ambiguous basename stays out", async t => {
  const f = await setup(t, "ambiguous-basename", ["The uniquely named handoff path was found."], {
    brief: handoffBrief("Compare readings.csv against /workspace/checks/confirmed.txt in the handed-off material."),
  });
  await parentFile(f, "lab-a/readings.csv", "laboratory A measurements\n");
  await parentFile(f, "lab-b/readings.csv", "laboratory B measurements\n");
  await parentFile(f, "checks/confirmed.txt", "reference independently checked\n");
  const receipt = await f.finish(await f.begin());
  assert.equal(receipt.status, "completed");
  const [child] = await f.children();
  assert.deepEqual(child?.handoff?.inputPaths, ["inputs/checks/confirmed.txt"]);
  assert.deepEqual(child?.handoff?.skippedInputPaths ?? [], []);
  const prompt = f.childTurns[0]?.messages.findLast(message => message.role === "user")?.content;
  assert.match(prompt ?? "", /inputs\/checks\/confirmed\.txt/u);
  assert.doesNotMatch(prompt ?? "", /inputs\/lab-[ab]\/readings\.csv/u);
});

test("Swarm expands a uniquely referenced basename into its committed nested path and records the handed-off bytes", async t => {
  const path = "instrument/run-7/baseline.csv";
  const call = { id: "owned-frozen-read", name: "read_file", args: { path } };
  const f = await setup(t, "unique-basename", [call, "The baseline was checked."], {
    brief: handoffBrief("Read the attached baseline.csv and summarize the calibration reference."),
  });
  await parentFile(f, path, "reference,17.0\n");
  await parentFile(f, "analysis/baseline.csv.bak", "obsolete measurement\n");
  const receipt = await f.finish(await f.begin());
  assert.equal(receipt.finalText, "The baseline was checked.");
  const [child] = await f.children();
  assert.deepEqual(child?.handoff?.inputPaths, [`inputs/${path}`]);
  const returned = f.childTurns.at(-1)?.messages.find(message => message.role === "tool" && message.tool_call_id === call.id);
  assert.ok(returned);
  assert.match(await modelToolText(returned.content), /reference,17\.0/u);
  assert.doesNotMatch(returned.content, /obsolete measurement/u);
});

test("Swarm honors the explicit handoff list even when the brief also names a different parent file", async t => {
  const f = await setup(t, "explicit-handoff-selection", ["Only the selected reading was available."], {
    inputPaths: ["approved.txt"], brief: handoffBrief("For background, the original experiment mentioned background.txt."),
  });
  await f.upload("approved.txt", "This summary was cleared for the handoff.\n");
  await f.upload("background.txt", "Private raw reading retained by the main session.\n");
  assert.equal((await f.finish(await f.begin())).status, "completed");
  const [child] = await f.children();
  assert.deepEqual(child?.handoff?.inputPaths, ["inputs/approved.txt"]);
  const prompt = f.childTurns[0]?.messages.findLast(message => message.role === "user")?.content;
  assert.match(prompt ?? "", /inputs\/approved\.txt/u);
  assert.doesNotMatch(prompt ?? "", /inputs\/background\.txt|Private raw reading/u);
});

test("surrounding whitespace in a Swarm delegate's JSON reply does not alter the validated value", async t => {
  const value = { measurement: 0, unit: "µL" };
  const f = await setup(t, "structured-whitespace", [` \n\t${JSON.stringify(value)} \n`], { brief: structured });
  const receipt = await f.finish(await f.begin());
  assert.equal(receipt.resultValidation?.status, "passed");
  assert.deepEqual(receipt.structuredResult, value);
  assert.equal(receipt.rawStructuredResult, undefined);
  assert.deepEqual((await f.children())[0]?.structuredResult, value);
});

test("standalone fenced JSON passes validation while prose-wrapped fenced JSON is kept raw and never extracted", async t => {
  const value = { measurement: 7.25, unit: "mL" };
  const fenced = ["```json", JSON.stringify(value), "```"].join("\n");
  const passed = await setup(t, "structured-fence-pass", [fenced], { brief: structured });
  const passedReceipt = await passed.finish(await passed.begin());
  assert.equal(passedReceipt.resultValidation?.status, "passed");
  assert.deepEqual(passedReceipt.structuredResult, value);
  assert.equal(passedReceipt.rawStructuredResult, undefined);

  const withProse = ["Measurement summary:", fenced].join("\n");
  const rejected = await setup(t, "structured-fence-prose", [withProse, withProse, withProse], { brief: structured });
  const receipt = await rejected.finish(await rejected.begin());
  assert.equal(receipt.resultValidation?.status, "failed");
  assert.equal(receipt.rawStructuredResult, withProse);
  assert.equal(receipt.structuredResult, undefined);
  assert.equal((await rejected.children())[0]?.rawStructuredResult, withProse);
});

test("cancelling the parent Swarm run also settles its live child without accepting the delayed reply", async t => {
  const delayed = "This child result arrived after its parent was cancelled.";
  const f = await setup(t, "cancel-parent", [delayed], {}, true);
  const run = await f.begin();
  try {
    await f.waitForChild();
    const [initial] = await f.children();
    assert.ok(initial);
    const response = await f.api.json(`/api/sessions/${f.sessionId}/runs/${run.id}/cancel`, {}, "POST");
    assert.ok(response.ok, await response.clone().text());
    assert.equal((await f.settle(run)).status, "cancelled");
    const children = await waitFor(f.children, rows => rows[0]?.status === "cancelled");
    assert.deepEqual(children.map(child => [child.id, child.status]), [[initial.id, "cancelled"]]);
    f.release();
    await f.api.stop();
    await f.api.start();
    const [reopened] = await f.children();
    assert.equal(reopened?.status, "cancelled");
    assert.ok(!JSON.stringify(reopened).includes(delayed));
    assert.equal(f.parentTurns.length, 1);
  } finally { f.release(); }
});
