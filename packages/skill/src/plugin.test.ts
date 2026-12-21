// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { DurableContextStore } from "@sciencediscovery/context";
import { createPluginScope } from "@sciencediscovery/plugin-sdk";
import { skillPlugin } from "./plugin.js";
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

  const failures: Array<{
    label: string; name: string; args: Record<string, unknown>; content: string; isError?: boolean;
  }> = [
    { label: "pruned preview", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: "[tool result compacted; original retained]\n# full" },
    { label: "paginated page", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: "[paginated file]\n# partial" },
    { label: "error result", name: "read_file", args: { path: `${packagePath}/SKILL.md` }, content: JSON.stringify({ ok: false, error: { code: "ENOENT" } }), isError: true },
    { label: "unrelated file", name: "read_file", args: { path: `${packagePath}/README.md` }, content: "# full instructions" },
  ];
  for (const scenario of failures) {
    assert.deepEqual(await commit(scenario.name, scenario.args, scenario.content, scenario.isError), [], scenario.label);
  }
});
