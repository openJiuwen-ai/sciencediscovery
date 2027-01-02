// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { schedulerPlugin } from "./plugin.js";
test("default scheduling contribution preserves the task tool, policy, and workflow options", async () => {
  const captured: Array<{ workflow?: unknown; analysisPhase?: unknown }> = [];
  const runSubagent = async (input: { workflow?: unknown; analysisPhase?: unknown }) => {
    captured.push({ workflow: input.workflow, analysisPhase: input.analysisPhase });
    return {
      id: "sub-1",
      sessionId: "sess-1",
      parentTurnId: "run-1",
      status: "completed" as const,
      input: { description: "d", prompt: "p" },
      createdAt: "2026-01-01T00:00:00.000Z",
      steps: [],
      turnCount: 1,
      maxTurns: 10,
      timeoutSeconds: 60,
      model: { id: "m", model: "m", name: "m" },
    };
  };
  const task = schedulerPlugin({
    runSubagent,
    analysisPreflightEnabled: true,
    projectArtifactReadTool: "read_project_artifact",
    workflowProfiles: [{ skillId: "science-research-team", profiles: [{ id: "knowledge", description: "Search and extract" }] }],
  }).create().contribution.tools[0]!;
  assert.equal(task.name, "task");
  const properties = (task.parameters as { properties: Record<string, unknown> }).properties;
  assert.ok("workflow" in properties);
  assert.ok("analysisPhase" in properties);
  assert.match(task.description, /read_project_artifact/);
  await task.execute("call-1", {
    description: "Run stage",
    prompt: "Execute stage",
    analysisPhase: "plan",
    workflow: { skillId: "science-research-team", profiles: ["knowledge"] },
  });
  assert.deepEqual(captured, [{
    workflow: { skillId: "science-research-team", profiles: ["knowledge"] },
    analysisPhase: "plan",
  }]);
  assert.equal(schedulerPlugin({ runSubagent, toolPolicy: { disallowed: ["task"] } }).create().contribution.tools.length, 0);
  assert.equal(schedulerPlugin({}).create().contribution.tools.length, 0);
});
