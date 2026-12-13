// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { SessionStore } from "../store.js";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import { capabilityObservationEvent, measureModelInput } from "./capability-observations.js";

test("model input observations count UTF-8 bytes and only deferred names still hidden", () => {
  const tools = [{ name: "read", description: "中文" }];
  const metrics = measureModelInput("中文", tools, new Set(["read", "write"]), 3, "response-1");
  assert.equal(metrics.systemPromptBytes, 6);
  assert.equal(metrics.toolsSchemaBytes, Buffer.byteLength(JSON.stringify(tools), "utf8"));
  assert.equal(metrics.deferredToolCount, 1);
  assert.equal(metrics.disclosedToolCount, 0);
  assert.equal(metrics.selectedSkillCount, 3);
  assert.equal(metrics.visibleToolCount, 1);
  assert.equal(metrics.responseId, "response-1");
  assert.notEqual(measureModelInput("", [], new Set(), 0).requestId, metrics.requestId);
  assert.doesNotMatch(JSON.stringify(metrics), /中文|description/);
  for (const agentId of ["main", "subagent:child"]) {
    assert.deepEqual(capabilityObservationEvent({ type: "model_input", metrics }, agentId), { type: "model.input", agentId, metrics });
    const fallback = { skillId: "review", stage: "available", reason: "import-failed" } as const;
    assert.deepEqual(capabilityObservationEvent({ type: "skill_fallback", fallback }, agentId), { type: "skill.fallback", agentId, fallback });
  }
  assert.equal(capabilityObservationEvent({ type: "turn_start" }, "main"), undefined);
});

test("a disclosed schema leaves the deferred count and is recorded on its own event", () => {
  const deferred = new Set(["read", "write", "query_graph"]);
  const metrics = measureModelInput("prompt", [{ name: "read" }], deferred, 0, "response-1", new Set(["write"]));
  // visible 1 + deferred 1 + disclosed 1 accounts for all three, with no name counted twice.
  assert.equal(metrics.visibleToolCount, 1);
  assert.equal(metrics.deferredToolCount, 1);
  assert.equal(metrics.disclosedToolCount, 1);
  const event = capabilityObservationEvent(
    { type: "tool_schema_disclosed", toolCallId: "call-1", toolName: "write", schemaBytes: 128 }, "main");
  assert.deepEqual(event, { type: "tool.schema_disclosed", agentId: "main",
    toolCallId: "call-1", toolName: "write", schemaBytes: 128 });
});


test("capability observations survive run event persistence and reload", async (context) => {
  const parent = resolve(".tmp/r");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(resolve(parent, "capobs-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const store = new SessionStore(root);
  await store.load();
  const project = await store.createProject("Observations");
  const session = await store.createSession(project.id, "Observations", {}, {}, { allowUnconfiguredModel: true });
  const run = await store.createSessionRun({ sessionId: session.id, prompt: "Observe", settingsSnapshot: store.getSessionSettings(session.id).effective });
  const metrics = measureModelInput("prompt", [], new Set(["task"]), 2);
  for (const agentId of ["main", "subagent:child"]) {
    const event = capabilityObservationEvent({ type: "model_input", metrics }, agentId);
    assert.ok(event);
    await store.appendSessionRunEvent(session.id, run.id, event);
    const fallback = capabilityObservationEvent({ type: "skill_fallback", fallback: { skillId: "review", stage: "used", reason: "compatibility-reader", toolName: "read_skill" } }, agentId);
    assert.ok(fallback);
    await store.appendSessionRunEvent(session.id, run.id, fallback);
  }
  const reloaded = new SessionStore(root);
  await reloaded.load();
  const records = await reloaded.listSessionRunEvents(session.id, run.id);
  assert.equal(records.length, 4);
  const inputs = records.flatMap(record => record.event.type === "model.input" ? [record.event] : []);
  assert.deepEqual(inputs, ["main", "subagent:child"].map(agentId => ({ type: "model.input", agentId, metrics })));
  assert.deepEqual(records.flatMap(record => record.event.type === "skill.fallback" ? [record.event.agentId] : []), ["main", "subagent:child"]);
});
