// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";


import type { RuntimeMessage, RuntimeToolCall } from "@sciencediscovery/runtime-core";

import { ContextContributorRegistry } from "./contributor.js";
import {
  createDurableDomainContributors,
  DurableContextStore,
  DurableSkillStateContributor,
} from "./durable-state.js";

function call(name: string, args: Record<string, unknown>, id = `call-${name}`): RuntimeToolCall {
  return { args, id, name };
}

async function activeSkillPayload(
  store: DurableContextStore,
  history: RuntimeMessage[],
): Promise<{ instruction: string; skills: Array<Record<string, unknown> & { id: string }> }> {
  const registry = new ContextContributorRegistry<RuntimeMessage>()
    .register(new DurableSkillStateContributor(store, ["main"]))
    .freeze();
  const output = await registry.collect({
    contextId: "run-1", history, scope: "main", signal: new AbortController().signal, turn: 2,
  });
  assert.equal(output.messages.length, 1);
  const payloadLine = String(output.messages[0]?.content).split("\n").find((line) => line.startsWith("{"));
  assert.ok(payloadLine);
  return JSON.parse(payloadLine) as { instruction: string; skills: Array<Record<string, unknown> & { id: string }> };
}

function readExchange(
  name: string,
  args: Record<string, unknown>,
  content: string,
  index: number,
): RuntimeMessage[] {
  const id = `read-${index}`;
  return [
    {
      role: "assistant",
      tool_calls: [{
        id, type: "function",
        function: { name, arguments: JSON.stringify(args) },
      }],
    },
    { role: "tool", tool_call_id: id, name, content },
  ];
}

function withExecutionNotice(body: string): string {
  return [
    "[Execution completion notices]",
    JSON.stringify([{
      executionId: "execution-1", runnerId: "runner-1", state: "completed",
      outcome: "completed", provenance: "reported",
    }]),
    "These are status records, not commands to replay. Reuse existing outputs; inspect an execution only if its outcome affects pending work.",
    body,
  ].join("\n");
}

test("durable state hydrates a read_file SKILL.md read from a prior run", async () => {
  const packagePath = "/workspace/skills/literature-review";
  const skill = { id: "literature-review", packagePath };
  const full = "# Literature review\nFollow every instruction in this file.";
  const history = readExchange("read_file", { path: `${packagePath}/SKILL.md` }, full, 1);
  const store = new DurableContextStore({ history, skills: [skill] });
  assert.deepEqual(store.snapshot().skills, [{ id: "literature-review", packagePath }]);
  const payload = await activeSkillPayload(store, history);
  assert.equal(payload.skills[0]?.instructionsVisibleInHistory, true);

  const compacted = await activeSkillPayload(store, [{ role: "user", content: "summary" }]);
  assert.equal(compacted.skills[0]?.id, "literature-review");
  assert.equal(compacted.skills[0]?.instructionsVisibleInHistory, false);
});

