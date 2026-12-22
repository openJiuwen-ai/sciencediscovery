// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { AgentShellExecution, ShellExecutionResult } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { createWorkspaceTools } from "./workspace.js";
import { buildWorkspaceSystemPrompt } from "./prompt.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});

for (const managed of [false, true]) {
  test(`Python scriptPath is rejected before ${managed ? "managed" : "legacy"} Shell dispatch`, async t => {
    const root = await mkdtemp(resolve(tmpdir(), "sd-script-path-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const calls: string[] = [];
    const execution = { id: "shell", state: "completed" } as AgentShellExecution;
    const tools = createWorkspaceTools(root, {
      enabledConnectorIds: [],
      executePython: async () => { throw new Error("legacy Python tool must not run"); },
      sandboxKindFor: async () => "none",
      executeShell: async code => {
        calls.push(code);
        return { exitCode: 0, createdFiles: [], modifiedFiles: [] } as unknown as ShellExecutionResult;
      },
      ...(managed ? { shellExecutions: {
        start: async (code: string) => { calls.push(code); return execution; },
        wait: async () => execution, get: async () => execution, list: () => [execution],
        logs: async () => ({ chunks: [], nextCursor: 0, truncated: false, retentionTruncated: false }),
        cancel: async () => execution,
      } } : {}),
    });
    const shell = tools.find(tool => tool.name === "run_shell");
    assert.ok(shell);
    for (const name of ["analysis.py", "sample data.PY", "window.pyw"]) {
      await writeFile(resolve(root, name), "s = 'ACCG'\ns = s.upper()\nprint(s)\n");
      const result = await shell.execute("python-script", { scriptPath: name });
      assert.equal(result.isError, true);
      const details = result.details as { error: { code: string; dispatched: boolean; retryable: boolean; field: string; message: string } };
      assert.equal(details.error.code, "INVALID_TOOL_ARGUMENTS");
      assert.equal(details.error.dispatched, false);
      assert.equal(details.error.retryable, true);
      assert.equal(details.error.field, "scriptPath");
      assert.match(details.error.message, /Bash/);
      assert.match(details.error.message, /command/);
      assert.match(details.error.message, /python/);
    }
    assert.deepEqual(calls, [], "Python files never reach either Shell execution path");

    await writeFile(resolve(root, "control.sh"), "printf '%s\\n' \"$@\"\n");
    await shell.execute("bash-script", { scriptPath: "control.sh", arguments: ["two words", "quote'value"] });
    await shell.execute("explicit-python", { command: "python", arguments: ["sample data.PY", "two words"] });
    assert.equal(calls.length, 2);
    assert.match(calls[0]!, /^\/usr\/bin\/bash .*control\.sh' 'two words' 'quote'"'"'value'$/);
    assert.equal(calls[1], "python 'sample data.PY' 'two words'");
  });
}

test("scriptPath guidance consistently separates Bash scripts from explicit Python commands", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("legacy Python tool must not run"); },
    executeShell: async () => { throw new Error("must not dispatch"); },
  });
  const shell = tools.find(tool => tool.name === "run_shell");
  assert.ok(shell);
  const schema = shell.parameters as { properties: { scriptPath: { description?: string } } };
  assert.match(schema.properties.scriptPath.description ?? "", /Bash/);
  assert.match(shell.description, /Bash/);
  const invalid = await shell.execute("invalid", {});
  assert.doesNotMatch(JSON.stringify(invalid), /scriptPath=\\"analysis\.py/);
  assert.match(buildWorkspaceSystemPrompt(), /scriptPath[^.]*Bash/);
});
