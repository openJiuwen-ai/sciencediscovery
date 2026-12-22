// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { Check } from "typebox/value";

import { createWorkspaceTools } from "./workspace.js";

const unusedPython = async (): Promise<never> => { throw new Error("unused"); };

test("watch tools register their schemas and forward every call to the watch service", async () => {
  const calls: unknown[] = [];
  const watch = { id: "watch-1", targetKind: "evolve_run", targetId: "run-1", state: "waiting", deadlineAt: 61_000 };
  const service = {
    create: async (input: unknown) => { calls.push(["create", input]); return watch; },
    list: () => { calls.push(["list"]); return [watch]; },
    pause: async (id: string, paused: boolean) => { calls.push(["pause", id, paused]); return { ...watch, state: paused ? "paused" : "waiting" }; },
    cancel: (id: string) => { calls.push(["cancel", id]); return { ...watch, state: "stopped" }; },
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: unusedPython,
    watches: service,
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(["watch_task", "watch_list", "watch_pause", "watch_cancel"].map((name) => byName.has(name)), [true, true, true, true]);

  const watchTask = byName.get("watch_task")!;
  assert.match(watchTask.description, /end the turn/i);
  assert.match(watchTask.description, /do NOT sleep or poll/i);
  assert.match(watchTask.description, /wakes this Agent once/i);
  assert.equal(Check(watchTask.parameters, { target_kind: "evolve_run", target_id: "run-1" }), true);
  assert.equal(Check(watchTask.parameters, { target_kind: "idea_research", target_id: "research-1", timeout_seconds: 60 }), true);
  assert.equal(Check(watchTask.parameters, { target_kind: "execution", target_id: "exec-1" }), true);
  assert.equal(Check(watchTask.parameters, { target_kind: "bad", target_id: "run-1" }), false);
  assert.equal(Check(watchTask.parameters, { target_kind: "evolve_run", target_id: "" }), false);
  assert.equal(Check(watchTask.parameters, { target_kind: "evolve_run", target_id: "run-1", timeout_seconds: 0 }), false);

  const created = await watchTask.execute("create-watch", { target_kind: "evolve_run", target_id: "run-1", timeout_seconds: 60 });
  assert.deepEqual(created.details, watch);
  assert.equal(created.content[0]?.text, JSON.stringify(watch));

  const listed = await byName.get("watch_list")!.execute("list", {});
  assert.deepEqual(listed.details, [watch]);

  const pauseParameters = byName.get("watch_pause")!.parameters;
  assert.equal(Check(pauseParameters, { watch_id: "watch-1", paused: true }), true);
  assert.equal(Check(pauseParameters, { watch_id: "watch-1" }), false);
  const paused = await byName.get("watch_pause")!.execute("pause", { watch_id: "watch-1", paused: true });
  assert.equal((paused.details as { state: string }).state, "paused");
  const resumed = await byName.get("watch_pause")!.execute("resume", { watch_id: "watch-1", paused: false });
  assert.equal((resumed.details as { state: string }).state, "waiting");

  const cancelled = await byName.get("watch_cancel")!.execute("cancel", { watch_id: "watch-1" });
  assert.equal((cancelled.details as { state: string }).state, "stopped");
  assert.deepEqual(calls, [
    ["create", { targetKind: "evolve_run", targetId: "run-1", timeoutSeconds: 60 }],
    ["list"],
    ["pause", "watch-1", true],
    ["pause", "watch-1", false],
    ["cancel", "watch-1"],
  ]);
});

test("watch tool errors propagate and tools are absent without a watch service", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: unusedPython,
    watches: {
      create: async () => { throw new Error("Watch target evolve_run missing was not found"); },
      list: () => [],
      pause: async () => { throw new Error("Watch not found for this Agent"); },
      cancel: () => { throw new Error("Watch not found for this Agent"); },
    },
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  await assert.rejects(byName.get("watch_task")!.execute("call", { target_kind: "evolve_run", target_id: "missing" }), /was not found/);
  await assert.rejects(byName.get("watch_pause")!.execute("call", { watch_id: "missing", paused: true }), /Watch not found/);
  await assert.rejects(byName.get("watch_cancel")!.execute("call", { watch_id: "missing" }), /Watch not found/);

  const withoutWatches = createWorkspaceTools(process.cwd(), { enabledConnectorIds: [], executePython: unusedPython });
  assert.equal(withoutWatches.some((tool) => tool.name.startsWith("watch_")), false);
});