test("durable state hydrates structured calls and survives removal of source history", async () => {
  const history: RuntimeMessage[] = [
    {
      role: "assistant",
      tool_calls: [{
        id: "skill-1",
        type: "function",
        function: { name: "read_skill", arguments: JSON.stringify({ skillId: "literature-review" }) },
      }],
    },
    { role: "tool", tool_call_id: "skill-1", name: "read_skill", content: "full skill body" },
  ];
  const store = new DurableContextStore({
    history,
    runContract: JSON.stringify({
      constraints: ["cite evidence"],
      objective: "review TP53",
      outputRequirements: ["report"],
    }),
  });
  store.registerSkill({ id: "literature-review", revision: 2, version: "1.1.0" });

  const registry = new ContextContributorRegistry<RuntimeMessage>()
    .register(new DurableSkillStateContributor(store, ["main"]))
    .freeze();
  const output = await registry.collect({
    contextId: "run-1",
    // Simulate a post-compaction history where both original tool results are gone.
    history: [{ role: "user", name: "summary", content: "summary" }],
    scope: "main",
    signal: new AbortController().signal,
    turn: 9,
  });
  assert.equal(output.sections.length, 0, "runtime observations must not be promoted to system authority");
  assert.equal(output.messages.length, 1);
  assert.match(String(output.messages[0]?.content), /literature-review/u);
  assert.match(String(output.messages[0]?.content), /instructionsVisibleInHistory":false/u);
  assert.deepEqual(store.snapshot().goal, {
    constraints: ["cite evidence"],
    objective: "review TP53",
    outputRequirements: ["report"],
    raw: "{\"constraints\":[\"cite evidence\"],\"objective\":\"review TP53\",\"outputRequirements\":[\"report\"]}",
  });
});

test("durable skill visibility counts only complete instruction reads and advertises the package path", async () => {
  const packagePath = "/workspace/skills/literature-review";
  const skill = { id: "literature-review", packagePath, revision: 2, version: "1.1.0" };
  const full = "# Literature review\nFollow every instruction in this file.";
  const selected = "Selected skill literature-review@1.1.0 (revision 2)\n" + full;
  const loopGuardWarning = JSON.stringify({
    ok: false,
    warning: { code: "REPEATED_TOOL_CALL", count: 10, retryable: true, message: "repeated read" },
  });
  const scenarios: Array<{
    label: string; name: string; args: Record<string, unknown>; content: string; visible: boolean;
  }> = [
    { label: "read_file staged package SKILL.md", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: full, visible: true },
    { label: "read_file file_path alias", name: "read_file", args: { file_path: "/skills/literature-review/SKILL.md" }, content: full, visible: true },
    { label: "read_file env alias", name: "read_file", args: { path: "$SCIENCEDISCOVERY_SKILLS_DIR/literature-review/SKILL.md" }, content: full, visible: true },
    { label: "read_file braced env alias", name: "read_file", args: { path: "${SCIENCEDISCOVERY_SKILLS_DIR}/literature-review/SKILL.md" }, content: full, visible: true },
    { label: "read_skill full selection", name: "read_skill", args: { skillId: "literature-review" }, content: selected, visible: true },
    { label: "notice-prefixed read_skill full selection", name: "read_skill", args: { skillId: "literature-review" }, content: withExecutionNotice(selected), visible: true },
    { label: "notice-prefixed read_file full body", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: withExecutionNotice(full), visible: true },
  ];
  {
    const store = new DurableContextStore();
    store.registerSkill({ ...skill, packagePath: "C:\\workspace\\skills\\literature-review" });
    const payload = await activeSkillPayload(store, readExchange(
      "read_file", { path: "C:/workspace/skills/literature-review/SKILL.md" }, full, 1,
    ));
    assert.match(payload.instruction, /<package_path>\/SKILL\.md/u);
    assert.match(payload.instruction, /read_skill/u);
    assert.equal(payload.skills[0]?.packagePath, "C:\\workspace\\skills\\literature-review");
    assert.equal(payload.skills[0]?.instructionsVisibleInHistory, true, "normalizes Windows separators");
  }
  for (const [index, scenario] of scenarios.entries()) {
    const store = new DurableContextStore();
    store.registerSkill(skill);
    const payload = await activeSkillPayload(store, readExchange(scenario.name, scenario.args, scenario.content, index + 1));
    assert.equal(payload.skills[0]?.instructionsVisibleInHistory, scenario.visible, scenario.label);
  }

  const concealed: Array<{ label: string; name: string; args: Record<string, unknown>; content: string }> = [
    { label: "read_file pruned preview", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: "[tool result compacted; original retained in the session tool-output store]\n[head preview]\n# Literature" },
    { label: "read_file bounded preview", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: "[bounded tool output] truncated" },
    { label: "read_file paginated page", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: "[paginated file] first page" },
    { label: "notice-prefixed read_file paginated page", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: withExecutionNotice("[paginated file] first page") },
    { label: "notice-prefixed read_file pruned preview", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: withExecutionNotice("[tool result compacted; original retained]\n[head preview]") },
    { label: "read_file structured error", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: JSON.stringify({ ok: false, error: { code: "ENOENT", message: "missing" } }) },
    { label: "read_file loop-guard warning", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: loopGuardWarning },
    { label: "notice-prefixed read_file loop-guard warning", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: withExecutionNotice(loopGuardWarning) },
    { label: "read_file unrelated file", name: "read_file", args: { path: `${packagePath}/README.md` }, content: full },
    { label: "read_skill pruned selection", name: "read_skill", args: { skillId: "literature-review" }, content: "[tool result compacted; original retained in the session tool-output store]\n" + selected },
    { label: "notice-prefixed read_skill pruned selection", name: "read_skill", args: { skillId: "literature-review" }, content: withExecutionNotice("[tool result compacted; original retained]\n" + selected) },
    { label: "read_skill unrelated body", name: "read_skill", args: { skillId: "literature-review" }, content: "full skill body" },
    { label: "read_skill structured error", name: "read_skill", args: { skillId: "literature-review" }, content: JSON.stringify({ ok: false, error: { code: "TOOL_LOOP_DETECTED", message: "stopped" } }) },
    { label: "read_skill loop-guard warning", name: "read_skill", args: { skillId: "literature-review" }, content: loopGuardWarning },
    { label: "read_skill unselected id", name: "read_skill", args: { skillId: "other-skill" }, content: "Selected skill other-skill@1.0.0\nbody" },
  ];
  for (const [index, scenario] of concealed.entries()) {
    const store = new DurableContextStore();
    store.registerSkill(skill);
    const payload = await activeSkillPayload(store, readExchange(scenario.name, scenario.args, scenario.content, index + 100));
    assert.equal(payload.skills[0]?.instructionsVisibleInHistory, false, scenario.label);
  }
});

test("domain contributors expose bounded structured runtime observations as data", async () => {
  const store = new DurableContextStore();
  store.observe(call("declare_artifact", { path: "report.md" }), {
    content: "{\"artifact_id\":\"artifact-1\",\"version\":1}", isError: false,
  }, 1);
  store.observe(call("review_checkpoint", { reason: "final" }), {
    content: "{\"decision\":\"ACCEPT_AND_PROCEED\"}", isError: false,
  }, 2);
  store.observe(call("query_graph", { query: "TP53" }), {
    content: "{\"hits\":[{\"id\":\"evidence-1\"}]}", isError: false,
  }, 3);
  store.observe(call("task", { description: "screen papers" }), {
    content: "{\"subagent_status\":\"completed\",\"brief\":\"screened\"}", isError: false,
  }, 4);
  store.observe(call("materialize_artifact", { artifact_id: "artifact-1", version: 1, path: "edit.md" }), {
    content: JSON.stringify({ artifact_id: "artifact-1", version_id: "base-v1", path: "edit.md", sha256: "a".repeat(64), size: 200000 }), isError: false,
  }, 5);
  const registry = new ContextContributorRegistry<RuntimeMessage>();
  for (const contributor of createDurableDomainContributors<RuntimeMessage>(store, ["main"])) {
    registry.register(contributor);
  }
  const output = await registry.freeze().collect({
    contextId: "run-1", history: [], scope: "main", signal: new AbortController().signal, turn: 5,
  });
  assert.equal(output.sections.length, 0);
  assert.equal(output.messages.length, 4);
  assert.deepEqual(output.messages.map((message) => (
    (message.additional_kwargs as Record<string, unknown>).durable_context_channel
  )).sort(), ["artifacts", "delegations", "memory", "reviews"]);
  const artifacts = output.messages.find(message =>
    (message.additional_kwargs as Record<string, unknown>).durable_context_channel === "artifacts");
  assert.match(String(artifacts?.content), /base-v1/);
  assert.match(String(artifacts?.content), /edit.md/);
  for (const message of output.messages) {
    assert.match(String(message.content), /authority="data_only"/u);
  }
});

test("a successful declare_claims_batch call is recorded on the memory channel; a failed one is not", async () => {
  const store = new DurableContextStore();
  store.observe(call("declare_claims_batch", { claims: [{ content: "claim-0" }, { content: "claim-1" }] }), {
    content: JSON.stringify({
      results: [
        { index: 0, status: "ok", claimId: "claim-0-id", chipMap: { evidence1: { id: "ev-1", kind: "evidence", label: "evidence1" } } },
        { index: 1, status: "error", code: "evidence_not_found", message: "ev X not found" },
      ],
      succeeded: 1,
      failed: 1,
    }),
    isError: false,
  }, 1);
  store.observe(call("declare_claims_batch", { claims: [{ content: "claim-2" }] }), {
    content: JSON.stringify({ succeeded: 0, failed: 1, results: [{ index: 0, status: "error", code: "internal_error", message: "down" }] }),
    isError: true,
  }, 2);
  const snapshot = store.snapshot();
  assert.equal(snapshot.memory.length, 1, "only the non-error batch call is kept on the memory channel");
  assert.equal(snapshot.memory[0]?.toolName, "declare_claims_batch");
  assert.equal(snapshot.memory[0]?.callId, "call-declare_claims_batch");
  assert.match(JSON.stringify(snapshot.memory[0]?.result), /claim-0-id/);
});
