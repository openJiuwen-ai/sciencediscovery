// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { DurableContextStore } from "@sciencediscovery/context";
import { createPluginScope } from "@sciencediscovery/plugin-sdk";
import type { RuntimeMessage } from "@sciencediscovery/runtime-core";
import { skillPlugin } from "./plugin.js";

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
test("Skill package can be disabled without constructing a second tool path", async () => {
  const ports = { skills: [], durable: new DurableContextStore(), scope: "main" as const };
  const scope = await createPluginScope([skillPlugin(ports)], ["skill"]);
  assert.deepEqual(scope.contributions, []);
  await scope.start(new AbortController().signal); await scope.dispose();
});
test("empty selection has no Skill context or read tools", async () => {
  const scope = await createPluginScope([skillPlugin({ skills: [], durable: new DurableContextStore(), scope: "reviewer" })]);
  assert.deepEqual(scope.contributions[0]!.tools, []);
  assert.deepEqual(scope.contributions[0]!.contextFactories, []);
  await scope.dispose();
});

test("successful instruction reads register a durable reference with the staged package path", async () => {
  const packagePath = "/workspace/skills/literature-review";
  const skill = {
    id: "literature-review", content: "# instructions", description: "Review literature",
    hash: "hash-1", packagePath, revision: 2, version: "1.1.0", resources: [],
    readResource: (path: string) => ({
      content: "", hash: "hash-1", path, revision: 2, skillId: "literature-review", size: 0,
    }),
  };
  const commit = async (
    name: string, args: Record<string, unknown>, content: string, isError = false,
  ): Promise<Array<{ id: string; packagePath?: string }>> => {
    const durable = new DurableContextStore();
    const scope = await createPluginScope([skillPlugin({ skills: [skill], durable, scope: "main" })]);
    const contribution = scope.contributions[0]!;
    assert.ok(contribution.commitResult);
    await contribution.commitResult({
      call: { id: "read-1", name, args }, content, isError, sequence: 1,
    });
    await scope.dispose();
    return durable.snapshot().skills;
  };

  assert.deepEqual(
    await commit("read_file", { path: `${packagePath}/SKILL.md` }, "# full instructions"),
    [{ id: "literature-review", hash: "hash-1", revision: 2, version: "1.1.0", description: "Review literature", packagePath }],
    "the staged SKILL.md read activates the skill and preserves where to reload it",
  );
  assert.deepEqual(
    await commit("read_file", { path: "$SCIENCEDISCOVERY_SKILLS_DIR/literature-review/SKILL.md" }, "# full instructions"),
    [{ id: "literature-review", hash: "hash-1", revision: 2, version: "1.1.0", description: "Review literature", packagePath }],
    "the environment root alias activates the same skill",
  );
  assert.deepEqual(
    await commit("read_skill", { skillId: "literature-review" }, "Selected skill literature-review@1.1.0 (revision 2)\n# full instructions"),
    [{ id: "literature-review", hash: "hash-1", revision: 2, version: "1.1.0", description: "Review literature", packagePath }],
  );
  assert.deepEqual(
    await commit("read_skill", { skillId: "literature-review" },
      withExecutionNotice("Selected skill literature-review@1.1.0 (revision 2)\n# full instructions")),
    [{ id: "literature-review", hash: "hash-1", revision: 2, version: "1.1.0", description: "Review literature", packagePath }],
    "a complete read_skill result behind the execution notice still registers",
  );
  assert.deepEqual(
    await commit("read_file", { path: `${packagePath}/SKILL.md` }, withExecutionNotice("# full instructions")),
    [{ id: "literature-review", hash: "hash-1", revision: 2, version: "1.1.0", description: "Review literature", packagePath }],
    "a complete read_file result behind the execution notice still registers",
  );

  const loopGuardWarning = JSON.stringify({
    ok: false,
    warning: { code: "REPEATED_TOOL_CALL", count: 10, retryable: true, message: "repeated read" },
  });
  const failures: Array<{
    label: string; name: string; args: Record<string, unknown>; content: string; isError?: boolean;
  }> = [
    { label: "pruned preview", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: "[tool result compacted; original retained]\n# full" },
    { label: "paginated page", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: "[paginated file]\n# partial" },
    { label: "notice-prefixed paginated page", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: withExecutionNotice("[paginated file]\n# partial") },
    { label: "notice-prefixed pruned preview", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: withExecutionNotice("[tool result compacted; original retained]\n# full") },
    { label: "loop-guard warning with isError false", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: loopGuardWarning },
    { label: "notice-prefixed loop-guard warning", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: withExecutionNotice(loopGuardWarning) },
    { label: "error result", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: JSON.stringify({ ok: false, error: { code: "ENOENT" } }), isError: true },
    { label: "unrelated file", name: "read_file", args: { path: `${packagePath}/README.md` }, content: "# full instructions" },
  ];
  for (const scenario of failures) {
    assert.deepEqual(await commit(scenario.name, scenario.args, scenario.content, scenario.isError), [], scenario.label);
  }
});

test("plugin creation fills metadata for a skill hydrated from a prior read_file", async () => {
  const packagePath = "/workspace/skills/literature-review";
  const skill = {
    id: "literature-review", content: "# instructions", description: "Review literature",
    hash: "hash-1", packagePath, revision: 2, version: "1.1.0", resources: [],
    readResource: (path: string) => ({
      content: "", hash: "hash-1", path, revision: 2, skillId: "literature-review", size: 0,
    }),
  };
  const history: RuntimeMessage[] = [{
    role: "assistant",
    tool_calls: [{
      id: "read-1", type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: `${packagePath}/SKILL.md` }) },
    }],
  }, {
    role: "tool", tool_call_id: "read-1", name: "read_file", content: "# full instructions",
  }];
  const durable = new DurableContextStore({ history, skills: [{ id: skill.id, packagePath }] });
  const scope = await createPluginScope([skillPlugin({ skills: [skill], durable, scope: "main" })]);
  assert.deepEqual(durable.snapshot().skills, [{
    id: "literature-review", hash: "hash-1", revision: 2, version: "1.1.0",
    description: "Review literature", packagePath,
  }]);
  await scope.dispose();
});
