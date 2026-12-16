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
