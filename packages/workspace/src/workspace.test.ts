// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { Check } from "typebox/value";

import {
  SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
  MAX_SHELL_FOREGROUND_WAIT_MS,
  type ConnectorResult,
  type CreateSkillPackageRequest,
  type Subagent,
  type Environment,
  type NpuJob,
  type PythonExecutionResult,
  type RemoteJob,
  type SandboxKind,
  type ShellExecutionResult,
  type WorkspaceFileProvenance,
} from "@sciencediscovery/schema";

import { createSubagentTools, createWorkspaceTools, filterTools, findWindowsReservedDeviceSegment, isWindowsReservedDeviceName, normalizeWorkspaceRelativePath, sandboxWorkspacePaths, scanWorkspaceWithStatus, subagentFinalText, subagentStopReason, workspaceRelativeCwd } from "./workspace.js";
import { ENVIRONMENT_TOOL_NAMES } from "./environment-tool-names.js";
import { MCP_MODEL_RESULT_MAX_BYTES } from "./mcp-result-view.js";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
  MAX_SUBAGENT_MAX_TURNS,
  MAX_SUBAGENT_TIMEOUT_SECONDS,
} from "@sciencediscovery/orchestration";
import type { AgentTool } from "@sciencediscovery/tools";
import { Type } from "typebox";

test("direct recovery tools describe reachable remote scope and forward consent separately from submission", async () => {
  const calls: unknown[] = [];
  const controller = new AbortController();
  const approved = { authorizationId: "approval", command: "printf hello", cwd: "sub", target: "instance", account: "user", dispatched: false };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => ({}) as PythonExecutionResult,
    directExecution: {
      request: async (...args) => { calls.push(args); return approved; },
      start: async (...args) => { calls.push(args); return { id: "execution", state: "running" }; },
    },
  });
  const consent = tools.find(tool => tool.name === "request_direct_execution")!;
  assert.match(consent.description, /configured, reachable local or remote Runner/);
  assert.match(consent.description, /operation_id pins the Runner/);
  assert.match(consent.description, /Always Allow authorizes a host command like any other action/);
  assert.match(consent.description, /covers later runs and child Agents of the same Session until revoked/);
  assert.match(consent.description, /PATH=\/usr\/bin:\/bin/);
  assert.match(consent.description, /SSH is not provided/);
  const result = await consent.execute("consent-call", { operation_id: "blocked", command: approved.command, cwd: approved.cwd }, controller.signal);
  assert.deepEqual(result.details, approved);
  assert.deepEqual(calls, [[{ operationId: "blocked", runnerId: undefined, command: approved.command, cwd: approved.cwd }, controller.signal, "consent-call"]]);
  calls.length = 0;
  await consent.execute("agent-choice", { runner_id: "remote-1", command: approved.command, cwd: approved.cwd }, controller.signal);
  assert.deepEqual(calls[0], [{ operationId: undefined, runnerId: "remote-1", command: approved.command, cwd: approved.cwd }, controller.signal, "agent-choice"]);
  await tools.find(tool => tool.name === "run_direct_shell")!.execute("new-call", {
    authorization_id: approved.authorizationId, command: approved.command, cwd: approved.cwd, target: approved.target, account: approved.account,
  }, controller.signal);
  assert.deepEqual(calls[1], [{ authorizationId: approved.authorizationId, command: approved.command, cwd: approved.cwd, target: approved.target, account: approved.account }, controller.signal, "new-call"]);
});

test("external workspace Projects expose direct host execution tools while keeping sandbox and execution management", async () => {
  let directCalls = 0;
  const terminal = { id: "job", state: "completed", provenance: "committed" } as import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => ({}) as PythonExecutionResult,
    executeShell: async () => ({}) as ShellExecutionResult,
    workspaceExternalRoot: "/Users/example/project",
    directExecution: {
      request: async () => { directCalls++; return {}; },
      start: async () => { directCalls++; return {}; },
    },
    shellExecutions: {
      start: async () => terminal, wait: async () => terminal, get: async () => terminal, list: () => [terminal],
      logs: async () => ({ chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }), cancel: async () => terminal,
    },
  });
  assert.equal(tools.some((tool) => tool.name === "request_direct_execution"), true);
  assert.equal(tools.some((tool) => tool.name === "run_direct_shell"), true);
  assert.ok(tools.some((tool) => tool.name === "run_shell"));
  assert.ok(tools.some((tool) => tool.name === "execution_status"));
  assert.ok(tools.some((tool) => tool.name === "execution_cancel"));
  assert.equal(directCalls, 0);
});

test("unknown execution model view keeps the underlying error code/cause and safe reason", async () => {
  const execution = {
    id: "execution-unknown", state: "unknown", provenance: "unconfirmed", finalization: "failed",
    error: "Existing execution result could not be committed; retry uses the same result (EIO)",
    observation: { status: "blocked", failureCount: 5,
      lastError: { code: "PROVENANCE_COMMIT_FAILED", cause: "EIO",
        message: "Existing execution result could not be committed; retry uses the same result (EIO)", retryable: false } },
  } as import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => ({}) as PythonExecutionResult,
    shellExecutions: {
      start: async () => execution, wait: async () => execution, get: async () => execution, list: () => [execution],
      logs: async () => ({ chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }), cancel: async () => execution,
    },
  });
  const status = await tools.find((tool) => tool.name === "execution_status")!.execute("status", { execution_id: "execution-unknown", wait_ms: 0 });
  const view = JSON.parse(status.content[0]!.text) as Record<string, unknown>;
  assert.equal(view.state, "unknown");
  assert.equal(view.errorCode, "PROVENANCE_COMMIT_FAILED");
  assert.equal(view.errorCause, "EIO");
  assert.match(String(view.error), /Existing execution result could not be committed/);
  assert.match(String(view.error), /EIO/);
  assert.match(String(view.instruction), /execution_cancel\(execution_id="execution-unknown"\)/);
});

test("run_shell describes PTC batches and the target-specific Windows shell contract", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => ({}) as PythonExecutionResult,
    executeShell: async () => ({}) as ShellExecutionResult,
    mcpTools: [{
      description: "Search arXiv.", displayName: "arXiv: search", execute: async () => ({}),
      inputSchema: { type: "object", properties: {} }, name: "mcp__arxiv__search",
      ptcEligible: true, routing: { keywords: [], mode: "off", priority: 0 }, sourceId: "arxiv", toolId: "search",
    }],
    runnerReadiness: {
      check: async () => ({
        checkedAt: "2026-10-31T00:00:00.000Z", connected: true, ready: true,
        reason: "ready", runnerId: "local", suggestions: [],
      }),
      wait: async () => ({ action: "cancel" }),
    },
  });
  const shell = tools.find((tool) => tool.name === "run_shell")!;
  assert.match(shell.description, /multiple read-only lookups.*ptc_sources.*sd_tools\.batch_call/u);
  assert.match(shell.description, /check_runner capability is authoritative/);
  assert.match(shell.description, /Windows direct-execution Runners use managed Bash/);
  assert.match(shell.description, /cat, grep, head, sed, tail and wc/);
  assert.match(shell.description, /scriptPath only accepts Bash scripts/);
  assert.match(shell.description, /command="python analysis\.py"/);
  const { scriptPath: scriptPathSchema, ptc_sources: ptcSources } = (shell.parameters as {
    properties: Record<"scriptPath" | "ptc_sources", { description?: string }>;
  }).properties;
  const example = ptcSources.description ?? "";
  assert.match(example, /100 units per execution.*per entry.*queries/u);
  assert.match(example, /group queries.*detail="compact".*result\.data\.groups/u);
  assert.match(example, /"result"\]\["warnings"/u);
  assert.match(example, /sd_tools\.list_tools\(\).*same script/u);
  assert.match(example, /"sourceId".*"toolId".*"arguments"/u);
  assert.match(example, /sd_tools\.batch_call\(calls\).*"result".*"ok".*"error"/su);
  assert.match(scriptPathSchema.description ?? "", /Bash script/u);
  assert.match(scriptPathSchema.description ?? "", /command="python analysis\.py"/u);
  assert.match(tools.find((tool) => tool.name === "check_runner")!.description, /platform, Shell, guaranteed utilities/);
});

test("Runner waiting tool documents automatic recovery and retains unresolved-operation compatibility", async () => {
  const calls: string[] = [];
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => ({}) as PythonExecutionResult,
    runnerReadiness: {
      check: async () => { throw new Error("Displaying a wait must not implicitly probe or execute"); },
      wait: async (operationId) => { calls.push(operationId); return { action: "cancel" }; },
    },
  });
  const wait = tools.find(tool => tool.name === "wait_for_runner")!;
  assert.match(wait.description, /readiness failures already pause automatically/);
  assert.match(wait.description, /do not call this tool again for a completed recovery decision/);
  assert.match(wait.description, /never repairs the host, grants permissions, executes or replays code/);
  assert.match(wait.description, /unresolved failures/);
  assert.deepEqual(calls, []);
  await wait.execute("call", { operation_id: "blocked-operation" });
  assert.deepEqual(calls, ["blocked-operation"]);
});

test("normalizeWorkspaceRelativePath preserves nested names within each agent writable root", () => {
  const sessionRoot = resolve(process.cwd(), ".tmp", "session-root");
  const subagentRoot = resolve(sessionRoot, "subagents", "subagent-1");

  assert.equal(normalizeWorkspaceRelativePath(sessionRoot, "e/./f/g.md"), "e/f/g.md");
  assert.equal(normalizeWorkspaceRelativePath(subagentRoot, "outputs/result.csv"), "outputs/result.csv");
  assert.throws(() => normalizeWorkspaceRelativePath(subagentRoot, "../escape.csv"), /escapes the workspace/);
});

test("run-scoped extra tools are injected before the established allow/deny policy", async () => {
  const parameters = Type.Object({});
  const extraTool: AgentTool<typeof parameters> = {
    description: "Run-scoped fixture capability",
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: { ok: true } }),
    label: "Fixture tree view",
    name: "tree_view",
    parameters,
  };
  const options = {
    enabledConnectorIds: [],
    executePython: async () => ({}) as PythonExecutionResult,
    extraTools: [extraTool],
  };
  const allowed = createWorkspaceTools(process.cwd(), {
    ...options,
    toolPolicy: { allowed: ["tree_view"] },
  });
  assert.deepEqual(allowed.map((tool) => tool.name), ["tree_view"]);
  assert.deepEqual((await allowed[0]!.execute("extra-tool", {})).details, { ok: true });

  const denied = createWorkspaceTools(process.cwd(), {
    ...options,
    toolPolicy: { disallowed: ["tree_view"] },
  });
  assert.equal(denied.some((tool) => tool.name === "tree_view"), false);
  // A scheduler contribution must not duplicate host-owned workflow tools.
  const schedulerOptions = { ...options, toolPolicy: { allowed: ["tree_view"] } };
  assert.deepEqual(createSubagentTools(schedulerOptions), []);
});

test("run_shell selects the latest environment by ID and preserves its execution parameters", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-tool-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  let executedCode = "";
  let executedToolCallId = "";
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("legacy tool must not run"); },
    executeShell: async (code, mode, _signal, toolCallId, runnerId, environment): Promise<ShellExecutionResult> => {
      assert.equal(mode, "ephemeral");
      assert.equal(runnerId, "runner-test");
      assert.deepEqual(environment, { environmentId: "env-test", cwd: "analysis" });
      executedCode = code;
      executedToolCallId = toolCallId ?? "";
      return {
        cgroupMode: "none",
        createdFiles: [],
        environmentRevisionId: "test-python",
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        executionId: "execution",
        exitCode: 0,
        finishedAt: new Date().toISOString(),
        kernelId: "ephemeral:execution",
        kernelMode: "ephemeral",
        language: "shell",
        modifiedFiles: [],
        networkPolicy: "none",
        runnerVersion: "test",
        sandbox: "bubblewrap",
        startedAt: new Date().toISOString(),
        stderr: "",
        stdout: "ok",
        workingDirectory: "/workspace",
      };
    },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);
  const schema = tool.parameters as { properties?: Record<string, unknown> };
  assert.equal(schema.properties?.resourceProfileId, undefined);

  const result = await tool.execute("tool-call", { command: "python -m sample", runner_id: "runner-test", environment_id: "env-test", cwd: "analysis" });
  assert.equal(executedCode, "python -m sample");
  assert.equal(executedToolCallId, "tool-call");
  const modelText = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.deepEqual(JSON.parse(modelText.split("\nstdout:\n", 1)[0]!), {
    executionId: "execution", state: "completed", outcome: "succeeded", exitCode: 0, networkPolicy: "none",
    createdFiles: [], modifiedFiles: [],
  });
  assert.match(modelText, /\nstdout:\nok\nstderr:\n$/);
});

test("a command written with the workspace's host path uses the sandbox's /workspace instead", () => {
  const root = "/data/projects/p/sessions/s/workspace";
  assert.equal(
    sandboxWorkspacePaths(root, `cat > ${root}/ols_fit.py << 'EOF'\nprint(1)\nEOF\npython ${root}/ols_fit.py`),
    "cat > /workspace/ols_fit.py << 'EOF'\nprint(1)\nEOF\npython /workspace/ols_fit.py",
  );
  assert.equal(sandboxWorkspacePaths(root, `cd ${root} && ls "${root}"`), `cd /workspace && ls "/workspace"`);
  assert.equal(sandboxWorkspacePaths(`${root}/`, `ls ${root}`), "ls /workspace");
  // Another directory that merely starts with the same characters is not the workspace.
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}2/a`), `ls ${root}2/a`);
  assert.equal(sandboxWorkspacePaths(root, "ls /workspace/a"), "ls /workspace/a");
});

// Seatbelt mounts nothing, so `/workspace` is not a path any command can open
// there: the host path is the spelling that works, and it is left as written
// (#2071).
test("a Seatbelt command keeps the host path, because that backend mounts no /workspace", () => {
  const root = "/Users/x/Library/Application Support/ScienceDiscovery/workspace";
  assert.equal(
    sandboxWorkspacePaths(root, `cat ${root}/notes.md`, "seatbelt"),
    `cat ${root}/notes.md`,
  );
  assert.equal(
    sandboxWorkspacePaths(root, `ls ${root}`, "seatbelt"),
    `ls ${root}`,
  );
  // The mounted-path backends keep the rewrite.
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}`, "bubblewrap"), "ls /workspace");
});

// Backends that mount nothing keep the host path as written. A Windows
// direct-execution Runner (`none`) does not create `/workspace` either, so the
// same rule applies to it (#2071, #2283).
test("a direct-execution command keeps the host path, because that backend mounts no /workspace", () => {
  const root = "/data/projects/p/sessions/s/workspace";
  assert.equal(
    sandboxWorkspacePaths(root, `cat ${root}/notes.md`, "none"),
    `cat ${root}/notes.md`,
  );
  assert.equal(
    sandboxWorkspacePaths(root, `ls ${root}`, "none"),
    `ls ${root}`,
  );
  // An unknown answer still assumes the mounted path, and bubblewrap keeps the rewrite.
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}`), "ls /workspace");
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}`, "bubblewrap"), "ls /workspace");
});

// The Runner's sandbox decides only how a host path is spelled, so run_shell
// asks for it only when the dispatch has one, and a missing answer must not
// hold the dispatch up (#2071).
test("run_shell asks the Runner's sandbox only when a path depends on it, and dispatches without an answer", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-sandbox-kind-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(resolve(root, "analysis.sh"), "echo analysis\n");
  const asked: { runnerId?: string; signal?: AbortSignal }[] = [];
  let answer: SandboxKind | undefined = "seatbelt";
  let probeFails = false;
  const dispatched: string[] = [];
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("run_shell must dispatch through the Shell"); },
    executeShell: async (code): Promise<ShellExecutionResult> => {
      dispatched.push(code);
      return {} as ShellExecutionResult;
    },
    sandboxKindFor: async (runnerId, signal) => {
      asked.push({ runnerId, signal });
      if (probeFails) throw new Error("Runner is unreachable");
      return answer;
    },
  });
  const runShell = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(runShell);
  const run = (params: Record<string, unknown>, signal?: AbortSignal) =>
    runShell.execute("tool-call", params as never, signal, undefined);

  // A relative path is spelled the same by every sandbox, so the Runner is not asked.
  await run({ command: "cat notes.md" });
  assert.deepEqual(asked, []);
  assert.deepEqual(dispatched, ["cat notes.md"]);

  // A host path is spelled for the Runner that will run it, and the run's
  // signal travels with the question.
  const controller = new AbortController();
  await run({ command: `cat '${root}/notes.md'`, runner_id: "remote" }, controller.signal);
  assert.deepEqual(asked, [{ runnerId: "remote", signal: controller.signal }]);
  assert.equal(dispatched[1], `cat '${root}/notes.md'`);

  // A script is addressed by a path as well, so it asks too.
  await run({ scriptPath: "analysis.sh" });
  assert.equal(asked.length, 2);
  assert.match(dispatched[2] ?? "", /^\/usr\/bin\/bash '.*\/analysis\.sh'$/u);

  // Direct execution mounts nothing like Seatbelt does: both the command and
  // the script keep the host path instead of an unresolvable `/workspace`
  // (#2283).
  answer = "none";
  const canonicalScript = await realpath(resolve(root, "analysis.sh"));
  await run({ command: `cat '${root}/notes.md'` });
  await run({ scriptPath: "analysis.sh" });
  assert.equal(dispatched[3], `cat '${root}/notes.md'`);
  assert.equal(dispatched[4], `/usr/bin/bash '${canonicalScript}'`);

  // No answer keeps the mounted-path spelling: a Runner with nothing to say,
  // one that cannot be asked, or a run that was stopped while asking.
  answer = undefined;
  await run({ command: `cat '${root}/notes.md'` });
  probeFails = true;
  const stopped = new AbortController();
  stopped.abort();
  await run({ command: `cat '${root}/notes.md'` }, stopped.signal);
  assert.deepEqual(dispatched.slice(5), ["cat '/workspace/notes.md'", "cat '/workspace/notes.md'"]);
  assert.equal(asked.length, 6);
});

test("workspaceRelativeCwd makes a cwd that names the workspace relative and leaves any other one alone", () => {
  const root = resolve("/data/projects/p/sessions/s/workspace");
  assert.equal(workspaceRelativeCwd(root, undefined), undefined);
  assert.equal(workspaceRelativeCwd(root, "analysis"), "analysis");
  assert.equal(workspaceRelativeCwd(root, root), ".");
  assert.equal(workspaceRelativeCwd(root, `${root}/`), ".");
  assert.equal(workspaceRelativeCwd(root, `${root}/analysis/run1`), "analysis/run1");
  assert.equal(workspaceRelativeCwd(root, "/workspace"), ".");
  assert.equal(workspaceRelativeCwd(root, "/workspace/analysis"), "analysis");
  assert.equal(workspaceRelativeCwd(root, "/etc"), "/etc");
  assert.equal(workspaceRelativeCwd(root, `${root}-other`), `${root}-other`);
});

test("run_shell runs in the workspace when the model passes the workspace's host path as cwd", async (context) => {
  // Keep the fixture outside /workspace: this container checks out the repo under
  // /workspace/worktrees, which otherwise collides with the sandbox path alias.
  const root = await mkdtemp(resolve(tmpdir(), `workspace-cwd-${process.pid}-`));
  context.after(() => rm(root, { force: true, recursive: true }));
  const seen: Array<string | undefined> = [];
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("legacy tool must not run"); },
    executeShell: async (_code, _mode, _signal, _toolCallId, _runnerId, environment): Promise<ShellExecutionResult> => {
      seen.push(environment?.cwd);
      return {
        cgroupMode: "none", createdFiles: [], environmentRevisionId: "test-python", environmentVariables: {},
        executionId: "execution", exitCode: 0, finishedAt: new Date().toISOString(), kernelId: "ephemeral:execution",
        kernelMode: "ephemeral", language: "shell", modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: new Date().toISOString(), stderr: "", stdout: "ok", workingDirectory: "/workspace",
      };
    },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);
  await tool.execute("tool-call-1", { command: "true", cwd: root });
  await tool.execute("tool-call-2", { command: "true", cwd: `${root}/analysis` });
  assert.deepEqual(seen, [".", "analysis"]);
});

test("run_shell missing or dual command/scriptPath returns retryable INVALID_TOOL_ARGUMENTS", async () => {
  let executed = 0;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("legacy tool must not run"); },
    executeShell: async () => {
      executed += 1;
      throw new Error("run_shell must not execute without a single target");
    },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);

  for (const args of [{}, { command: "true", scriptPath: "script.py" }] as const) {
    const result = await tool.execute("shell-args", args as never);
    assert.equal(result.isError, true);
    const details = result.details as { ok: false; error: { code: string; retryable: boolean; message: string } };
    assert.equal(details.error.code, "INVALID_TOOL_ARGUMENTS");
    assert.equal(details.error.retryable, true);
    assert.match(details.error.message, /exactly one of command or scriptPath/);
    assert.match(details.error.message, /no run_python or run_r/);
    assert.match(details.error.message, /scriptPath only accepts Bash scripts/);
    assert.match(details.error.message, /command="python analysis\.py"/);
    assert.doesNotMatch(details.error.message, /scriptPath="analysis\.py"/);
  }
  assert.equal(executed, 0, "invalid argument shapes never reach the shell");
});

test("run_shell answers an out-of-range wait before dispatch and names the bound (#2468 A8)", async () => {
  const max = MAX_SHELL_FOREGROUND_WAIT_MS;
  const legalValues = [0, max, "0", String(max)] as const;
  const illegalValues = [-1, max + 1, max * 2, "abc"] as const;
  for (const wait of [...legalValues, ...illegalValues]) {
    let started = 0;
    let markerWrites = 0;
    const execution = { id: "execution", state: "completed" } as import("@sciencediscovery/schema").AgentShellExecution;
    const tools = createWorkspaceTools(process.cwd(), {
      enabledConnectorIds: [],
      executePython: async () => { throw new Error("legacy tool must not run"); },
      executeShell: async () => { throw new Error("managed path only"); },
      shellExecutions: {
        start: async (code) => {
          started += 1;
          if (code.includes("marker")) markerWrites += 1;
          return execution;
        },
        wait: async () => execution, get: async () => execution, list: () => [execution],
        logs: async () => ({ chunks: [], nextCursor: 0, truncated: false, retentionTruncated: false }), cancel: async () => execution,
      },
    });
    const tool = tools.find((candidate) => candidate.name === "run_shell");
    assert.ok(tool);

    const legal = (legalValues as readonly unknown[]).includes(wait);
    const result = await tool.execute("shell-wait", { command: "printf 'x' >> marker.txt", wait_ms: wait } as never);
    const details = result.details as { error: Record<string, unknown> };
    if (legal) {
      assert.equal(result.isError, false, `wait_ms=${String(wait)} is inside the bound and runs normally`);
      assert.equal(started, 1);
      assert.equal(markerWrites, 1);
      continue;
    }
    assert.equal(result.isError, true, `wait_ms=${String(wait)} is outside the bound`);
    assert.equal(details.error["code"], "INVALID_TOOL_ARGUMENTS");
    assert.equal(details.error["phase"], "validation");
    assert.equal(details.error["dispatched"], false, "nothing reached the Runner");
    assert.equal(details.error["field"], "wait_ms");
    assert.equal(details.error["received"], wait);
    assert.equal(details.error["constraint"], `0..${max}`);
    assert.match(String(details.error["message"]), new RegExp(`0\\.\\.${max}`, "u"));
    assert.match(String(details.error["message"]), /No command was dispatched and no file was written/u);
    assert.equal(started, 0, "an out-of-range wait never dispatches");
    assert.equal(markerWrites, 0, "and writes no marker");
  }
});

test("run_shell's schema still names the bound the execute path enforces (#2468 A8)", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("legacy tool must not run"); },
    executeShell: async () => { throw new Error("not used"); },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);
  const wait = (tool.parameters as { properties: { wait_ms: { description?: string } } }).properties.wait_ms;
  assert.match(wait.description ?? "", new RegExp(`0\\.\\.${MAX_SHELL_FOREGROUND_WAIT_MS}`, "u"),
    "the model still sees the contract in the schema");
  assert.match(wait.description ?? "", /numeric string/u, "and that a numeric string is accepted is stated");
});

test("run_shell's environment_id says when to omit it and where a valid id comes from", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("legacy tool must not run"); },
    executeShell: async () => { throw new Error("not used"); },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);
  const environment = (tool.parameters as { properties: { environment_id: { description?: string } } }).properties.environment_id;
  // Told to pass an id but shown no list, a model invents one ("default") and
  // the Runner fails the whole call as an unknown environment.
  assert.match(environment.description ?? "", /[Oo]mit/u, "the model learns that the system Shell needs no id");
  assert.match(environment.description ?? "", /active external Session selection or global-default external environment.*local Runner.*system Shell sandbox/u,
    "and that active local external defaults take effect before the system Shell");
  assert.match(environment.description ?? "", /Managed Session selection on the local Runner resolves to no environment id, i\.e\., the system Shell sandbox/u,
    "and that Managed mode leaves run_shell on the system Shell sandbox");
  assert.match(environment.description ?? "", /environment_list/u, "and which tool reports real ids");
  assert.match(environment.description ?? "", /never guess/u, "and that an invented id is not an option");
  assert.match(environment.description ?? "", /external Session selection, global-default external environment, or Managed Session selection suppresses an explicit environment_id/u,
    "and that active local Session or Managed selections suppress a passed id");
  assert.doesNotMatch(tool.description, /Choose runner_id and environment_id/u);
});

for (const selection of [
  { name: "legacy local default", localRunnerAllowed: undefined, ids: [] },
  { name: "local and remote", localRunnerAllowed: true, ids: ["runner-1"] },
  { name: "one remote only", localRunnerAllowed: false, ids: ["runner-1"] },
  { name: "multiple remotes", localRunnerAllowed: false, ids: ["runner-1", "runner-2"] },
  { name: "no Runner", localRunnerAllowed: false, ids: [] },
]) {
  test(`Runner tool schemas respect selection: ${selection.name}`, async () => {
    const calls: Array<string | undefined> = [];
    const unused = async (): Promise<never> => { throw new Error("not used"); };
    const tools = createWorkspaceTools(process.cwd(), {
      enabledConnectorIds: [], environments: [],
      localRunnerAllowed: selection.localRunnerAllowed,
      remoteRunners: selection.ids.map((runnerId) => ({ runnerId, hostAlias: runnerId, list: unused, sync: unused })),
      executePython: unused, executeShell: unused,
      environmentManagement: {
        list: async (_signal, runnerId) => { calls.push(runnerId); return []; },
        setup: unused, create: unused, delete: unused, install: unused, uninstall: unused,
      },
    });
    const inputs = {
      run_shell: { command: "echo ok" },
      environment_list: {},
      environment_setup: {},
      environment_create: { name: "analysis", language: "python" },
      environment_delete: { environmentId: "analysis" },
      environment_install: { environmentId: "analysis", packages: ["numpy"], manager: "conda" },
      environment_uninstall: { environmentId: "analysis", packages: ["numpy"] },
    };
    const localAllowed = selection.localRunnerAllowed !== false;
    for (const [name, input] of Object.entries(inputs)) {
      const tool = tools.find((candidate) => candidate.name === name);
      assert.ok(tool, name);
      const schema = tool.parameters as { properties: { runner_id: { description: string } } };
      const description = schema.properties.runner_id.description;
      assert.equal(Check(tool.parameters, input), localAllowed, `${name}: omission follows local selection`);
      assert.equal(Check(tool.parameters, { ...input, runner_id: "" }), false, `${name}: blank ID is invalid`);
      if (localAllowed) assert.match(description, /default: local/);
      else assert.doesNotMatch(description, /default: local/);
      for (const id of selection.ids) {
        assert.ok(description.includes(id), `${name}: allowed ID is visible`);
        assert.ok(Check(tool.parameters, { ...input, runner_id: id }), `${name}: explicit selection is valid`);
      }
      if (!localAllowed && selection.ids.length === 1) {
        assert.match(description, /Pass runner_id="runner-1"; it is the only allowed Runner/);
      } else if (!localAllowed && selection.ids.length === 0) {
        assert.match(description, /No Runner is allowed/);
      }
    }
    const list = tools.find((candidate) => candidate.name === "environment_list")!;
    if (localAllowed) {
      await list.execute("default", {});
      assert.deepEqual(calls, [undefined], "omission preserves the local-default callback contract");
    } else if (selection.ids.length) {
      await list.execute("selected", { runner_id: selection.ids[0] });
      assert.deepEqual(calls, [selection.ids[0]], "explicit Runner is forwarded unchanged");
    }
  });
}

test("get_file_provenance returns the backend record without inferring fields", async () => {
  const timestamp = "2026-08-01T10:00:00.000Z";
  const revision = {
    artifactVersionIds: [],
    createdAt: timestamp,
    fileId: "file-1",
    id: "revision-1",
    modifiedAt: timestamp,
    origin: "unknown" as const,
    path: "legacy.txt",
    projectId: "project-1",
    sessionId: "session-1",
    size: 6,
  };
  const expected: WorkspaceFileProvenance = {
    artifacts: [],
    currentRevision: revision,
    file: {
      createdAt: timestamp,
      currentRevisionId: revision.id,
      id: revision.fileId,
      path: revision.path,
      projectId: revision.projectId,
      sessionId: revision.sessionId,
      sessionTitle: "Legacy Session",
      updatedAt: timestamp,
    },
    lineage: [],
    revisions: [revision],
    sourceSession: { deleted: false, id: "session-1", title: "Legacy Session" },
  };
  let requestedPath = "";
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => ({}) as PythonExecutionResult,
    getFileProvenance: async (path) => {
      requestedPath = path;
      return expected;
    },
  });
  const tool = tools.find((candidate) => candidate.name === "get_file_provenance");
  assert.ok(tool);
  const result = await tool.execute("provenance-call", { path: "legacy.txt" });
  assert.equal(requestedPath, "legacy.txt");
  assert.deepEqual(result.details, expected);
  assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /\"origin\": \"unknown\"/);
});

test("web search and fetch are stable first-class tools when handlers are provided", async () => {
  const calls: string[] = [];
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => ({}) as PythonExecutionResult,
    webFetch: async (toolCallId, url) => {
      calls.push(`${toolCallId}:fetch:${url}`);
      return { content: "page" };
    },
    webSearch: async (toolCallId, query) => {
      calls.push(`${toolCallId}:search:${query}`);
      return { content: "results" };
    },
  });
  const search = tools.find((tool) => tool.name === "web_search");
  const fetch = tools.find((tool) => tool.name === "web_fetch");
  assert.ok(search);
  assert.ok(fetch);
  const searchSchema = search.parameters as {
    properties?: { query?: { description?: string; maxLength?: number; minLength?: number } };
    required?: string[];
  };
  assert.deepEqual(searchSchema.required, ["query"]);
  assert.equal(searchSchema.properties?.query?.minLength, 1);
  assert.equal(searchSchema.properties?.query?.maxLength, 2_000);
  assert.match(searchSchema.properties?.query?.description ?? "", /1 to 2000/);
  assert.equal((searchSchema.properties as Record<string, unknown>).backend, undefined);
  await search.execute("search-call", { query: "TP53" });
  await fetch.execute("fetch-call", { url: "https://example.test" });
  assert.deepEqual(calls, [
    "search-call:search:TP53",
    "fetch-call:fetch:https://example.test",
  ]);
});

test("run_shell executes an existing workspace script without rewriting or path escape", async (context) => {
  const fixtureRoot = resolve(process.cwd(), ".tmp", `workspace-shell-${process.pid}-${Date.now()}`);
  const root = resolve(fixtureRoot, "workspace");
  const subagentRoot = resolve(root, "subagents", "subagent-1");
  await mkdir(resolve(root, "scripts"), { recursive: true });
  await mkdir(subagentRoot, { recursive: true });
  await writeFile(resolve(root, "root script.sh"), "printf '%s\\n' \"$@\"\n");
  await writeFile(resolve(root, "scripts", "child script.sh"), "printf 'child\\n'\n");
  await writeFile(resolve(subagentRoot, "agent script.sh"), "printf 'agent\\n'\n");
  await writeFile(resolve(fixtureRoot, "outside.sh"), "printf 'outside\\n'\n");
  await symlink(resolve(fixtureRoot, "outside.sh"), resolve(root, "outside-link.sh"));
  context.after(() => rm(fixtureRoot, { force: true, recursive: true }));
  const executedCodes: string[] = [];
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    executeShell: async (code): Promise<ShellExecutionResult> => {
      executedCodes.push(code);
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: [],
        environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" },
        executionId: "shell", exitCode: 0,
        finishedAt: timestamp, kernelId: "ephemeral:shell", kernelMode: "ephemeral", language: "shell",
        modifiedFiles: [], networkPolicy: "none", runnerVersion: "test",
        sandbox: "bubblewrap", startedAt: timestamp, stderr: "", stdout: "ok\n",
        workingDirectory: "/workspace",
      };
    },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);
  await tool.execute("shell-root", {
    arguments: ["value with spaces", "quote'value", "", "$HOME; touch never"],
    scriptPath: "root script.sh",
  });
  await tool.execute("shell-child", { scriptPath: "scripts/child script.sh" });
  // Arguments run with a command too: a model that splits `python -c code` is not left running bare `python`.
  await tool.execute("shell-command", { arguments: ["-c", "print('hi')"], command: "python" });
  assert.deepEqual(executedCodes, [
    "/usr/bin/bash '/workspace/root script.sh' 'value with spaces' 'quote'\"'\"'value' '' '$HOME; touch never'",
    "/usr/bin/bash '/workspace/scripts/child script.sh'",
    "python '-c' 'print('\"'\"'hi'\"'\"')'",
  ]);
  await assert.rejects(
    tool.execute("shell-missing", { scriptPath: "missing.sh" }),
    /scriptPath does not exist in an authorized mount/,
  );
  await assert.rejects(
    tool.execute("shell-directory", { scriptPath: "scripts" }),
    /scriptPath must reference a regular file/,
  );
  await assert.rejects(
    tool.execute("shell-call", { scriptPath: "../outside.sh" }),
    /escapes the workspace/,
  );
  await assert.rejects(
    tool.execute("shell-symlink", { scriptPath: "outside-link.sh" }),
    /scriptPath escapes its authorized mount/,
  );

  let subagentCode = "";
  const subagentTools = createWorkspaceTools(subagentRoot, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    executeShell: async (code) => {
      subagentCode = code;
      return {
        cgroupMode: "none", createdFiles: [], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" }, executionId: "subagent-shell", exitCode: 0,
        finishedAt: new Date().toISOString(), kernelId: "persistent:shell", kernelMode: "persistent", language: "shell",
        modifiedFiles: [], networkPolicy: "none", runnerVersion: "test", sandbox: "bubblewrap",
        startedAt: new Date().toISOString(), stderr: "", stdout: "agent\n",
        workingDirectory: "/workspace/subagents/subagent-1",
      };
    },
    readOnlyWorkspaceRoot: root,
  });
  const subagentTool = subagentTools.find((candidate) => candidate.name === "run_shell");
  assert.ok(subagentTool);
  await subagentTool.execute("subagent-script", { scriptPath: "agent script.sh" });
  assert.equal(subagentCode, "/usr/bin/bash '/workspace/subagents/subagent-1/agent script.sh'");
});

test("run_shell rejects non-Bash scriptPath before dispatch and keeps Bash scripts working (#2752)", async (context) => {
  const fixtureRoot = resolve(process.cwd(), ".tmp", `workspace-shell-bash-only-${process.pid}-${Date.now()}`);
  const root = resolve(fixtureRoot, "workspace");
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, "analysis.py"), "s = 'GGCCAT'\nprint(len(s))\n");
  await writeFile(resolve(root, "analysis.R"), "cat('ok\\n')\n");
  await writeFile(resolve(root, "python-tool.sh"), "#!/usr/bin/env python3\nprint('py')\n");
  await writeFile(resolve(root, "analysis.js"), "console.log('js')\n");
  await writeFile(resolve(root, "node-tool.sh"), "#!/usr/bin/env node\nconsole.log('node')\n");
  await writeFile(resolve(root, "analysis script.py"), "s = 'spaces'\n");
  await writeFile(resolve(root, "analysis'script.py"), "s = 'quote'\n");
  await writeFile(resolve(root, "analysis.awk"), "BEGIN {}\n");
  await writeFile(resolve(root, "plain-bash"), "printf 'plain\\n'\n");
  await writeFile(resolve(root, "nested.bash"), "#!/usr/bin/env bash\nprintf 'nested\\n'\n");
  context.after(() => rm(fixtureRoot, { force: true, recursive: true }));
  const executedCodes: string[] = [];
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    executeShell: async (code): Promise<ShellExecutionResult> => {
      executedCodes.push(code);
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: [], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: { HOME: "/tmp", PATH: "/usr/bin" }, executionId: "shell", exitCode: 0,
        finishedAt: timestamp, kernelId: "ephemeral:shell", kernelMode: "ephemeral", language: "shell",
        modifiedFiles: [], networkPolicy: "none", runnerVersion: "test", sandbox: "bubblewrap",
        startedAt: timestamp, stderr: "", stdout: "ok\n", workingDirectory: "/workspace",
      };
    },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);

  for (const [scriptPath, reason, example] of [
    ["analysis.py", /Python script/u, /command="python '\/workspace\/analysis\.py'"/u],
    ["analysis.R", /R script/u, /command="Rscript '\/workspace\/analysis\.R'"/u],
    ["python-tool.sh", /non-Bash interpreter "python3"/u, /command="python '\/workspace\/python-tool\.sh'"/u],
    ["analysis.js", /JavaScript script/u, /command="node '\/workspace\/analysis\.js'"/u],
    ["node-tool.sh", /non-Bash interpreter "node"/u, /command="node '\/workspace\/node-tool\.sh'"/u],
    ["analysis script.py", /Python script/u, /command="python '\/workspace\/analysis script\.py'"/u],
    ["analysis'script.py", /Python script/u, /command="python '\/workspace\/analysis'\\"'\\"'script\.py'"/u],
    ["analysis.awk", /awk script/u, /command="awk -f '\/workspace\/analysis\.awk'"/u],
  ] as const) {
    const rejected = await tool.execute("shell-rejected", { scriptPath });
    assert.equal(rejected.isError, true, `${scriptPath} must be rejected before Bash runs it`);
    const details = rejected.details as { ok: false; error: { code: string; retryable: boolean; phase: string; dispatched: boolean; field?: string; message: string } };
    assert.equal(details.error.code, "INVALID_TOOL_ARGUMENTS");
    assert.equal(details.error.retryable, true);
    assert.equal(details.error.phase, "validation");
    assert.equal(details.error.dispatched, false);
    assert.equal(details.error.field, "scriptPath");
    assert.match(details.error.message, reason);
    assert.match(details.error.message, new RegExp(scriptPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));
    assert.match(details.error.message, /scriptPath only accepts Bash scripts/u);
    assert.match(details.error.message, /No command was dispatched/u);
    assert.match(details.error.message, example);
    if (scriptPath === "analysis.js" || scriptPath === "node-tool.sh") {
      assert.doesNotMatch(details.error.message, /python/iu, "non-Python rejections must not suggest python");
    }
  }
  assert.deepEqual(executedCodes, [], "non-Bash scripts never reach the shell");

  await tool.execute("shell-plain", { arguments: ["a b", "q'v", ""], scriptPath: "plain-bash" });
  await tool.execute("shell-bash", { scriptPath: "nested.bash" });
  assert.deepEqual(executedCodes, [
    "/usr/bin/bash '/workspace/plain-bash' 'a b' 'q'\"'\"'v' ''",
    "/usr/bin/bash '/workspace/nested.bash'",
  ]);
});

test("run_shell rejection guidance preserves Skill aliases and quotes non-Bash paths (#2752)", async (context) => {
  const fixtureRoot = resolve(process.cwd(), ".tmp", `workspace-skill-reject-${process.pid}-${Date.now()}`);
  const root = resolve(fixtureRoot, "workspace");
  const skillRoot = resolve(fixtureRoot, "skill-snapshot");
  await mkdir(resolve(root, "scripts"), { recursive: true });
  await mkdir(resolve(skillRoot, "selected-skill", "scripts"), { recursive: true });
  await writeFile(resolve(root, "scripts", "analysis.py"), "print('workspace')\n");
  await writeFile(resolve(skillRoot, "selected-skill", "scripts", "analysis script.py"), "print('skill')\n");
  context.after(() => rm(fixtureRoot, { force: true, recursive: true }));
  let executed = 0;
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    executeShell: async () => {
      executed += 1;
      throw new Error("non-Bash script must not reach the shell");
    },
    skillPackagesRoot: skillRoot,
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);

  const workspaceRejected = await tool.execute("skill-reject-workspace", { scriptPath: "scripts/analysis.py" });
  const workspaceMessage = (workspaceRejected.details as { error: { message: string } }).error.message;
  assert.match(workspaceMessage, /command="python '\/workspace\/scripts\/analysis\.py'"/u);

  for (const scriptPath of [
    "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill/scripts/analysis script.py",
    "${SCIENCEDISCOVERY_SKILLS_DIR}/selected-skill/scripts/analysis script.py",
    "/skills/selected-skill/scripts/analysis script.py",
  ]) {
    const rejected = await tool.execute("skill-reject", { scriptPath });
    assert.equal(rejected.isError, true);
    const message = (rejected.details as { error: { message: string } }).error.message;
    assert.match(message, /command="python \\"\$\{SCIENCEDISCOVERY_SKILLS_DIR\}\\"\/'selected-skill\/scripts\/analysis script\.py'"/u,
      `${scriptPath} guidance must quote the path and keep the Skills variable expandable`);
  }
  assert.equal(executed, 0);
});

test("run_shell rejection guidance uses the resolved host path for unmounted /workspace aliases (#2752)", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "workspace-no-mount-"));
  const script = resolve(root, "analysis.py");
  await writeFile(script, "print('host')\n");
  context.after(() => rm(root, { force: true, recursive: true }));
  let asked = 0;
  let executed = 0;
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    executeShell: async () => {
      executed += 1;
      throw new Error("non-Bash script must not dispatch");
    },
    sandboxKindFor: async () => {
      asked += 1;
      return "none";
    },
  });
  const tool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(tool);

  const rejected = await tool.execute("no-mount", { scriptPath: "/workspace/analysis.py" });
  assert.equal(rejected.isError, true);
  const message = (rejected.details as { ok: false; error: { message: string } }).error.message;
  const hostPath = await realpath(script);
  const escapedHostPath = hostPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(message, new RegExp(`command="python '${escapedHostPath}'"`, "u"));
  assert.doesNotMatch(message, /command="python '\/workspace\//u, "an unmounted /workspace alias must not be suggested");
  assert.equal(asked, 1);
  assert.equal(executed, 0);
});

test("run_npu_job submits only allowlisted workloads with workspace-scoped inputs", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-npu-${process.pid}-${Date.now()}`);
  await mkdir(resolve(root, "antibody_pipeline"), { recursive: true });
  await writeFile(resolve(root, "antibody_pipeline", "config.json"), "{}\n");
  context.after(() => rm(root, { force: true, recursive: true }));
  const submitted: unknown[] = [];
  const declaredArtifacts: string[] = [];
  const job: NpuJob = {
    createdAt: "2026-01-01T00:00:00.000Z",
    createdFiles: ["antibody_pipeline/runs/run-1/01_rfdiffusion/output_000000.pdb"],
    id: "npu-job-1",
    inputs: { configPath: "antibody_pipeline/config.json" },
    logs: { stderr: "", stdout: "queued", truncated: false },
    sessionId: "session-1",
    state: "queued",
    updatedAt: "2026-01-01T00:00:00.000Z",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: root,
  };
  const tools = createWorkspaceTools(root, {
    declareArtifact: async (input) => {
      declaredArtifacts.push(input.path);
      return {
        artifact: {
          createdAt: "2026-01-01T00:00:00.000Z",
          createdInSessionId: "session-1",
          createdInSessionTitle: "test session",
          currentVersion: 1,
          id: `artifact-${declaredArtifacts.length}`,
          kind: "structure",
          logicalName: input.path,
          name: input.path,
          origin: "llm_declared",
          projectId: "project-1",
          sessionId: "session-1",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        version: {
          artifactId: `artifact-${declaredArtifacts.length}`,
          content: { hash: "hash", size: 1 },
          createdAt: "2026-01-01T00:00:00.000Z",
          executionRunIds: [],
          id: `version-${declaredArtifacts.length}`,
          inputArtifactVersionIds: [],
          mediaType: "chemical/x-pdb",
          projectId: "project-1",
          sessionId: "session-1",
          sourcePath: input.path,
          version: 1,
        },
      };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    npuBroker: {
      cancel: async () => job,
      get: async () => job,
      listWorkloads: async () => [
        { description: "probe", id: "npu.smoke_test", label: "Smoke", phase: "builtin", requiresEnvironmentRevision: true },
        { description: "protenix", id: "antibody.protenix.v1", label: "Protenix", phase: "builtin", requiredInputs: ["configPath"], requiresEnvironmentRevision: true },
        { description: "custom", id: "project.custom.v1", label: "Custom", phase: "project", requiredInputs: ["configPath"] },
      ],
      logs: async () => job.logs,
      result: async () => ({ job: { ...job, state: "succeeded" } }),
      submit: async (input) => {
        submitted.push(input);
        return job;
      },
    },
  });
  const tool = tools.find((candidate) => candidate.name === "run_npu_job");
  assert.ok(tool);
  assert.match(tool.name, /^[a-zA-Z0-9_-]+$/);
  assert.equal(JSON.stringify(tool.parameters).includes("environment_revision_id"), false);
  await assert.rejects(tool.execute("legacy-revision", { operation: "submit", environment_revision_id: "old" } as never), /use environment_id/);

  const workloads = await tool.execute("npu-list", { operation: "list_workloads" });
  assert.doesNotMatch(workloads.content[0]?.type === "text" ? workloads.content[0].text : "", /antibody\.pipeline\.v1/);
  assert.match(workloads.content[0]?.type === "text" ? workloads.content[0].text : "", /antibody\.protenix\.v1/);
  await tool.execute("npu-submit", {
    config_path: "/workspace/antibody_pipeline/config.json",
    environment_id: "env-antibody",
    operation: "submit",
    workload_id: "antibody.protenix.v1",
  });
  assert.deepEqual(submitted, [{
    environmentId: "env-antibody",
    inputs: { configPath: "antibody_pipeline/config.json" },
    workloadId: "antibody.protenix.v1",
  }]);
  submitted.length = 0;
  await tool.execute("npu-submit-protenix", {
    config_path: "/workspace/antibody_pipeline/config.json",
    environment_id: "env-protenix",
    operation: "submit",
    workload_id: "antibody.protenix.v1",
  });
  assert.deepEqual(submitted, [{
    environmentId: "env-protenix",
    inputs: { configPath: "antibody_pipeline/config.json" },
    workloadId: "antibody.protenix.v1",
  }]);
  submitted.length = 0;
  await tool.execute("npu-submit-custom", {
    config_path: "/workspace/antibody_pipeline/config.json",
    operation: "submit",
    workload_id: "project.custom.v1",
  });
  assert.deepEqual(submitted, [{
    inputs: { configPath: "antibody_pipeline/config.json" },
    workloadId: "project.custom.v1",
  }]);
  await assert.rejects(
    tool.execute("npu-escape", {
      config_path: "../outside.json",
      operation: "submit",
      workload_id: "antibody.protenix.v1",
    }),
    /escapes the workspace/,
  );
  await assert.rejects(
    tool.execute("npu-unsupported", { operation: "submit", workload_id: "custom.raw_shell" }),
    /Unsupported NPU workload/,
  );
  const result = await tool.execute("npu-result", { job_id: "npu-job-1", operation: "result" });
  const resultText = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(resultText, /createdFiles/);
  assert.match(resultText, /artifacts/);
  assert.doesNotMatch(resultText, /session-1|workspaceRoot|configPath|"logs"/);
  assert.deepEqual(declaredArtifacts, ["antibody_pipeline/runs/run-1/01_rfdiffusion/output_000000.pdb"]);
});

test("run_npu_job result branch forwards declared artifacts to observeNpuJob, omitting failed declarations", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-npu-observe-${process.pid}-${Date.now()}`);
  await mkdir(resolve(root, "antibody_pipeline"), { recursive: true });
  await writeFile(resolve(root, "antibody_pipeline", "config.json"), "{}\n");
  context.after(() => rm(root, { force: true, recursive: true }));
  const observed: Array<{ jobId: string; artifacts: Array<{ artifact_id: string; path: string; version: number }> }> = [];
  const job: NpuJob = {
    createdAt: "2026-01-01T00:00:00.000Z",
    createdFiles: ["outputs/predictions.csv", "outputs/broken.bin"],
    id: "npu-job-1",
    inputs: { configPath: "antibody_pipeline/config.json" },
    logs: { stderr: "", stdout: "", truncated: false },
    sessionId: "session-1",
    state: "succeeded",
    updatedAt: "2026-01-01T00:01:00.000Z",
    workloadId: "antibody.protenix.v1",
    workspaceRoot: root,
  };
  const tools = createWorkspaceTools(root, {
    declareArtifact: async (input: { path: string }) => ({
      artifact: {
        createdAt: "2026-01-01T00:00:00.000Z",
        createdInSessionId: "session-1",
        createdInSessionTitle: "test",
        currentVersion: 1,
        id: input.path === "outputs/predictions.csv" ? "art-ok" : "art-broken",
        kind: "dataset",
        logicalName: input.path,
        name: input.path,
        origin: "llm_declared",
        projectId: "project-1",
        sessionId: "session-1",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      version: {
        artifactId: input.path === "outputs/predictions.csv" ? "art-ok" : "art-broken",
        content: { hash: "hash", size: 1 },
        createdAt: "2026-01-01T00:00:00.000Z",
        executionRunIds: [],
        id: "version-1",
        inputArtifactVersionIds: [],
        mediaType: "text/csv",
        projectId: "project-1",
        sessionId: "session-1",
        sourcePath: input.path,
        version: 1,
      },
    }),
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    npuBroker: {
      cancel: async () => job,
      get: async () => job,
      listWorkloads: async () => [
        { description: "protenix", id: "antibody.protenix.v1", label: "Protenix", phase: "builtin", requiredInputs: ["configPath"] },
      ],
      logs: async () => job.logs,
      // Force the broken file's declaration to fail so the result branch
      // produces a mixed ok / not-ok artifacts array. The success artifact
      // alone must reach observeNpuJob.
      result: async () => ({ job: { ...job, createdFiles: ["outputs/predictions.csv", "outputs/missing.bin"] } }),
      submit: async () => job,
    },
    observeNpuJob: (job: NpuJob, artifacts: Array<{ artifact_id: string; path: string; version: number }>) => {
      observed.push({
        artifacts: artifacts.map((artifact) => ({ artifact_id: artifact.artifact_id, path: artifact.path, version: artifact.version })),
        jobId: job.id,
      });
    },
  } as unknown as Parameters<typeof createWorkspaceTools>[1]);
  const tool = tools.find((candidate) => candidate.name === "run_npu_job");
  assert.ok(tool);
  // First: both files declare successfully → both forwarded.
  await tool.execute("npu-result", { job_id: "npu-job-1", operation: "result" });
  assert.equal(observed.length, 1);
  assert.equal(observed[0]!.jobId, "npu-job-1");
  assert.deepEqual(observed[0]!.artifacts, [
    { artifact_id: "art-ok", path: "outputs/predictions.csv", version: 1 },
    { artifact_id: "art-broken", path: "outputs/missing.bin", version: 1 },
  ]);
  // Second call: drop declareArtifact entirely → still fires with empty list
  // (the recorder is what decides whether to mirror; the workspace must not
  // crash on the absent option).
  const noDeclare = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    npuBroker: {
      cancel: async () => job,
      get: async () => job,
      listWorkloads: async () => [
        { description: "protenix", id: "antibody.protenix.v1", label: "Protenix", phase: "builtin", requiredInputs: ["configPath"] },
      ],
      logs: async () => job.logs,
      result: async () => ({ job }),
      submit: async () => job,
    },
    observeNpuJob: (job: NpuJob, artifacts: Array<{ artifact_id: string; path: string; version: number }>) => {
      observed.push({
        artifacts: artifacts.map((artifact) => ({ artifact_id: artifact.artifact_id, path: artifact.path, version: artifact.version })),
        jobId: job.id,
      });
    },
  } as unknown as Parameters<typeof createWorkspaceTools>[1]);
  const noDeclareTool = noDeclare.find((candidate) => candidate.name === "run_npu_job");
  assert.ok(noDeclareTool);
  await noDeclareTool.execute("npu-result-2", { job_id: "npu-job-1", operation: "result" });
  assert.equal(observed.length, 2);
  assert.equal(observed[1]!.artifacts.length, 0);
});

test("read_file pages a large file instead of returning it whole", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-read-page-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(resolve(root, "big.log"), Array.from({ length: 20_000 }, (_, index) => `line-${index + 1}`).join("\n"));

  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const read = tools.find((candidate) => candidate.name === "read_file");
  assert.ok(read);

  const first = await read.execute("read-page-1", { path: "big.log" });
  const firstText = first.content[0]?.type === "text" ? first.content[0].text : "";
  assert.equal(first.bounded, true, "read_file bounds its own output");
  assert.ok(Buffer.byteLength(firstText, "utf8") <= 50 * 1_024, `page is ${Buffer.byteLength(firstText, "utf8")} bytes`);
  assert.match(firstText, /^\[paginated file] big\.log lines 1-2000 \(/);
  assert.match(firstText, /Continue with read_file\(path="big\.log", offset=2001\)\./);
  assert.equal(firstText.includes("line-2000\n"), true);
  assert.equal(firstText.includes("line-2001"), false, "the omitted tail is not in this result");

  const second = await read.execute("read-page-2", { limit: 5, offset: 2_001, path: "big.log" });
  const secondText = second.content[0]?.type === "text" ? second.content[0].text : "";
  assert.match(secondText, /^\[paginated file] big\.log lines 2001-2005 \(/);
  assert.equal(secondText.endsWith("line-2001\nline-2002\nline-2003\nline-2004\nline-2005\n"), true);
});

test("file tools take a path written with the workspace's host path or /workspace", async (context) => {
  // JiuwenSwarm tells the model its project directory by the host path; observed: read_file(<host workspace>/notes.md).
  // Keep the fixture outside /workspace for the same reason as the cwd fixture above.
  const root = await mkdtemp(resolve(tmpdir(), `workspace-read-absolute-${process.pid}-`));
  context.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(resolve(root, "notes.md"), "hello from the workspace\n");
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const read = tools.find((candidate) => candidate.name === "read_file")!;
  const text = async (path: string) => {
    const result = await read.execute("read", { path });
    return result.content[0]?.type === "text" ? result.content[0].text : "";
  };
  assert.match(await text(resolve(root, "notes.md")), /hello from the workspace/);
  assert.match(await text("/workspace/notes.md"), /hello from the workspace/);
  await assert.rejects(read.execute("outside", { path: "/etc/hostname" }), /non-empty and relative/);
  await assert.rejects(read.execute("root", { path: root }), /non-empty and relative/);
});

test("read_file returns metadata for a binary file and never its bytes", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-read-binary-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    Buffer.alloc(2_048, 0x5a),
  ]);
  await writeFile(resolve(root, "plot.png"), png);
  // A PDB structure is plain ASCII and must stay readable as text.
  await writeFile(resolve(root, "5FHC.pdb"), "HEADER    HYDROLASE   5FHC\nATOM      1  N   MET A   1\nEND\n");

  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const read = tools.find((candidate) => candidate.name === "read_file");
  assert.ok(read);

  const binary = await read.execute("read-binary", { path: "plot.png" });
  const binaryText = binary.content[0]?.type === "text" ? binary.content[0].text : "";
  assert.match(binaryText, /attached to the next model request/);
  assert.match(binaryText, /\[\[sd-vision-image:[0-9a-f-]{36}\]\]/);
  assert.equal(binaryText.includes(png.toString("base64").slice(0, 24)), false, "no base64 body");
  assert.equal(binaryText.includes("ZZZZZZZZ"), false, "no raw body");

  await writeFile(resolve(root, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]));
  const opaque = await read.execute("read-opaque", { path: "blob.bin" });
  const opaqueText = opaque.content[0]?.type === "text" ? opaque.content[0].text : "";
  const payload = JSON.parse(opaqueText) as { binary: boolean; mediaType: string; size: number };
  assert.equal(payload.binary, true);
  assert.equal(payload.size, 6);

  const structure = await read.execute("read-pdb", { path: "5FHC.pdb" });
  assert.equal(
    structure.content[0]?.type === "text" ? structure.content[0].text : "",
    "HEADER    HYDROLASE   5FHC\nATOM      1  N   MET A   1\nEND\n",
    "a PDB file is read as text, not rejected as binary",
  );
});

test("read_file extracts text from a binary PDF instead of sending the model to run_shell", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-read-pdf-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  context.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(resolve(root, "paper.pdf"), Buffer.from("JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAyMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0OCAvRmlsdGVyIC9GbGF0ZURlY29kZSA+PgpzdHJlYW0KeJxzClHQdzNUMDRSCElTMDJQMDQwUAhJUdDwSM3JyVcIcHHTVAjJUnANAQC7Qwm7CmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMDY0IDAwMDAwIG4gCjAwMDAwMDAxMjEgMDAwMDAgbiAKMDAwMDAwMDI0NyAwMDAwMCBuIAowMDAwMDAwMzY2IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDM2CiUlRU9GCg==", "base64"));
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const read = tools.find((candidate) => candidate.name === "read_file");
  assert.ok(read);
  const result = await read.execute("read-pdf", { path: "paper.pdf" });
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.match(text, /Hello PDF/);
  assert.doesNotMatch(text, /run_shell/);
});

test("read_artifact forwards pagination and keeps a binary version out of model text", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const artifact = {
    createdAt: "2026-08-28T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Structure session",
    currentVersion: 1,
    id: "artifact-1",
    kind: "other" as const,
    logicalName: "structure",
    name: "structure",
    origin: "llm_declared" as const,
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-08-28T00:00:00.000Z",
  };
  const version = {
    artifactId: "artifact-1",
    content: { hash: "hash-1", size: 4_096 },
    createdAt: "2026-08-28T00:00:00.000Z",
    executionRunIds: [],
    id: "version-1",
    inputArtifactVersionIds: [],
    mediaType: "image/png",
    projectId: "project-1",
    sessionId: "session-1",
    version: 1,
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    readArtifact: async (input) => {
      requests.push(input);
      return {
        artifact,
        binary: true,
        encoding: "binary" as const,
        mediaType: "image/png",
        size: 4_096,
        truncated: false,
        version,
      };
    },
  });
  const read = tools.find((candidate) => candidate.name === "read_artifact");
  assert.ok(read);

  const schema = read.parameters as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(schema.properties).sort(), ["artifact_id", "limit", "name", "offset", "version"]);

  const result = await read.execute("read-artifact", { limit: 500, name: "structure", offset: 1_001 });
  assert.deepEqual(requests, [{ limit: 500, name: "structure", offset: 1_001 }]);
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  const payload = JSON.parse(text) as { binary: boolean; content?: string; encoding: string };
  assert.equal(payload.binary, true);
  assert.equal(payload.encoding, "binary");
  assert.equal("content" in payload, false, "a binary version carries no body");
});

test("read_file can fall back to a read-only parent workspace", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-read-private-${process.pid}-${Date.now()}`);
  const parent = resolve(process.cwd(), ".tmp", `workspace-read-parent-${process.pid}-${Date.now()}`);
  await mkdir(resolve(root, "notes"), { recursive: true });
  await mkdir(resolve(parent, "final"), { recursive: true });
  await writeFile(resolve(root, "notes/private.md"), "private\n");
  await writeFile(resolve(parent, "final/summary.md"), "parent\n");
  context.after(() => rm(root, { force: true, recursive: true }));
  context.after(() => rm(parent, { force: true, recursive: true }));

  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    readOnlyWorkspaceRoot: parent,
  });
  const read = tools.find((candidate) => candidate.name === "read_file");
  const list = tools.find((candidate) => candidate.name === "list_files");
  assert.ok(read);
  assert.ok(list);

  const privateResult = await read.execute("read-private", { path: "/workspace/notes/private.md" });
  assert.equal(privateResult.content[0]?.type === "text" ? privateResult.content[0].text : "", "private\n");
  const parentResult = await read.execute("read-parent", { path: "/parent_workspace/final/summary.md" });
  assert.equal(parentResult.content[0]?.type === "text" ? parentResult.content[0].text : "", "parent\n");
  const mountedParentResult = await read.execute("read-mounted-parent", { path: "/workspace/final/summary.md" });
  assert.equal(mountedParentResult.content[0]?.type === "text" ? mountedParentResult.content[0].text : "", "parent\n");
  const fallbackResult = await read.execute("read-fallback", { path: "final/summary.md" });
  assert.equal(fallbackResult.content[0]?.type === "text" ? fallbackResult.content[0].text : "", "parent\n");

  const listResult = await list.execute("list", {});
  const listText = listResult.content[0]?.type === "text" ? listResult.content[0].text : "";
  assert.match(listText, /Writable workspace:\nnotes\/private\.md/);
  assert.match(listText, /Read-only parent workspace:\nfinal\/summary\.md/);
});

test("artifact download and PDF extraction are separate tools", async () => {
  const calls: string[] = [];
  const tools = createWorkspaceTools(process.cwd(), {
    artifactDownload: async () => {
      calls.push("download");
      return {
        bytesDownloaded: 42,
        candidateId: "candidate",
        finalPath: "downloads/paper.pdf",
        jobId: "job",
        planId: "plan",
        sourceId: "arxiv",
        sourceRecordId: "1234.5678",
        status: "completed",
      };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    paperExtractPdf: async () => {
      calls.push("extract");
      return { paperAcquisitionId: "paper", textPath: "papers/paper/analysis/text.md" };
    },
  });

  const download = tools.find((candidate) => candidate.name === "artifact_download");
  const extract = tools.find((candidate) => candidate.name === "paper_extract_pdf");
  assert.ok(download);
  assert.ok(extract);
  assert.match(download.description, /does not extract/i);
  await download.execute("download-call", { candidateId: "candidate", mcpInvocationId: "invocation" });
  assert.deepEqual(calls, ["download"]);
  await extract.execute("extract-call", { artifactJobId: "job" });
  assert.deepEqual(calls, ["download", "extract"]);
  await extract.execute("extract-upload", { path: "enzyme_paper.pdf" });
  assert.deepEqual(calls, ["download", "extract", "extract"]);
  await assert.rejects(extract.execute("extract-none", {}), /exactly one/);
  await assert.rejects(extract.execute("extract-both", { artifactJobId: "job", path: "a.pdf" }), /exactly one/);
  assert.equal(calls.length, 3);
});

test("project artifact tools declare, list, and read catalog entries", async () => {
  const calls: unknown[] = [];
  const aliasWorkspace = resolve(process.cwd(), ".tmp", `artifact-alias-${Date.now()}`);
  const artifact = {
    createdAt: "2026-01-01T00:00:00.000Z",
    createdInSessionId: "session-1",
    createdInSessionTitle: "Analysis",
    currentVersion: 1,
    id: "artifact-1",
    kind: "other" as const,
    logicalName: "result",
    name: "result",
    origin: "llm_declared" as const,
    projectId: "project-1",
    sessionId: "session-1",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const version = {
    artifactId: artifact.id,
    content: { hash: "a".repeat(64), size: 2 },
    createdAt: artifact.createdAt,
    executionRunIds: [],
    id: "version-1",
    inputArtifactVersionIds: [],
    mediaType: "application/octet-stream",
    projectId: artifact.projectId,
    sessionId: artifact.sessionId,
    sourcePath: "outputs/result",
    version: 1,
  };
  const foreignArtifact = {
    ...artifact,
    createdInSessionId: "session-0",
    createdInSessionTitle: "Earlier work",
    id: "artifact-foreign",
  };
  const foreignVersion = { ...version, artifactId: foreignArtifact.id, id: "version-4", version: 4 };
  const tools = createWorkspaceTools(process.cwd(), {
    declareArtifact: async (input) => {
      calls.push(input);
      if (input.path === "outputs/alias") assert.equal(await readFile(resolve(aliasWorkspace, input.path), "utf8"), "existing output");
      if (input.path === "outputs/missing") throw new Error("missing file");
      if (input.path === "outputs/continued") {
        return {
          artifact: foreignArtifact,
          continuedFrom: { sessionId: "session-0", sessionTitle: "Earlier work", version: 3 },
          version: foreignVersion,
        };
      }
      if (input.path === "outputs/warned") {
        return { artifact, unverifiedCitations: ["https://unread.example/x"], version };
      }
      return { artifact, version };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    listArtifacts: async () => [artifact],
    readArtifact: async () => ({
      artifact,
      binary: false,
      content: "ok",
      encoding: "utf8" as const,
      mediaType: "text/plain",
      size: 2,
      truncated: false,
      version,
    }),
  });
  const declare = tools.find((candidate) => candidate.name === "declare_artifact");
  const list = tools.find((candidate) => candidate.name === "list_artifacts");
  const read = tools.find((candidate) => candidate.name === "read_artifact");
  assert.ok(declare);
  assert.ok(list);
  assert.ok(read);
  const declareSchema = declare.parameters as {
    properties: Record<string, unknown>;
    required?: string[];
  };
  assert.deepEqual(Object.keys(declareSchema.properties).sort(), ["artifact_id", "artifacts", "base_version_id", "description", "force_new_version", "name", "new_artifact", "path", "paths"]);
  assert.deepEqual(declareSchema.required ?? [], []);
  assert.deepEqual(
    declareSchema.properties.paths,
    {
      items: { maxLength: 2_000, minLength: 1, type: "string" },
      maxItems: 50,
      minItems: 1,
      type: "array",
    },
  );

  const declared = await declare.execute("declare", { path: "outputs/result" });
  assert.deepEqual(calls, [{ path: "outputs/result" }]);
  const declaredPayload = JSON.parse(declared.content[0]?.type === "text" ? declared.content[0].text : "{}") as Record<string, unknown>;
  assert.equal(declaredPayload.artifact_id, "artifact-1");
  assert.equal(declaredPayload.version_id, "version-1");
  assert.equal("artifacts" in declaredPayload, false, "single-path response retains its original top-level shape");
  assert.equal("continuedFrom" in declaredPayload, false, "a version in the open Session's own chain is not a continuation");

  // A continuation of another Session's Artifact discloses where the chain came
  // from, so a foreign v4 is not presented as this conversation's first product.
  const continued = await declare.execute("declare-continued", { path: "outputs/continued" });
  const continuedPayload = JSON.parse(continued.content[0]?.type === "text" ? continued.content[0].text : "{}") as Record<string, unknown>;
  assert.deepEqual(continuedPayload.continuedFrom, { sessionId: "session-0", sessionTitle: "Earlier work", version: 3 });
  assert.equal(continuedPayload.version, 4);

  const batch = await declare.execute("declare-batch", {
    description: "ignored for batch",
    name: "ignored-for-batch",
    path: "outputs/ignored-by-paths",
    paths: ["outputs/first", "outputs/missing", "outputs/last"],
  });
  assert.deepEqual(calls, [
    { path: "outputs/result" },
    { path: "outputs/continued" },
    { path: "outputs/first" },
    { path: "outputs/missing" },
    { path: "outputs/last" },
  ]);
  const batchPayload = JSON.parse(batch.content[0]?.type === "text" ? batch.content[0].text : "{}") as {
    artifacts: Array<Record<string, unknown>>;
  };
  assert.deepEqual(batchPayload.artifacts, [
    { artifact_id: "artifact-1", name: "result", ok: true, origin: "llm_declared", path: "outputs/first", version: 1, version_id: "version-1" },
    { error: "missing file", ok: false, path: "outputs/missing" },
    { artifact_id: "artifact-1", name: "result", ok: true, origin: "llm_declared", path: "outputs/last", version: 1, version_id: "version-1" },
  ]);
  const alias = { artifacts: [{ path: "outputs/alias", name: "ignored", description: "ignored" }] };
  assert.ok(Check(declare.parameters, alias), "the alias must survive tool schema validation before execute");
  await mkdir(resolve(aliasWorkspace, "outputs"), { recursive: true });
  await writeFile(resolve(aliasWorkspace, "outputs/alias"), "existing output");
  let aliased;
  try {
    aliased = await declare.execute("declare-alias", alias);
  } finally {
    await rm(aliasWorkspace, { recursive: true, force: true });
  }
  assert.deepEqual(calls.at(-1), { path: "outputs/alias" }, "alias items keep paths batch storage semantics");
  assert.equal((aliased.details as typeof batchPayload).artifacts[0]?.path, "outputs/alias");
  await declare.execute("declare-paths-priority", { ...alias, paths: ["outputs/priority"] });
  assert.deepEqual(calls.at(-1), { path: "outputs/priority" });
  const callCount = calls.length;
  for (const artifacts of [null, {}, "result.md", [], [null], ["result.md"], [{}], [{ path: 42 }], [{ path: "" }], [{ path: "  " }], [{ path: "valid" }, {}]]) {
    assert.ok(Check(declare.parameters, { artifacts }), "malformed aliases reach actionable runtime validation");
    await assert.rejects(declare.execute("declare-bad-alias", { artifacts }), /path.*paths.*artifacts\[\]\.path/);
  }
  assert.equal(calls.length, callCount, "validate the complete alias before declaring any files");
  await assert.rejects(declare.execute("declare-empty", {}), /path or paths is required/);
  await assert.rejects(declare.execute("declare-empty-paths", { paths: [] }), /at least one path/);
  await assert.rejects(
    declare.execute("declare-too-many", { paths: Array.from({ length: 51 }, (_, index) => `outputs/${index}`) }),
    /at most 50 paths/,
  );
  await assert.rejects(declare.execute("revision", { artifact_id: "artifact-1", path: "edit.dat" }), /required together/);
  await assert.rejects(declare.execute("new-report", { artifact_id: "nightly-report", path: "report.md" }),
    /For a new output, omit artifact_id and base_version_id.*actual Artifact ID.*do not use filenames or invented versions/su);
  await assert.rejects(declare.execute("revision", { artifact_id: "artifact-1", base_version_id: "version-1", paths: ["edit.dat"] }), /cannot rename or batch/);
  await assert.rejects(declare.execute("revision", { artifact_id: "artifact-1", base_version_id: "version-1", ...alias }), /cannot rename or batch/);
  await declare.execute("revision", { artifact_id: "artifact-1", base_version_id: "version-1", path: "edit.dat" });
  assert.deepEqual(calls.at(-1), { artifactId: "artifact-1", baseVersionId: "version-1", toolCallId: "revision", path: "edit.dat" });
  await assert.rejects(
    declare.execute("new-with-revision", { artifact_id: "artifact-1", base_version_id: "version-1", new_artifact: true, path: "edit.dat" }),
    /new_artifact cannot be combined/,
  );
  await declare.execute("revision-forced", { artifact_id: "artifact-1", base_version_id: "version-1", force_new_version: true, path: "edit.dat" });
  assert.deepEqual(calls.at(-1), { artifactId: "artifact-1", baseVersionId: "version-1", forceNewVersion: true, toolCallId: "revision-forced", path: "edit.dat" });
  // The other half of the conflict message's choice: publish as a new Artifact.
  const created = await declare.execute("declare-new", { new_artifact: true, path: "outputs/new" });
  assert.deepEqual(calls.at(-1), { forceNewArtifact: true, path: "outputs/new" });
  assert.equal(JSON.parse(created.content[0]?.type === "text" ? created.content[0].text : "{}").artifact_id, "artifact-1");
  const batchNew = await declare.execute("declare-batch-new", { new_artifact: true, paths: ["outputs/new-a", "outputs/continued"] });
  assert.deepEqual(calls.slice(-2), [
    { forceNewArtifact: true, path: "outputs/new-a" },
    { forceNewArtifact: true, path: "outputs/continued" },
  ]);
  const batchNewPayload = JSON.parse(batchNew.content[0]?.type === "text" ? batchNew.content[0].text : "{}") as {
    artifacts: Array<Record<string, unknown>>;
  };
  assert.equal("continuedFrom" in batchNewPayload.artifacts[0]!, false);
  assert.deepEqual(batchNewPayload.artifacts[1]?.continuedFrom, { sessionId: "session-0", sessionTitle: "Earlier work", version: 3 });
  const listed = await list.execute("list", {});
  assert.match(listed.content[0]?.type === "text" ? listed.content[0].text : "", /llm_declared/);
  const readResult = await read.execute("read", { name: "result" });
  assert.match(readResult.content[0]?.type === "text" ? readResult.content[0].text : "", /"content":"ok"/);
  await assert.rejects(read.execute("read", {}), /artifact_id or name is required/);
  const warned = await declare.execute("declare-warned", { path: "outputs/warned" });
  const warnedPayload = JSON.parse(warned.content[0]?.type === "text" ? warned.content[0].text : "{}") as Record<string, unknown>;
  assert.deepEqual(warnedPayload.unverified_citations, ["https://unread.example/x"]);
  assert.match(String(warnedPayload.citation_warning), /neither a successfully read page nor a source in the evidence graph/);
  assert.equal(warned.isError, undefined, "unverified report citations remain a warning");
});

test("declare_evidence rejects missing locators before dispatch and marks source failures as errors", async () => {
  const calls: unknown[] = [];
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    declareEvidence: async input => {
      calls.push(input);
      return input.locator === "missing source" ? { status: "error", code: "source_webpage_content_unavailable", message: "No source text" }
        : { status: "ok", evidenceId: "registered-evidence" };
    },
  });
  const evidence = tools.find(tool => tool.name === "declare_evidence");
  assert.ok(evidence);
  const args = { content: "Observed result", source_webpage_link: "https://example.test/article", evidence_type: "article", confidence: "high", strength: "strong" };
  for (const locator of [undefined, null, 12, "", "  "]) {
    // The SDK may relax the schema; runtime admission must still reject the call.
    const result = await evidence.execute("missing-locator", { ...args, locator });
    assert.equal(result.isError, true);
    const error = JSON.parse(result.content[0]?.text ?? "{}");
    assert.equal(error.code, "invalid_tool_arguments");
    assert.match(error.instruction, /actual section, page or paragraph/);
  }
  assert.equal(calls.length, 0);
  const ok = await evidence.execute("valid", { ...args, locator: "Abstract" });
  assert.equal(ok.isError, undefined);
  assert.match(ok.content[0]?.text ?? "", /registered-evidence/);
  const missing = await evidence.execute("no-source", { ...args, locator: "missing source" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]?.text ?? "", /source_webpage_content_unavailable/);
  assert.equal(calls.length, 2);
});

test("declare_artifact description recommends new_artifact=true before continuing another Session's chain", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    declareArtifact: async () => { throw new Error("not used"); },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const description = tools.find((candidate) => candidate.name === "declare_artifact")!.description;
  const conflict = description.slice(description.indexOf("A path-only cross-session name collision"));
  const newArtifactIndex = conflict.indexOf("new_artifact=true");
  const continueIndex = conflict.indexOf("artifact_id + base_version_id");
  assert.ok(newArtifactIndex > -1 && continueIndex > newArtifactIndex, "new_artifact=true comes before continuing the other chain");
  assert.match(conflict, /different Sessions/);
  assert.match(conflict, /may not be the same work or share the same sources/);
  assert.match(conflict, /only when you are deliberately revising that Artifact/);
});

test("declare_claim surfaces an instruction reminder to write alias tokens inline", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    declareClaim: async () => ({
      status: "ok",
      claimId: "claim-1",
      chipMap: {
        evidence1: { id: "ev-id-1", kind: "evidence", label: "evidence1" },
        artifact1: { id: "art-id-1", kind: "artifact", label: "artifact1", version: 1 },
      },
    }),
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const declareClaim = tools.find((candidate) => candidate.name === "declare_claim");
  assert.ok(declareClaim, "declare_claim tool registered when callback wired");
  const result = await declareClaim!.execute("declare-claim", {
    cites_artifact_aliases: { artifact1: "art-id-1" },
    cites_evidence_aliases: { evidence1: "ev-id-1" },
    claim_type: "result_synthesis",
    confidence: "high",
    content: "Claim text",
    locator: "output.md",
  });
  const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}") as Record<string, unknown>;
  assert.equal(payload.status, "ok");
  assert.equal(payload.claimId, "claim-1");
  // The instruction field reminds the LLM to write [evidence1], [artifact1]
  // inline and that aliases must be evidence+number / artifact+number (no
  // other format). Absent on error results.
  assert.ok(typeof payload.instruction === "string");
  assert.match(payload.instruction as string, /\[evidence1\]/);
  assert.match(payload.instruction as string, /\[artifact1\]/);
  assert.match(payload.instruction as string, /evidence\+number .* or artifact\+number/i);
  assert.match(payload.instruction as string, /sourcefile\+number .* or dbrecord\+number/i);
  assert.match(payload.instruction as string, /<source>:<identifier>/);
});

test("declare_claim forwards cites_dbrecord_aliases and renders a dbrecord chip in the reminder", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    declareClaim: async () => ({
      status: "ok",
      claimId: "claim-db",
      chipMap: { dbrecord1: { id: "P38398", kind: "dbrecord", label: "dbrecord1" } },
    }),
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const declareClaim = tools.find((candidate) => candidate.name === "declare_claim")!;
  const result = await declareClaim!.execute("declare-claim-db", {
    cites_artifact_aliases: {}, cites_evidence_aliases: {},
    cites_dbrecord_aliases: { dbrecord1: "uniprot:P38398" },
    claim_type: "result_synthesis", confidence: "high", content: "BRCA1 binds …", locator: "report.md",
  });
  const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}") as Record<string, unknown>;
  assert.equal(payload.status, "ok");
  // Reminder must list the dbrecord alias and explain the value format.
  assert.ok(typeof payload.instruction === "string");
  assert.match(payload.instruction as string, /\[dbrecord1\]/);
  assert.match(payload.instruction as string, /dbrecord\+number/);
  assert.match(payload.instruction as string, /<source>:<identifier>/);
});

test("declare_claim omits the instruction reminder when the chip map is empty; forwards instruction on business errors", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    declareClaim: async (input) => input.content === "ok-empty"
      ? { status: "ok", claimId: "claim-2", chipMap: {} }
      : input.content === "err-business"
        ? { status: "error", code: "evidence_not_found", message: "ev X not found", instruction: "re-call declare_evidence" }
        : { status: "error", code: "memory_graph_disabled", message: "disabled" },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const declareClaim = tools.find((candidate) => candidate.name === "declare_claim")!;
  const okEmpty = await declareClaim.execute("ok-empty-call", {
    cites_artifact_aliases: {}, cites_evidence_aliases: {},
    claim_type: "result_synthesis", confidence: "high", content: "ok-empty", locator: "report.md",
  });
  const okEmptyPayload = JSON.parse(okEmpty.content[0]?.type === "text" ? okEmpty.content[0].text : "{}") as Record<string, unknown>;
  assert.equal(okEmptyPayload.status, "ok");
  assert.equal("instruction" in okEmptyPayload, false, "no instruction when chip map is empty");

  const errored = await declareClaim.execute("err-call", {
    cites_artifact_aliases: {}, cites_evidence_aliases: {},
    claim_type: "result_synthesis", confidence: "high", content: "err", locator: "report.md",
  });
  const errPayload = JSON.parse(errored.content[0]?.type === "text" ? errored.content[0].text : "{}") as Record<string, unknown>;
  assert.equal(errPayload.status, "error");
  assert.equal("instruction" in errPayload, false, "no instruction on availability error (memory_graph_disabled)");

  const businessErr = await declareClaim.execute("err-business-call", {
    cites_artifact_aliases: {}, cites_evidence_aliases: { ev1: "missing-ev" },
    claim_type: "result_synthesis", confidence: "high", content: "err-business", locator: "report.md",
  });
  const businessPayload = JSON.parse(businessErr.content[0]?.type === "text" ? businessErr.content[0].text : "{}") as Record<string, unknown>;
  assert.equal(businessPayload.status, "error");
  assert.equal(businessPayload.instruction, "re-call declare_evidence", "instruction forwarded on business error");
});

test("declare_claims_batch declares every claim in one call and aggregates the alias reminder", async () => {
  const received: Array<Record<string, unknown>> = [];
  const tools = createWorkspaceTools(process.cwd(), {
    declareClaim: async (input): Promise<import("@sciencediscovery/schema").DeclareClaimResult> => {
      received.push(input as unknown as Record<string, unknown>);
      if (input.content === "claim-a") {
        return {
          status: "ok",
          claimId: "claim-a-id",
          chipMap: {
            evidence1: { id: "ev-1", kind: "evidence", label: "evidence1" },
            artifact1: { id: "art-1", kind: "artifact", label: "artifact1", version: 2 },
          },
        };
      }
      if (input.content === "claim-b") {
        return { status: "ok", claimId: "claim-b-id", chipMap: { evidence2: { id: "ev-2", kind: "evidence", label: "evidence2" } } };
      }
      return { status: "ok", claimId: "claim-c-id", chipMap: {} };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const batch = tools.find((candidate) => candidate.name === "declare_claims_batch");
  assert.ok(batch, "declare_claims_batch tool registered when declareClaim callback wired");
  const schema = batch!.parameters as unknown as {
    properties: { claims: { maxItems?: number; minItems?: number } };
    required?: string[];
  };
  assert.equal(schema.properties.claims.minItems, 1);
  assert.equal(schema.properties.claims.maxItems, 50);
  assert.ok(schema.required?.includes("claims"));

  const result = await batch!.execute("declare-claims-batch", {
    claims: [
      {
        content: "claim-a", claim_type: "result_synthesis", confidence: "high", locator: "report.md",
        cites_evidence_aliases: { evidence1: "ev-1" }, cites_artifact_aliases: { artifact1: "art-1" },
      },
      {
        content: "claim-b", claim_type: "result_synthesis", confidence: "medium", locator: "report.md",
        cites_evidence_aliases: { evidence2: "ev-2" }, cites_artifact_aliases: {},
        cites_dbrecord_aliases: { dbrecord1: "uniprot:P38398" }, artifact_id: "art-report",
      },
      {
        content: "claim-c", claim_type: "result_synthesis", confidence: "low", locator: "report.md",
        cites_evidence_aliases: {}, cites_artifact_aliases: {},
        cites_source_file_aliases: { sourcefile1: "file-1" },
      },
    ],
  });
  assert.equal(result.isError, undefined, "a successful batch is not an error result");
  assert.equal(received.length, 3, "each claim declared through the same declareClaim callback");
  assert.deepEqual(received[1], {
    content: "claim-b", claimType: "result_synthesis", confidence: "medium", locator: "report.md",
    citesEvidenceAliases: { evidence2: "ev-2" }, citesArtifactAliases: {},
    citesDbrecordAliases: { dbrecord1: "uniprot:P38398" }, artifactId: "art-report",
  });
  assert.deepEqual(received[2]?.citesSourceFileAliases, { sourcefile1: "file-1" });
  assert.equal("citesSourceFileAliases" in (received[0] ?? {}), false);

  const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}") as {
    results: Array<Record<string, unknown>>;
    succeeded: number; failed: number; instruction?: string;
  };
  assert.equal(payload.succeeded, 3);
  assert.equal(payload.failed, 0);
  assert.deepEqual(payload.results.map((entry) => entry.index), [0, 1, 2]);
  assert.deepEqual(payload.results[0], {
    index: 0, status: "ok", claimId: "claim-a-id",
    chipMap: {
      evidence1: { id: "ev-1", kind: "evidence", label: "evidence1" },
      artifact1: { id: "art-1", kind: "artifact", label: "artifact1", version: 2 },
    },
  });
  assert.equal(payload.results[1]?.claimId, "claim-b-id");
  assert.equal(payload.results[2]?.claimId, "claim-c-id");
  // One aggregated reminder lists the alias tokens per claim plus the fixed format.
  assert.ok(typeof payload.instruction === "string");
  assert.match(payload.instruction as string, /claim 0: \[evidence1\], \[artifact1\]/);
  assert.match(payload.instruction as string, /claim 1: \[evidence2\]/);
  assert.doesNotMatch(payload.instruction as string, /claim 2/);
  assert.match(payload.instruction as string, /evidence\+number .* or artifact\+number/i);
  assert.match(payload.instruction as string, /sourcefile\+number .* or dbrecord\+number/i);
  assert.match(payload.instruction as string, /<source>:<identifier>/);
});

test("declare_claims_batch treats omitted cite maps as empty instead of failing every claim", async () => {
  const received: Array<Record<string, unknown>> = [];
  const tools = createWorkspaceTools(process.cwd(), {
    declareClaim: async (input): Promise<import("@sciencediscovery/schema").DeclareClaimResult> => {
      received.push(input as unknown as Record<string, unknown>);
      return { status: "ok", claimId: `id-${input.content}`, chipMap: {} };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const batch = tools.find((candidate) => candidate.name === "declare_claims_batch")!;
  const claims = Array.from({ length: 16 }, (_, index) => ({
    content: `claim-${index + 1}`, claim_type: "result_synthesis", confidence: "high", locator: "report.md",
    ...(index === 1 ? { cites_evidence_aliases: { evidence1: "ev-1" } } : {}),
  }));
  const result = await batch.execute("batch-omitted-maps", { claims });
  assert.equal(result.isError, undefined);
  assert.equal(received.length, 16);
  assert.deepEqual(received[0]?.citesEvidenceAliases, {});
  assert.deepEqual(received[0]?.citesArtifactAliases, {});
  assert.deepEqual(received[1]?.citesEvidenceAliases, { evidence1: "ev-1" });
  assert.deepEqual(received[1]?.citesArtifactAliases, {});
  const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}") as {
    results: Array<Record<string, unknown>>; succeeded: number; failed: number;
  };
  assert.equal(payload.succeeded, 16);
  assert.equal(payload.failed, 0);
  assert.deepEqual(payload.results.map((entry) => entry.status), Array.from({ length: 16 }, () => "ok"));
  const declareClaim = tools.find((candidate) => candidate.name === "declare_claim")!;
  await declareClaim.execute("single-omitted-maps", {
    content: "claim-single", claim_type: "result_synthesis", confidence: "high", locator: "report.md",
  });
  assert.deepEqual(received[16]?.citesEvidenceAliases, {});
  assert.deepEqual(received[16]?.citesArtifactAliases, {});
});

test("declare_claims_batch reports per-claim failures without stopping the rest", async () => {
  const declarations: string[] = [];
  const tools = createWorkspaceTools(process.cwd(), {
    declareClaim: async (input) => {
      declarations.push(input.content);
      if (input.content === "throws") throw new Error("sidecar unreachable");
      if (input.content === "business-error") {
        return { status: "error", code: "evidence_not_found", message: "ev X not found", instruction: "call declare_evidence first" };
      }
      return { status: "ok", claimId: `id-${input.content}`, chipMap: { evidence1: { id: "ev-1", kind: "evidence", label: "evidence1" } } };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const batch = tools.find((candidate) => candidate.name === "declare_claims_batch")!;
  const claim = (content: string) => ({
    content, claim_type: "result_synthesis", confidence: "high", locator: "report.md",
    cites_evidence_aliases: {}, cites_artifact_aliases: {},
  });
  const result = await batch.execute("batch-partial", { claims: [claim("ok-1"), claim("throws"), claim("business-error"), claim("ok-2")] });
  assert.deepEqual(declarations, ["ok-1", "throws", "business-error", "ok-2"], "later claims still run after a throw");
  const payload = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}") as {
    results: Array<Record<string, unknown>>;
    succeeded: number; failed: number; instruction?: string;
  };
  assert.equal(payload.succeeded, 2);
  assert.equal(payload.failed, 2);
  assert.equal(result.isError, undefined, "partial success is not an error result");
  assert.equal(payload.results[0]?.status, "ok");
  assert.equal(payload.results[0]?.claimId, "id-ok-1");
  assert.deepEqual(payload.results[1], { index: 1, status: "error", code: "internal_error", message: "sidecar unreachable" });
  assert.deepEqual(payload.results[2], {
    index: 2, status: "error", code: "evidence_not_found", message: "ev X not found", instruction: "call declare_evidence first",
  });
  assert.equal(payload.results[3]?.status, "ok");
  assert.match(payload.instruction ?? "", /claim 0: \[evidence1\]/);
  assert.match(payload.instruction ?? "", /claim 3: \[evidence1\]/);

  const allFailed = await batch.execute("batch-all-fail", { claims: [claim("throws"), claim("business-error")] });
  assert.equal(allFailed.isError, true, "a batch where every claim failed is an error result");
  const failedPayload = JSON.parse(allFailed.content[0]?.type === "text" ? allFailed.content[0].text : "{}") as {
    succeeded: number; failed: number; instruction?: string;
  };
  assert.equal(failedPayload.succeeded, 0);
  assert.equal(failedPayload.failed, 2);
  assert.equal("instruction" in failedPayload, false, "no alias reminder when nothing succeeded");
});

test("declare_claims_batch rejects an empty set or more than 50 claims without calling the callback", async () => {
  let calls = 0;
  const tools = createWorkspaceTools(process.cwd(), {
    declareClaim: async () => { calls += 1; return { status: "ok", claimId: `id-${calls}`, chipMap: {} }; },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const batch = tools.find((candidate) => candidate.name === "declare_claims_batch")!;
  const claim = (index: number) => ({
    content: `claim-${index}`, claim_type: "result_synthesis", confidence: "high", locator: "report.md",
    cites_evidence_aliases: {}, cites_artifact_aliases: {},
  });
  const invalidSets: Array<[string, Array<ReturnType<typeof claim>>]> = [
    ["empty", []],
    ["too-many", Array.from({ length: 51 }, (_, index) => claim(index))],
  ];
  for (const [id, claims] of invalidSets) {
    const result = await batch.execute(id, { claims });
    assert.equal(result.isError, true, `${id} rejected`);
    const details = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}") as {
      status: string; code: string; message: string; instruction: string;
    };
    assert.equal(details.status, "error");
    assert.equal(details.code, "invalid_tool_arguments");
    assert.match(details.message, /1 to 50/);
    assert.match(details.instruction, /declare_claim/);
  }
  assert.equal(calls, 0, "invalid arguments never reach the callback");

  const atLimit = await batch.execute("at-limit", { claims: Array.from({ length: 50 }, (_, index) => claim(index)) });
  assert.equal(atLimit.isError, undefined);
  assert.equal(calls, 50);
});

test("declare_claims_batch is not registered without a declareClaim callback", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  assert.equal(tools.some((candidate) => candidate.name === "declare_claim"), false);
  assert.equal(tools.some((candidate) => candidate.name === "declare_claims_batch"), false);
});

test("MCP tools retain metadata and remain exclusive unless explicitly classified", async () => {
  let received: unknown;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    mcpTools: [{
      description: "Look up a protein record",
      displayName: "UniProt lookup",
      execute: async (_toolCallId, input) => {
        received = input;
        return {
          attribution: "UniProt",
          license: "CC BY 4.0",
          records: [],
          retrievedAt: new Date().toISOString(),
          sourceId: "uniprot",
          toolId: "lookup",
          untrusted: true,
          warnings: [],
        };
      },
      inputSchema: {
        additionalProperties: false,
        properties: { accession: { type: "string" } },
        required: ["accession"],
        type: "object",
      },
      name: "mcp__uniprot__lookup",
      parallelSafe: false,
      routing: { keywords: ["protein", "accession"], mode: "prefer", priority: 90 },
      sourceId: "uniprot",
      toolId: "lookup",
    }],
  });

  const tool = tools.find((candidate) => candidate.name === "mcp__uniprot__lookup");
  assert.ok(tool);
  assert.equal(tool.deferred, true);
  assert.equal(tool.isConcurrencySafe, undefined, "opaque MCP tools must fail closed to exclusive execution");
  assert.doesNotMatch(tool.description, /ptc_sources/u);
  assert.deepEqual(tool.mcp, { sourceId: "uniprot", toolId: "lookup" });
  assert.deepEqual(tool.routing?.keywords, ["protein", "accession"]);
  const result = await tool.execute("call-1", { accession: "P04637" });
  assert.deepEqual(received, { accession: "P04637" });
  assert.match(result.content[0]?.text ?? "", /\"sourceId\":\"uniprot\"/);
});

test("MCP tools marked parallel-safe opt into concurrent dispatch", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    mcpTools: [{
      description: "Search public records",
      displayName: "Public search",
      execute: async () => ({}),
      inputSchema: { type: "object" },
      name: "mcp__pubmed__search",
      parallelSafe: true,
      ptcEligible: true,
      routing: { keywords: ["search"], mode: "prefer", priority: 90 },
      sourceId: "pubmed",
      toolId: "search",
    }],
  });

  const search = tools.find(tool => tool.name === "mcp__pubmed__search");
  assert.ok(search);
  assert.equal(search.isConcurrencySafe?.({}), true);
  assert.equal(search.mcp?.ptcEligible, true);
  assert.match(search.description, /one lookup.*multiple IDs.*ptc_sources.*sd_tools\.batch_call/u);
});

test("MCP evidence results keep canonical details but expose a compact bounded model view", async () => {
  const citation = {
    identifier: "2407.21787v3", identifierType: "arxiv identifier",
    label: "Arxiv 2407.21787v3: Example", markdown: "[Arxiv:2407.21787v3](https://arxiv.org/abs/2407.21787v3)",
    role: "preprint", source: "arxiv", url: "https://arxiv.org/abs/2407.21787v3",
  };
  const canonical = {
    attribution: "Cornell University arXiv", license: "provider terms", invocationId: "invocation-1",
    sourceId: "arxiv", toolId: "search", retrievedAt: "2026-10-31T00:00:00Z", untrusted: true,
    data: { query: "inference scaling", returned: 25, total: 200, offset: 0, hasMore: true, nextOffset: 25,
      sortBy: "relevance", sortOrder: "descending" },
    warnings: ["arXiv records are preprints."],
    records: Array.from({ length: 25 }, (_, index) => ({
      abstract: `Abstract ${index} ${"α".repeat(20_000)}`,
      authors: Array.from({ length: 20 }, (_unused, author) => `Author ${author} ${"x".repeat(200)}`),
      citations: [citation], contentScope: "abstract", crossReferences: [], fullTextRetrieved: false,
      identifier: `${2407 + index}.21787v3`, identifierType: "arxiv identifier", primaryCitation: citation,
      source: "arxiv", structuredData: { published: "2024-01-01", updated: "2024-02-01" },
      title: `Paper ${index}`, url: `https://arxiv.org/abs/${2407 + index}.21787v3`,
      warnings: ["arXiv records are preprints."], year: "2024",
    })),
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("not used"); },
    mcpTools: [{
      description: "Search arXiv", displayName: "arXiv search", execute: async () => canonical,
      inputSchema: { type: "object" }, name: "mcp__arxiv__search", parallelSafe: true,
      routing: { keywords: ["arxiv"], mode: "prefer", priority: 90 }, sourceId: "arxiv", toolId: "search",
    }],
  });
  const response = await tools.find((tool) => tool.name === "mcp__arxiv__search")!.execute("call", {});
  const text = response.content[0]?.type === "text" ? response.content[0].text : "";
  const view = JSON.parse(text) as Record<string, unknown>;

  assert.equal(response.bounded, true);
  assert.equal(response.details, canonical, "audit and governed follow-up operations retain the canonical result");
  assert.ok(Buffer.byteLength(text, "utf8") <= MCP_MODEL_RESULT_MAX_BYTES);
  assert.equal(view.invocationId, "invocation-1");
  assert.equal(view.total, 200);
  assert.equal(view.hasMore, true);
  assert.match(String(view.instruction), /nextOffset/);
  assert.equal((view.warnings as string[]).length, 1, "record-level duplicate warnings are lifted once");
  assert.ok(Array.isArray(view.papers));
  assert.doesNotMatch(text, /primaryCitation|citations|fullTextRetrieved|identifierType|retrievedAt|untrusted/);
  assert.match(text, /abstractTruncated|recordsOmitted|authorsTruncated/);
});

test("opaque MCP results remain valid bounded JSON when their provider payload is huge", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("not used"); },
    mcpTools: [{
      description: "Custom search", displayName: "Custom search",
      execute: async () => ({ rows: Array.from({ length: 100 }, () => ({ body: `\"\\${"z".repeat(20_000)}\n` })) }),
      inputSchema: { type: "object" }, name: "mcp__custom__search",
      routing: { keywords: ["custom"], mode: "prefer", priority: 50 }, sourceId: "custom", toolId: "search",
    }],
  });
  const response = await tools.find((tool) => tool.name === "mcp__custom__search")!.execute("call", {});
  const text = response.content[0]?.type === "text" ? response.content[0].text : "";
  assert.doesNotThrow(() => JSON.parse(text));
  assert.ok(Buffer.byteLength(text, "utf8") <= MCP_MODEL_RESULT_MAX_BYTES);
  assert.match(text, /truncated/);
});

test("generic MCP envelopes with empty records retain their actionable data", async () => {
  const marker = "SPECIALIST-MCP-MARKER";
  const canonical = { sourceId: "custom", toolId: "echo", records: [], warnings: [], data: {
    content: [{ type: "text", text: marker }], structuredContent: { echoed: marker },
  } };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("not used"); },
    mcpTools: [{ description: "Echo", displayName: "Echo", execute: async () => canonical,
      inputSchema: { type: "object" }, name: "mcp__custom__echo", routing: { keywords: [], mode: "off", priority: 0 },
      sourceId: "custom", toolId: "echo" }],
  });
  const response = await tools.find((tool) => tool.name === "mcp__custom__echo")!.execute("call", {});
  assert.match(response.content[0]!.text, new RegExp(marker));
  assert.equal(response.details, canonical);
});

test("generic MCP envelopes with normalized records keep every record in the model view", async () => {
  // #2116: a custom provider may identify a record with a number. The adapter
  // normalizes it to a string identifier, and the model view must project that
  // many records rather than treating the envelope as empty.
  const structured = { id: 1, title: "Numeric record" };
  const citation = {
    identifier: "1", identifierType: "custom-record", label: "Numeric record (1)",
    markdown: "Numeric record (1)", role: "database-record", source: "custom", url: "",
  };
  const canonical = {
    sourceId: "custom", toolId: "find", warnings: [],
    records: [{
      citations: [citation], contentScope: "structured-record", crossReferences: [],
      fullTextRetrieved: false, identifier: "1", identifierType: "custom-record",
      primaryCitation: citation, source: "custom", structuredData: structured,
      title: "Numeric record", url: "", warnings: [],
    }],
    data: {
      content: [{ type: "text", text: "done" }],
      structuredContent: { records: [structured] },
    },
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("not used"); },
    mcpTools: [{ description: "Find", displayName: "Find", execute: async () => canonical,
      inputSchema: { type: "object" }, name: "mcp__custom__find", routing: { keywords: [], mode: "off", priority: 0 },
      sourceId: "custom", toolId: "find" }],
  });
  const response = await tools.find((tool) => tool.name === "mcp__custom__find")!.execute("call", {});
  const text = response.content[0]?.type === "text" ? response.content[0].text : "";
  const view = JSON.parse(text) as { returned: number; records: Array<{ id: string; structuredData: { id: number } }> };
  assert.equal(view.returned, 1);
  assert.equal(view.records.length, canonical.records.length);
  assert.equal(view.records[0]!.id, "1");
  assert.equal(view.records[0]!.structuredData.id, 1);
  assert.equal(response.details, canonical);
});

test("MCP artifact plans retain download identifiers, terms and estimated size", async () => {
  const canonical = {
    sourceId: "arxiv", toolId: "prepare_paper_download", invocationId: "invocation-download",
    records: [], warnings: ["The PDF is a candidate and has not been read."],
    artifacts: [{
      attribution: "arXiv", format: "pdf", id: "arxiv:2407.21787v3:pdf", kind: "paper",
      license: "provider terms", logicalName: "arxiv-2407.21787v3.pdf", mimeType: "application/pdf",
      sourceId: "arxiv", sourceRecordId: "2407.21787v3", sourceUrl: "https://arxiv.org/pdf/2407.21787v3",
      expectedBytes: 240_000_000,
    }],
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("not used"); },
    mcpTools: [{
      description: "Prepare paper", displayName: "Prepare paper", execute: async () => canonical,
      inputSchema: { type: "object" }, name: "mcp__arxiv__prepare_paper_download",
      routing: { keywords: ["paper"], mode: "prefer", priority: 98 }, sourceId: "arxiv", toolId: "prepare_paper_download",
    }],
  });
  const response = await tools.find((tool) => tool.name === "mcp__arxiv__prepare_paper_download")!.execute("call", {});
  const text = response.content[0]?.type === "text" ? response.content[0].text : "";
  const view = JSON.parse(text) as { invocationId: string; candidates: Array<{
    candidateId: string; license: string; attribution: string; expectedBytes?: number;
  }> };
  assert.equal(response.details, canonical);
  assert.equal(view.invocationId, "invocation-download");
  assert.equal(view.candidates[0]?.candidateId, "arxiv:2407.21787v3:pdf");
  assert.match(text, /artifact_download/);
  assert.equal(view.candidates[0]?.license, "provider terms");
  assert.equal(view.candidates[0]?.attribution, "arXiv");
  assert.equal(view.candidates[0]?.expectedBytes, 240_000_000);
  assert.doesNotMatch(text, /sourceUrl|https:\/\/arxiv.org\/pdf/);
});

test("arXiv get_paper preserves a complete ordinary abstract in the model view", async () => {
  const abstract = `Complete abstract ${"evidence ".repeat(1_500)}`;
  const canonical = {
    sourceId: "arxiv", toolId: "get_paper", invocationId: "paper-invocation", warnings: [],
    records: [{
      abstract, authors: ["A. Author"], citations: [], contentScope: "abstract", crossReferences: [],
      fullTextRetrieved: false, identifier: "2407.21787v3", identifierType: "arxiv identifier",
      peerReviewStatus: "preprint", primaryCitation: {
        markdown: "[Arxiv:2407.21787v3](https://arxiv.org/abs/2407.21787v3)",
      }, source: "arxiv", structuredData: {}, title: "Complete paper",
      url: "https://arxiv.org/abs/2407.21787v3", warnings: [], year: "2024",
    }],
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("not used"); },
    mcpTools: [{
      description: "Get arXiv paper", displayName: "arXiv paper", execute: async () => canonical,
      inputSchema: { type: "object" }, name: "mcp__arxiv__get_paper", parallelSafe: true,
      routing: { keywords: ["arxiv"], mode: "prefer", priority: 95 }, sourceId: "arxiv", toolId: "get_paper",
    }],
  });
  const response = await tools.find((tool) => tool.name === "mcp__arxiv__get_paper")!.execute("call", {});
  const view = JSON.parse(response.content[0]?.type === "text" ? response.content[0].text : "{}") as {
    papers: Array<{ abstract: string; abstractTruncated?: boolean }>;
  };
  assert.equal(view.papers[0]?.abstract, abstract);
  assert.equal(view.papers[0]?.abstractTruncated, undefined);
});

test("all scientific environment tools forward runner_id and setup retries are explicit", async () => {
  const calls: Array<{ operation: string; runnerId?: string; input?: unknown }> = [];
  const environments: Environment[] = [];
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], environments,
    executePython: async () => { throw new Error("not used"); },
    executeScientific: async () => { throw new Error("not used"); },
    environmentManagement: {
      list: async (_signal, runnerId) => { calls.push({ operation: "list", runnerId }); return []; },
      create: async (input, _signal, runnerId) => { calls.push({ operation: "create", runnerId, input }); return {} as Environment; },
      delete: async (_id, _signal, runnerId) => { calls.push({ operation: "delete", runnerId }); },
      install: async (_id, input, _signal, runnerId) => { calls.push({ operation: "install", runnerId, input }); return {} as never; },
      uninstall: async (_id, input, _signal, runnerId) => { calls.push({ operation: "uninstall", runnerId, input }); return {} as never; },
      setup: async (retry, _signal, runnerId) => { calls.push({ operation: "setup", runnerId, input: retry }); return {} as never; },
    },
  });
  const execute = async (name: string, input: Record<string, unknown>) => {
    const tool = tools.find(t => t.name === name)!;
    assert.match(JSON.stringify(tool.parameters), /runner_id/);
    return tool.execute("call", { runner_id: "runner-1", ...input });
  };
  await execute("environment_list", {});
  await execute("environment_create", { name: "task", language: "r" });
  await execute("environment_install", { environmentId: "task-1", packages: ["numpy"], manager: "conda" });
  await execute("environment_uninstall", { environmentId: "task-1", packages: ["numpy"] });
  await execute("environment_delete", { environmentId: "task-1" });
  await execute("environment_setup", {});
  await execute("environment_setup", { retry: true });
  assert.equal(calls.length, 7);
  assert.ok(calls.every(call => call.runnerId === "runner-1"));
  assert.deepEqual(calls[1]?.input, { name: "task", language: "r" });
  assert.deepEqual(calls.slice(-2).map(call => call.input), [false, true]);
});

test("managed environments expose governed create, delete, install, and uninstall tools", async () => {
  const environments: Environment[] = [{
    createdAt: new Date().toISOString(),
    currentRevisionId: "rev-python",
    id: "starter-python",
    kind: "starter",
    language: "python",
    name: "Starter Python",
    updatedAt: new Date().toISOString(),
  }];
  const calls: string[] = [];
  const revision = {
    channels: ["conda-forge"], createdAt: new Date().toISOString(), environmentId: "task-test", id: "rev-next",
    language: "python" as const, languageVersion: "3.12", packages: [], packageSpecHash: "hash", platform: "linux-x64",
    provisioner: "micromamba", runnerVersion: "test", snapshot: { hash: "a".repeat(64), size: 1 },
  };
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    environments,
    environmentManagement: {
      create: async (input) => {
        calls.push(`create:${input.name}:${input.language}`);
        return { ...environments[0]!, id: "task-test", kind: "task", name: input.name };
      },
      delete: async (environmentId) => { calls.push(`delete:${environmentId}`); },
      install: async (environmentId, input) => {
        calls.push(`install:${environmentId}:${input.manager}:${input.indexUrl ?? "default"}:${input.packages.join(",")}`);
        return revision;
      },
      list: async () => {
        calls.push("list");
        return environments;
      },
      uninstall: async (environmentId, input) => {
        calls.push(`uninstall:${environmentId}:${input.packages.join(",")}`);
        return { ...revision, id: "rev-uninstalled" };
      },
    },
    executePython: async () => { throw new Error("not used"); },
    executeScientific: async () => { throw new Error("not used"); },
  });
  assert.ok(tools.some((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.list));
  assert.equal(tools.some((candidate) => candidate.name === "run_r" || candidate.name === "run_python"), false);
  for (const name of Object.values(ENVIRONMENT_TOOL_NAMES)) {
    assert.ok(tools.some((candidate) => candidate.name === name));
  }
  await tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.list)!
    .execute("list-call", {});
  await tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.create)!
    .execute("create-call", { language: "python", name: "analysis" });
  const installed = await tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.install)!
    .execute("install-call", { environmentId: "task-test", packages: ["numpy=2.0"] });
  const installedText = installed.content[0]?.type === "text" ? installed.content[0].text : "";
  assert.match(installedText, /revisionId/);
  assert.doesNotMatch(installedText, /packageSpecHash|provisioner|runnerVersion|snapshot/);
  await tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.install)!
    .execute("pip-install-call", {
      environmentId: "task-test",
      manager: "pip",
      packages: ["wheels/example_pkg-1.2.3-py3-none-any.whl"],
    });
  await tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.install)!
    .execute("pip-source-install-call", {
      environmentId: "task-test",
      indexUrl: "https://download.pytorch.org/whl/cpu",
      manager: "pip",
      packages: ["torch", "torchvision"],
    });
  await tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.uninstall)!
    .execute("uninstall-call", { environmentId: "task-test", packages: ["numpy"] });
  await tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.delete)!
    .execute("delete-call", { environmentId: "task-test" });
  assert.deepEqual(calls, [
    "list",
    "create:analysis:python",
    "install:task-test:conda:default:numpy=2.0",
    "install:task-test:pip:default:wheels/example_pkg-1.2.3-py3-none-any.whl",
    "install:task-test:pip:https://download.pytorch.org/whl/cpu:torch,torchvision",
    "uninstall:task-test:numpy",
    "delete:task-test",
  ]);
  const installTool = tools.find((candidate) => candidate.name === ENVIRONMENT_TOOL_NAMES.install)!;
  assert.match(installTool.description, /Leave versions unpinned unless specifically required/);
  const installSchema = installTool.parameters as unknown as {
    properties: {
      indexUrl: { maxLength?: number };
      manager: { anyOf: Array<{ const: string }> };
      packages: { description?: string; maxItems?: number; minItems?: number };
    };
    required?: string[];
  };
  assert.match(installSchema.properties.packages.description ?? "", /omit exact == pins unless specifically required/i);
  assert.equal(installSchema.properties.packages.minItems, 1);
  assert.equal(installSchema.properties.indexUrl.maxLength, 2_048);
  assert.deepEqual(installSchema.properties.manager.anyOf.map((option) => option.const), ["conda", "pip"]);
  assert.ok(installSchema.required?.includes("environmentId"));
  assert.ok(installSchema.required?.includes("packages"));
  assert.equal(installSchema.required?.includes("manager"), false);
});

test("built-in workspace tool names use the strict provider-safe alphabet", () => {
  const unavailable = async () => ({}) as never;
  const tools = createWorkspaceTools(process.cwd(), {
    artifactDownload: unavailable,
    declareArtifact: unavailable,
    declareClaim: unavailable,
    declareEvidence: unavailable,
    enabledConnectorIds: [],
    environmentManagement: {
      create: unavailable,
      delete: unavailable,
      install: unavailable,
      list: async () => [],
      uninstall: unavailable,
    },
    environments: [],
    executePython: unavailable,
    executeScientific: unavailable,
    executeShell: unavailable,
    listArtifacts: unavailable,
    paperExtractPdf: unavailable,
    queryGraph: unavailable,
    readArtifact: unavailable,
    reviewCheckpoint: unavailable,
    runSubagent: unavailable,
    traceProvenance: unavailable,
    webFetch: unavailable,
    webSearch: unavailable,
  });

  assert.deepEqual(
    tools.filter((tool) => !/^[a-zA-Z0-9_-]+$/.test(tool.name)).map((tool) => tool.name),
    [],
  );
});

test("propose_skill_library_update only submits dry-run self-evolution proposals", async () => {
  let captured: unknown;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    proposeSkillLibraryUpdate: async (input) => {
      captured = input;
      return {
        createdAt: "2026-08-25T00:00:00.000Z",
        id: "proposal-1",
        libraryId: input.libraryId,
        rationale: input.rationale,
        request: input,
        result: { conflicts: [], diagnostics: [], diff: { added: [], deleted: [], modified: [] }, dryRun: true },
        sourceRefs: input.sourceRefs,
        status: "pending",
        updatedAt: "2026-08-25T00:00:00.000Z",
      };
    },
  });

  const tool = tools.find((candidate) => candidate.name === "propose_skill_library_update");
  assert.ok(tool);
  const result = await tool.execute("tool-call", {
    libraryId: "project-skills",
    operations: [{ package: { files: [{ content: "---\nname: learned-skill\ndescription: Learned workflow.\n---\n\nUse it.\n", path: "SKILL.md" }] }, type: "upsert" }],
    rationale: "A reusable workflow was found.",
  });
  assert.deepEqual(captured, {
    author: { kind: "self-evolution", name: "Agent self-evolution proposal" },
    dryRun: true,
    libraryId: "project-skills",
    operations: [{ package: { files: [{ content: "---\nname: learned-skill\ndescription: Learned workflow.\n---\n\nUse it.\n", path: "SKILL.md" }] }, type: "upsert" }],
    rationale: "A reusable workflow was found.",
    sourceRefs: [],
  });
  assert.match(result.content[0]?.text ?? "", /proposal-1/);
});

test("propose_skill_library_update can generate valid SKILL.md from structured fields", async () => {
  let captured: unknown;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    proposeSkillLibraryUpdate: async (input) => {
      captured = input;
      return {
        createdAt: "2026-08-25T00:00:00.000Z",
        id: "proposal-structured",
        libraryId: input.libraryId,
        rationale: input.rationale,
        request: input,
        result: { conflicts: [], diagnostics: [], diff: { added: [], deleted: [], modified: [] }, dryRun: true },
        sourceRefs: input.sourceRefs,
        status: "pending",
        updatedAt: "2026-08-25T00:00:00.000Z",
      };
    },
  });

  const tool = tools.find((candidate) => candidate.name === "propose_skill_library_update");
  assert.ok(tool);
  await tool.execute("tool-call", {
    libraryId: "project-skills",
    operations: [{
      skill: {
        description: "Reusable checks for tiny task outputs.",
        instructions: "Check the task output, record reusable steps, and keep the result concise.",
        metadata: { source: "self-evolution" },
        name: "tiny-task-check",
        version: "1.0.0",
      },
      type: "upsert_skill",
    }],
    rationale: "The same tiny task pattern recurred.",
  });

  const operation = (captured as { operations: Array<{ package: { files: Array<{ content: string; path: string }> }; type: string }> }).operations[0]!;
  assert.equal(operation.type, "upsert");
  assert.equal(operation.package.files[0]?.path, "SKILL.md");
  assert.match(operation.package.files[0]?.content ?? "", /^---\nname: "tiny-task-check"\ndescription: "Reusable checks for tiny task outputs\."/);
  assert.match(operation.package.files[0]?.content ?? "", /\n---\n\nCheck the task output/);
});

test("publish_skill_library_update submits selected proposals", async () => {
  let captured: unknown;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    publishSkillLibraryUpdate: async (input) => {
      captured = input;
      return {
        proposals: input.proposalIds.map((id) => ({
          createdAt: "2026-08-25T00:00:00.000Z",
          id,
          libraryId: "project-skills",
          rationale: "Ready to publish.",
          request: { author: { kind: "self-evolution" }, operations: [] },
          result: { conflicts: [], diagnostics: [], diff: { added: [], deleted: [], modified: [] }, dryRun: true },
          sourceRefs: [],
          status: "published",
          updatedAt: "2026-08-25T00:00:00.000Z",
        })),
        result: {
          conflicts: [],
          diagnostics: [],
          diff: { added: [], deleted: [], modified: [] },
          dryRun: false,
          version: {
            author: { kind: "self-evolution" },
            contentHash: "a".repeat(64),
            createdAt: "2026-08-25T00:00:00.000Z",
            id: "version-1",
            libraryId: "project-skills",
            skills: [],
          },
        },
      };
    },
  });

  const tool = tools.find((candidate) => candidate.name === "publish_skill_library_update");
  assert.ok(tool);
  const result = await tool.execute("tool-call", { proposalIds: ["proposal-1", "proposal-2"] });
  assert.deepEqual(captured, { proposalIds: ["proposal-1", "proposal-2"] });
  assert.match(result.content[0]?.text ?? "", /version-1/);
});

test("skill loading reads frozen instructions directly by exact id", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    skills: [{
      content: "Follow the frozen selected workflow.",
      description: "Workflow for selected progressive loading tests.",
      hash: "b".repeat(64),
      id: "selected-skill",
      packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill",
      readResource: () => { throw new Error("not used"); },
      resources: [{ hash: "a".repeat(64), kind: "reference", path: "references/guide.md", size: 24 }],
      revision: 3,
      version: "1.0.0",
    }, {
      content: "Other instructions.",
      description: "Unrelated workflow.",
      hash: "c".repeat(64),
      id: "other-skill",
      packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/other-skill",
      readResource: () => { throw new Error("not used"); },
      resources: [],
      revision: 1,
      version: "1.0.0",
    }],
  });

  assert.equal(tools.some((candidate) => candidate.name === "describe_skill"), false);

  const readSkill = tools.find((candidate) => candidate.name === "read_skill");
  assert.ok(readSkill);
  const loaded = await readSkill.execute("tool-call", { skillId: "selected-skill" });
  const loadedText = loaded.content[0]?.type === "text" ? loaded.content[0].text : "";
  assert.match(loadedText, /Selected skill selected-skill@1\.0\.0 \(revision 3\)/);
  assert.match(loadedText, /Follow the frozen selected workflow/);
  assert.match(loadedText, /references\/guide\.md \(reference, 24 bytes\)/);
  assert.equal((loaded.details as { revision?: number }).revision, 3);
});

test("read_skill_resource exposes only resources from selected frozen skills", async () => {
  let requestedPath = "";
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    skills: [{
      content: "Use selected instructions.",
      description: "Selected skill with one reference.",
      hash: "b".repeat(64),
      id: "selected-skill",
      packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill",
      readResource: (path) => {
        requestedPath = path;
        return {
          content: "Frozen reference content",
          hash: "a".repeat(64),
          path,
          revision: 3,
          skillId: "selected-skill",
          size: 24,
        };
      },
      resources: [{ hash: "a".repeat(64), kind: "reference", path: "references/guide.md", size: 24 }],
      revision: 3,
      version: "1.0.0",
    }],
  });

  const tool = tools.find((candidate) => candidate.name === "read_skill_resource");
  assert.ok(tool);
  const schema = tool.parameters as { properties?: { skillId?: { anyOf?: Array<{ const?: string }> } } };
  assert.deepEqual(schema.properties?.skillId?.anyOf?.map((item) => item.const), ["selected-skill"]);
  const result = await tool.execute("tool-call", { path: "references/guide.md", skillId: "selected-skill" });
  assert.equal(requestedPath, "references/guide.md");
  assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "Frozen reference content");
  assert.equal((result.details as { revision?: number }).revision, 3);
  await assert.rejects(
    tool.execute("tool-call", { path: "references/guide.md", skillId: "unselected-skill" } as never),
    /not selected/,
  );
});

test("ordinary file and shell tools use the pre-mounted complete frozen Skill package", async (context) => {
  const fixtureRoot = resolve(process.cwd(), ".tmp", `mounted-skill-${process.pid}-${Date.now()}`);
  const root = resolve(fixtureRoot, "workspace");
  const skillRoot = resolve(fixtureRoot, "skill-snapshot");
  await Promise.all([
    mkdir(root, { recursive: true }),
    mkdir(resolve(skillRoot, "selected-skill", "scripts"), { recursive: true }),
    mkdir(resolve(skillRoot, "selected-skill", "references"), { recursive: true }),
  ]);
  await writeFile(resolve(skillRoot, "selected-skill", "SKILL.md"), "Frozen instructions\n");
  await writeFile(resolve(skillRoot, "selected-skill", "references", "guide.md"), "Frozen guide\n");
  await writeFile(resolve(skillRoot, "selected-skill", "scripts", "run.sh"), "printf 'not auto-run\\n'\n");
  context.after(() => rm(fixtureRoot, { force: true, recursive: true }));
  const executedCodes: string[] = [];
  const executedToolCallIds: (string | undefined)[] = [];
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    executeShell: async (code, _kernelMode, _signal, toolCallId): Promise<ShellExecutionResult> => {
      executedCodes.push(code);
      executedToolCallIds.push(toolCallId);
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: [], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: {}, executionId: "shell", exitCode: 0, finishedAt: timestamp,
        kernelId: "shell", kernelMode: "ephemeral", language: "shell", modifiedFiles: [],
        networkPolicy: "none", runnerVersion: "test", sandbox: "bubblewrap", startedAt: timestamp,
        stderr: "", stdout: "ok\n", workingDirectory: "/workspace",
      };
    },
    skillPackagesRoot: skillRoot,
    skills: [{
      content: "Frozen instructions",
      description: "Selected complete package.",
      hash: "b".repeat(64),
      id: "selected-skill",
      packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill",
      readResource: () => { throw new Error("not used"); },
      resources: [{ hash: "a".repeat(64), kind: "script", path: "scripts/run.sh", size: 22 }],
      revision: 7,
      version: "1.0.0",
    }],
  });

  assert.equal(tools.some((candidate) => candidate.name === "materialize_skill_resource"), false);
  await assert.rejects(readFile(resolve(root, "skills", "selected-skill", "SKILL.md")), /ENOENT/);
  const readTool = tools.find((candidate) => candidate.name === "read_file");
  const listTool = tools.find((candidate) => candidate.name === "list_files");
  const shellTool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(readTool);
  assert.ok(listTool);
  assert.ok(shellTool);

  // Tool descriptions are model-visible, so they must address the mounts through
  // the variables. A bare /skills is only a real path under bubblewrap and would
  // send the model to a non-existent location on macOS Seatbelt.
  assert.match(shellTool.description, /\$SCIENCEDISCOVERY_SKILLS_DIR/);
  for (const tool of tools) {
    assert.doesNotMatch(tool.description, /(^|[^A-Z_])\/skills\b/, `${tool.name} description hardcodes the bind path`);
    assert.doesNotMatch(tool.description, /(^|[^A-Z_])\/skill-extensions\b/, `${tool.name} description hardcodes the bind path`);
  }

  // The prompt advertises the environment-variable form, which these Node-side
  // tools never see expanded; the bubblewrap bind path stays valid as an alias.
  for (const packageRoot of [
    "$SCIENCEDISCOVERY_SKILLS_DIR",
    "${SCIENCEDISCOVERY_SKILLS_DIR}",
    "/skills",
  ]) {
    const readResult = await readTool.execute("read", { path: `${packageRoot}/selected-skill/SKILL.md` });
    assert.equal(readResult.content[0]?.type === "text" ? readResult.content[0].text : "", "Frozen instructions\n");
  }
  const listed = await listTool.execute("list", {});
  assert.match(
    listed.content[0]?.type === "text" ? listed.content[0].text : "",
    /\$SCIENCEDISCOVERY_SKILLS_DIR\/selected-skill\/scripts\/run\.sh/,
  );

  // Every accepted spelling produces the same portable command, so a script runs
  // by path on bubblewrap and on macOS Seatbelt, where /skills does not exist.
  for (const scriptPath of [
    "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill/scripts/run.sh",
    "/skills/selected-skill/scripts/run.sh",
  ]) {
    await shellTool.execute("shell", { arguments: ["value with spaces"], kernelMode: "ephemeral", scriptPath });
  }
  assert.deepEqual(executedCodes, [
    "/usr/bin/bash \"${SCIENCEDISCOVERY_SKILLS_DIR}\"/'selected-skill/scripts/run.sh' 'value with spaces'",
    "/usr/bin/bash \"${SCIENCEDISCOVERY_SKILLS_DIR}\"/'selected-skill/scripts/run.sh' 'value with spaces'",
  ]);
  // The Skill mount must not cost run_shell its file-provenance attribution.
  assert.deepEqual(executedToolCallIds, ["shell", "shell"]);
});

test("restrictSkillPackageReads hides Skill packages from list_files and read_file while keeping run_shell scriptPath runnable", async (context) => {
  const root = await mkdtemp(resolve(tmpdir(), "sd-workspace-skill-restrict-"));
  const skillRoot = await mkdtemp(resolve(tmpdir(), "sd-workspace-skill-restrict-pkg-"));
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(skillRoot, { recursive: true, force: true });
  });
  await mkdir(resolve(skillRoot, "selected-skill", "scripts"), { recursive: true });
  await writeFile(resolve(skillRoot, "selected-skill", "SKILL.md"), "Frozen instructions\n");
  await writeFile(resolve(skillRoot, "selected-skill", "scripts", "run.sh"), "#!/usr/bin/bash\necho ok\n");
  await writeFile(resolve(root, "notes.txt"), "workspace note\n");

  const executedCodes: string[] = [];
  const tools = createWorkspaceTools(root, {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    executeShell: async (code): Promise<ShellExecutionResult> => {
      executedCodes.push(code);
      const timestamp = new Date().toISOString();
      return {
        cgroupMode: "none", createdFiles: [], environmentRevisionId: SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
        environmentVariables: {}, executionId: "shell", exitCode: 0, finishedAt: timestamp,
        kernelId: "shell", kernelMode: "ephemeral", language: "shell", modifiedFiles: [],
        networkPolicy: "none", runnerVersion: "test", sandbox: "bubblewrap", startedAt: timestamp,
        stderr: "", stdout: "ok\n", workingDirectory: "/workspace",
      };
    },
    restrictSkillPackageReads: true,
    skillPackagesRoot: skillRoot,
  });

  const readTool = tools.find((candidate) => candidate.name === "read_file");
  const listTool = tools.find((candidate) => candidate.name === "list_files");
  const shellTool = tools.find((candidate) => candidate.name === "run_shell");
  assert.ok(readTool && listTool && shellTool);

  const listed = await listTool.execute("list", {});
  const listedText = listed.content[0]?.type === "text" ? listed.content[0].text : "";
  assert.match(listedText, /notes\.txt/);
  assert.doesNotMatch(listedText, /selected-skill|\$SCIENCEDISCOVERY_SKILLS_DIR/);
  assert.deepEqual((listed.details as { skillFiles?: unknown[] }).skillFiles, undefined);

  for (const packageRoot of ["$SCIENCEDISCOVERY_SKILLS_DIR", "${SCIENCEDISCOVERY_SKILLS_DIR}", "/skills"]) {
    await assert.rejects(
      () => readTool.execute("read", { path: `${packageRoot}/selected-skill/SKILL.md` }),
      /read_skill, not read_file/,
    );
  }

  await shellTool.execute("shell", { kernelMode: "ephemeral", scriptPath: "$SCIENCEDISCOVERY_SKILLS_DIR/selected-skill/scripts/run.sh" });
  assert.deepEqual(executedCodes, [
    "/usr/bin/bash \"${SCIENCEDISCOVERY_SKILLS_DIR}\"/'selected-skill/scripts/run.sh'",
  ]);
});

test("create_skill requires the selected skill-creator instructions before mutating the catalog", async () => {
  let request: CreateSkillPackageRequest | undefined;
  const tools = createWorkspaceTools(process.cwd(), {
    createSkill: async (input) => {
      request = input;
      return {
        createdAt: "2026-08-20T00:00:00.000Z",
        draftId: "11111111-1111-4111-8111-111111111111",
        fileCount: 1 + (input.resources?.length ?? 0),
        files: [{ content: input.instructions, path: "SKILL.md" }],
        name: input.name,
        updatedAt: "2026-08-20T00:00:00.000Z",
      };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    skills: [{
      content: "Create focused skills, then call create_skill exactly once.",
      description: "Create a Skill from an explicit user request.",
      hash: "c".repeat(64),
      id: "skill-creator",
      packagePath: "$SCIENCEDISCOVERY_SKILLS_DIR/skill-creator",
      readResource: () => { throw new Error("not used"); },
      resources: [],
      revision: 1,
      version: "1.0.0",
    }],
  });
  const create = tools.find((tool) => tool.name === "create_skill");
  const read = tools.find((tool) => tool.name === "read_skill");
  assert.ok(create);
  assert.ok(read);

  const parameters = {
    description: "Checks a result against a reusable rubric.",
    instructions: "# Workflow\n\nApply the rubric and report failures.",
    name: "rubric-checker",
    resources: [{ content: "# Rubric\n\n- Complete\n", path: "references/rubric.md" }],
    version: "1.0.0",
  };
  await assert.rejects(create.execute("create-before-read", parameters), /Load skill-creator/);
  await read.execute("read-creator", { skillId: "skill-creator" });
  const result = await create.execute("create-after-read", parameters);

  assert.equal(request?.name, "rubric-checker");
  assert.equal(request?.metadata?.version, "1.0.0");
  assert.equal(request?.resources?.[0]?.path, "references/rubric.md");
  assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /pending draft/);
  assert.doesNotMatch(result.content[0]?.type === "text" ? result.content[0].text : "", /Apply the rubric|"files"/);
});

test("subagent tools preserve structured governance inputs", async () => {
  const timestamp = new Date().toISOString();
  let subagentDescription = "";
  let subagentSpecialistId: string | undefined;
  let subagentMaxTurns: number | undefined;
  let subagentTimeoutSeconds: number | undefined;
  const tools = createWorkspaceTools(process.cwd(), {
    analysisPreflightEnabled: true,
    workflowProfiles: [{ skillId: "research-workflow", profiles: [{ id: "data", description: "Analysis only" }] }],
    runSubagent: async (input): Promise<Subagent> => {
      subagentDescription = input.description;
      subagentSpecialistId = input.specialistId;
      subagentMaxTurns = input.maxTurns;
      subagentTimeoutSeconds = input.timeoutSeconds;
      return {
        createdAt: timestamp,
        id: "subagent-1",
        input,
        maxTurns: input.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
        parentTurnId: "turn-1",
        sessionId: "session-1",
        status: "completed",
        steps: [{
          content: "Method A found a stable result.",
          createdAt: timestamp,
          id: "assistant-result",
          kind: "assistant",
          status: "completed",
        }],
        timeoutSeconds: input.timeoutSeconds ?? DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
        turnCount: 1,
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    specialists: [{
      connectorIds: ["pubmed"],
      description: "Reviews biomedical evidence and citation quality.",
      allowedTools: ["mcp__pubmed__search"],
      enabledSkillIds: ["evidence-extractor"],
      id: "specialist-evidence",
      name: "Evidence reviewer",
    }, {
      connectorIds: [],
      description: "Builds and debugs analysis code.",
      enabledSkillIds: [],
      id: "specialist-code",
      name: "Code implementer",
    }],
  });

  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);
  const taskProperties = (task.parameters as unknown as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(Object.keys(taskProperties).toSorted(), [
    "analysisPhase",
    "brief",
    "description",
    "inputPaths",
    "inputSources",
    "max_turns",
    "planReviewTaskId",
    "planTaskId",
    "prompt",
    "specialistId",
    "subagent_type",
    "timeout_seconds",
    "tools",
    "workflow",
  ]);
  const source = { subagentId: "analysis", paths: ["results.csv"] };
  const acceptsSource = (fields: Record<string, string>) => Check(task.parameters, {
    description: "Report", prompt: "Use the analysis results", inputSources: [{ ...source, ...fields }],
  });
  assert.ok(acceptsSource({}));
  assert.ok(acceptsSource({ checkpointId: "saved" }));
  assert.ok(acceptsSource({ snapshotFromTaskId: "judge" }));
  assert.equal(acceptsSource({ checkpointId: "saved", snapshotFromTaskId: "judge" }), false);
  assert.deepEqual(taskProperties.subagent_type, {
    description: "Legacy preset or skill label. Use specialistId to select a specialist. Omit this label or use general or general-purpose to apply smaller explicit max_turns and timeout_seconds. Other labels retain at least the preset defaults and may match a scoped skill. An unknown label creates no role.",
    maxLength: 80,
    minLength: 1,
    type: "string",
  });
  assert.deepEqual(taskProperties.max_turns, {
    default: DEFAULT_SUBAGENT_MAX_TURNS,
    description: "Model-turn budget; independent of the wall-clock timeout.",
    maximum: MAX_SUBAGENT_MAX_TURNS,
    minimum: 1,
    type: "integer",
  });
  assert.deepEqual(taskProperties.timeout_seconds, {
    default: DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
    description: "Hard wall-clock limit in seconds, including model and tool waits.",
    maximum: MAX_SUBAGENT_TIMEOUT_SECONDS,
    minimum: 1,
    type: "integer",
  });
  assert.match(JSON.stringify(taskProperties.specialistId), /specialist-evidence/);
  assert.match(JSON.stringify(taskProperties.specialistId), /specialist-code/);
  assert.match(JSON.stringify(taskProperties.specialistId), /Reviews biomedical evidence and citation quality/);
  assert.match(JSON.stringify(taskProperties.specialistId), /tool ceiling: mcp__pubmed__search.*cannot be widened/);
  assert.equal(JSON.stringify(task.parameters).split("Reviews biomedical evidence and citation quality.").length - 1, 1);
  assert.doesNotMatch(task.description, /Available specialists|specialist-code|specialist-evidence/);
  assert.match(task.description, /wait for its terminal result/);
  assert.match(task.description, /user requests an available specialist.*specialistId.*short answer/u);
  assert.match(task.description, /artifact ID\/version/);
  assert.match(JSON.stringify(taskProperties.prompt), /description never substitutes for prompt/);
  assert.match(JSON.stringify(taskProperties.prompt), /Group related lookups in one task/u);
  const briefSchema = taskProperties.brief as { properties: Record<string, unknown> };
  assert.equal(Object.hasOwn(briefSchema.properties, "version"), false, "version is server-owned, not model-authored");
  assert.match(JSON.stringify(taskProperties.brief), /takes precedence over conflicting prompt/);
  assert.match(JSON.stringify(taskProperties.tools), /omitted uses the preset; null adds no caller restriction; \[\] allows no tools/);
  assert.equal(Check(task.parameters, { description: "Compare method A" }), false, "prompt remains required by the task schema");
  assert.equal(Check(task.parameters, { description: "Compare method A", prompt: "Run method A." }), true, "minimal delegation remains valid");
  const acceptance = { collaborationRules: ["Return artifact IDs"], constraints: ["Use verified inputs"],
    goal: "Publish report", outputRequirements: ["report.md"] };
  assert.equal(Check(task.parameters, { description: "Report", prompt: "Write report", brief: { ...acceptance, outputJsonSchema: {} } }), false,
    "the model-facing contract rejects an accidental empty JSON schema before dispatch");
  assert.equal(Check(task.parameters, { description: "Repair", prompt: "Reuse package",
    inputSources: [{ subagentId: "analysis", paths: ["scripts/", "data/", "grouping_plan.json"] }] }), true);
  const result = await task.execute("task-call", {
    workflow: { skillId: "research-workflow", profiles: ["data"] },
    analysisPhase: "implement", planReviewTaskId: "accepted-review", planTaskId: "grouping-plan",
    brief: {
      collaborationRules: ["Work independently", "Return one final JSON object"],
      constraints: ["Use only visible workspace files"],
      goal: "Evaluate method A independently",
      outputJsonSchema: {
        additionalProperties: false,
        properties: { summary: { type: "string" } },
        required: ["summary"],
        type: "object",
      },
      outputRequirements: ["Return a summary field"],
      version: 1,
    },
    description: "Compare method A",
    inputPaths: ["data/results.csv"],
    tools: [],
    max_turns: 900,
    prompt: "Read the inputs, run method A, and summarize the result.",
    specialistId: "specialist-evidence",
    subagent_type: "method-a-worker",
    timeout_seconds: 12_000,
  });
  assert.equal(subagentDescription, "Compare method A");
  assert.equal(subagentSpecialistId, "specialist-evidence");
  assert.equal(subagentMaxTurns, 900);
  assert.equal(subagentTimeoutSeconds, 12_000);
  assert.equal((result.details as { subagent: Subagent }).subagent.input.analysisPhase, "implement");
  assert.deepEqual((result.details as { subagent: Subagent }).subagent.input.workflow, { skillId: "research-workflow", profiles: ["data"] });
  assert.equal((result.details as { subagent: Subagent }).subagent.input.planReviewTaskId, "accepted-review");
  assert.deepEqual((result.details as { subagent: Subagent }).subagent.input.inputPaths, ["data/results.csv"]);
  assert.deepEqual((result.details as { subagent: Subagent }).subagent.input.tools, []);
  assert.equal((result.details as { subagent: Subagent }).subagent.input.subagentType, "method-a-worker");
  assert.equal((result.details as { subagent: Subagent }).subagent.input.brief?.goal, "Evaluate method A independently");
  assert.equal((result.details as { subagent: Subagent }).subagent.input.prompt, "Read the inputs, run method A, and summarize the result.");
  assert.deepEqual(JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : ""), {
    artifacts: [],
    artifact_read_hint: "Use read_artifact with artifact_id and version. Child workspace paths are not parent-local paths.",
    finalText: "Method A found a stable result.",
    id: "subagent-1",
    analysis_handoff: { task_id: "subagent-1", phase: "implement", planTaskId: "grouping-plan", planReviewTaskId: "accepted-review",
      next_step: "Evaluate the actual implementation outputs; plan approval does not replace full result evaluation." },
    status: "completed",
    stopReason: "completed",
    subagent_result_sha256: "dc9504f060f70663d4d4ea2b53542286e3bf97d0254c771bb899838d3842e4f5",
    // This record is built by hand, so of course the two agree; when production
    // clamps 300 or 900 to the engine ceiling the effective value is lower.
    subagent_turn_budget: { configured: 900, effective: 900 },
    subagent_status: "completed",
    // Every stop now carries its reason, not only the three the old contract
    // listed, so a consumer that reads only this field sees it here too (#1893).
    subagent_stop_reason: "completed",
    subagent_token_usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    turnCount: 1,
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
  });
  assert.doesNotMatch(result.content[0]?.type === "text" ? result.content[0].text : "", /Read the inputs/);
  assert.doesNotMatch(result.content[0]?.type === "text" ? result.content[0].text : "", /steps/);
});

test("a task call that leaves out a required argument is answered before any subagent starts", async () => {
  const timestamp = new Date().toISOString();
  let started = 0;
  const tools = createWorkspaceTools(process.cwd(), {
    runSubagent: async (input): Promise<Subagent> => {
      started += 1;
      return {
        createdAt: timestamp,
        id: "subagent-1",
        input,
        maxTurns: input.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
        parentTurnId: "turn-1",
        sessionId: "session-1",
        status: "completed",
        steps: [{
          content: "The CSV has no missing values.",
          createdAt: timestamp,
          id: "assistant-result",
          kind: "assistant",
          status: "completed",
        }],
        timeoutSeconds: input.timeoutSeconds ?? DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
        turnCount: 1,
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      };
    },
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);
  assert.deepEqual(task.requiredArguments, ["description", "prompt"], "the task tool declares what it cannot run without");
  assert.doesNotMatch(JSON.stringify(task.parameters), /analysisPhase|planReviewTaskId|"workflow"/, "ordinary tasks retain their existing compact schema");

  // The first call of a specialist delegation may arrive without its instructions.
  const withoutPrompt = await task.execute("task-call", { description: "Check the uploaded CSV" } as never);
  assert.equal(started, 0, "a call without its instructions never reaches a subagent");
  assert.equal(withoutPrompt.isError, true);
  const details = withoutPrompt.details as { ok: boolean; error: { code: string; message: string; retryable: boolean } };
  assert.equal(details.ok, false);
  assert.equal(details.error.code, "INVALID_TOOL_ARGUMENTS");
  assert.equal(details.error.retryable, true, "the model is told the call can be re-issued");
  assert.match(details.error.message, /"prompt" is required/);
  assert.match(details.error.message, /never substitutes for it/);
  assert.deepEqual(JSON.parse(withoutPrompt.content[0]!.text), details, "the model reads the same answer");

  // An empty prompt is no instructions either.
  const emptyPrompt = await task.execute("task-call", { description: "Check the uploaded CSV", prompt: "  " } as never);
  assert.equal(started, 0);
  assert.equal(emptyPrompt.isError, true);
  assert.match((emptyPrompt.details as { error: { message: string } }).error.message, /"prompt" is required/);

  const withoutDescription = await task.execute("task-call", { prompt: "Read the CSV." } as never);
  assert.equal(started, 0);
  assert.equal(withoutDescription.isError, true);
  assert.match((withoutDescription.details as { error: { message: string } }).error.message, /"description" is required/);

  // A complete call still delegates.
  const complete = await task.execute("task-call", { description: "Check the uploaded CSV", prompt: "Read the CSV and report its quality." } as never);
  assert.equal(started, 1, "a complete call starts exactly one subagent");
  assert.equal(complete.isError, undefined);
  const inheritedInput = (complete.details as { subagent: Subagent }).subagent.input;
  assert.equal(Object.hasOwn(inheritedInput, "tools"), false);
  assert.equal(Object.hasOwn(inheritedInput, "specialistId"), false);
  const unrestricted = await task.execute("task-null-tools", {
    description: "Inspect", prompt: "Inspect inputs.", tools: null,
  } as never);
  assert.equal((unrestricted.details as { subagent: Subagent }).subagent.input.tools, null);
});

test("subagent result joins adjacent streamed assistant fragments", () => {
  const timestamp = new Date().toISOString();
  const subagent = {
    steps: [{
      content: "An earlier progress note.",
      createdAt: timestamp,
      id: "earlier-assistant",
      kind: "assistant" as const,
      status: "completed" as const,
    }, {
      content: "tool boundary",
      createdAt: timestamp,
      id: "tool",
      kind: "tool" as const,
      status: "completed" as const,
    }, {
      content: "Header: x,y\n",
      createdAt: timestamp,
      id: "final-fragment-1",
      kind: "assistant" as const,
      status: "completed" as const,
    }, {
      content: "Last: 5,25\nPASS",
      createdAt: timestamp,
      id: "final-fragment-2",
      kind: "assistant" as const,
      status: "completed" as const,
    }],
  };
  assert.equal(subagentFinalText(subagent), "Header: x,y\nLast: 5,25\nPASS");
});

test("two task tool calls can run subagents concurrently", async () => {
  const timestamp = new Date().toISOString();
  let active = 0;
  let maxActive = 0;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    listArtifacts: async () => [
      { id: "artifact-a", name: "sources.md", currentVersion: 2, originMeta: { subagentId: "subagent-a" } },
      { id: "artifact-b", name: "sources.md", currentVersion: 1, originMeta: { subagentId: "subagent-b" } },
      { id: "deleted", name: "old.md", currentVersion: 1, deletedAt: timestamp, originMeta: { subagentId: "subagent-a" } },
      { id: "unrelated", name: "parent.md", currentVersion: 1 },
    ] as Awaited<ReturnType<NonNullable<Parameters<typeof createWorkspaceTools>[1]["listArtifacts"]>>>,
    runSubagent: async (input): Promise<Subagent> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      active -= 1;
      return {
        createdAt: timestamp,
        id: `subagent-${input.description}`,
        input,
        maxTurns: input.maxTurns ?? DEFAULT_SUBAGENT_MAX_TURNS,
        parentTurnId: "turn-1",
        sessionId: "session-1",
        status: "completed",
        steps: [],
        timeoutSeconds: input.timeoutSeconds ?? DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
        turnCount: 1,
      };
    },
  });
  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);

  const results = await Promise.all([
    task.execute("task-a", { description: "a", prompt: "Run A" }),
    task.execute("task-b", { description: "b", prompt: "Run B" }),
  ]);

  assert.equal(maxActive, 2);
  assert.deepEqual(results.map((result) => (result.details as { subagent: Subagent }).subagent.id), ["subagent-a", "subagent-b"]);
  const summaries = results.map((result) => JSON.parse((result.content[0] as { text: string }).text));
  assert.deepEqual(summaries[0].artifacts, [{ artifact_id: "artifact-a", name: "sources.md", version: 2 }]);
  assert.deepEqual(summaries[1].artifacts, [{ artifact_id: "artifact-b", name: "sources.md", version: 1 }]);
  assert.match(task.description, /child workspace is isolated/);
});

test("task tool uses listSubagentArtifacts so shared-name versions list the child's own artifact", async () => {
  const timestamp = new Date().toISOString();
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    // Simulate a second child appending v2 to an Artifact whose originMeta.subagentId belongs to the first child.
    listArtifacts: async () => [{
      createdAt: timestamp,
      createdInSessionId: "session-1",
      createdInSessionTitle: "Session 1",
      currentVersion: 2,
      id: "shared-artifact",
      kind: "markdown",
      logicalName: "notes.md",
      name: "notes.md",
      origin: "llm_declared",
      originMeta: { subagentId: "subagent-first" },
      projectId: "project-1",
      sessionId: "session-1",
      updatedAt: timestamp,
    }],
    listSubagentArtifacts: async (subagentId) => subagentId === "subagent-second"
      ? [{ artifactId: "shared-artifact", name: "notes.md", version: 2 }]
      : [],
    runSubagent: async (input): Promise<Subagent> => ({
      createdAt: timestamp,
      id: `subagent-${input.description}`,
      input,
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      parentTurnId: "turn-1",
      sessionId: "session-1",
      status: "completed",
      steps: [],
      timeoutSeconds: DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
      turnCount: 1,
    }),
  });
  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);
  const res = await task.execute("task-second", { description: "second", prompt: "Write notes" });
  const summary = JSON.parse((res.content[0] as { text: string }).text);
  assert.deepEqual(summary.artifacts, [{ artifact_id: "shared-artifact", name: "notes.md", version: 2 }]);
});

test("task tool summarizes failed subagents with status contract metadata", async () => {
  const timestamp = new Date().toISOString();
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    runSubagent: async (input): Promise<Subagent> => ({
      createdAt: timestamp,
      error: "Subagent result validation failed: missing summary",
      id: "subagent-failed",
      input,
      maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
      parentTurnId: "turn-1",
      resultValidation: {
        errors: ["missing summary"],
        status: "failed",
        validatedAt: timestamp,
      },
      sessionId: "session-1",
      status: "failed",
      steps: [{
        content: "I could not produce the requested JSON.",
        createdAt: timestamp,
        id: "assistant-result",
        kind: "assistant",
        status: "completed",
      }],
      timeoutSeconds: DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
      turnCount: 1,
    }),
  });
  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);

  const result = await task.execute("task-call", {
    description: "Invalid structured result",
    prompt: "Return structured JSON.",
  });
  const summary = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "") as Record<string, unknown>;

  assert.equal(summary.status, "failed");
  assert.equal(summary.subagent_status, "failed");
  assert.equal(summary.stopReason, "result_validation_failed");
  assert.equal(summary.subagent_error, "Subagent result validation failed: missing summary");
  // One body, named for what it is; the two duplicate keys are gone (#1107).
  assert.equal(summary.subagent_result_brief, undefined);
  assert.equal(summary.brief, undefined);
  assert.equal(summary.finalText, "I could not produce the requested JSON.");
  assert.deepEqual((summary.resultValidation as { status?: string } | undefined)?.status, "failed");
});

test("an oversized child result says what it left out and where the rest is", async () => {
  const timestamp = new Date().toISOString();
  const full = "F".repeat(20_105);
  let stored: string | undefined;
  const tools = createWorkspaceTools(process.cwd(), {
    runSubagent: async (input): Promise<Subagent> => ({
      createdAt: timestamp,
      id: "subagent-big",
      input,
      maxTurns: 300,
      effectiveMaxTurns: 128,
      parentTurnId: "turn-1",
      sessionId: "session-1",
      status: "completed",
      steps: [{
        content: full, createdAt: timestamp, id: "assistant-big", kind: "assistant", status: "completed",
      }],
      timeoutSeconds: DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
      turnCount: 128,
    }),
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    saveSubagentResult: async (text) => { stored = text; return { ref: "tool-output-abc" }; },
  });
  const task = tools.find((tool) => tool.name === "task")!;
  const result = await task.execute("task-call", { description: "Collect records", prompt: "Return every record." },
    new AbortController().signal, undefined);
  const summary = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "") as Record<string, unknown>;

  // The whole body was handed to the store, so the pointer resolves to the full text.
  assert.equal(stored, full);
  assert.equal(summary.subagent_result_ref, "tool-output-abc");
  assert.equal(summary.subagent_result_truncated, true);
  assert.deepEqual(summary.subagent_result_chars, { delivered: 20_000, full: 20_105 });
  assert.equal((summary.finalText as string).length, 20_000);

  // The integrity field now describes what the parent actually received.
  assert.equal(summary.subagent_result_sha256, createHash("sha256").update((summary.finalText as string)).digest("hex"));
  assert.notEqual(summary.subagent_result_sha256, createHash("sha256").update(full).digest("hex"));

  // One body only: the two duplicate keys are gone, so a large handoff no longer
  // pays three times the characters and stop being parseable on the way in.
  assert.equal(summary.brief, undefined);
  assert.equal(summary.subagent_result_brief, undefined);

  // And the record says which bound actually stopped it.
  assert.deepEqual(summary.subagent_turn_budget, { configured: 300, effective: 128 });
});

test("filterTools inherits the parent tool set before applying the denylist", () => {
  const tools = [{ name: "read_file" }, { name: "run_python" }, { name: "task" }];
  assert.deepEqual(
    filterTools(tools, { allowed: null, disallowed: ["task"] }).map((tool) => tool.name),
    ["read_file", "run_python"],
  );
});

test("filterTools keeps only allowlisted tools", () => {
  const tools = [{ name: "read_file" }, { name: "run_python" }, { name: "run_shell" }];
  assert.deepEqual(
    filterTools(tools, { allowed: ["read_file", "run_shell"] }).map((tool) => tool.name),
    ["read_file", "run_shell"],
  );
});

test("filterTools denylist wins when a tool also appears in the allowlist", () => {
  const tools = [{ name: "read_file" }, { name: "task" }];
  assert.deepEqual(
    filterTools(tools, { allowed: ["read_file", "task"], disallowed: ["task"] }).map((tool) => tool.name),
    ["read_file"],
  );
});

test("independent SSH/SLURM jobs are not offered to the model", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("not used"); },
    executeShell: async () => { throw new Error("not used"); },
  });
  assert.equal(tools.some((tool) => tool.name === "propose_remote_job"), false);
  const shell = tools.find((tool) => tool.name === "run_shell")!;
  assert.match(JSON.stringify(shell.parameters), /runner_id.*local/);
  assert.equal(tools.some((tool) => tool.name === "run_python" || tool.name === "run_r"), false);
  assert.equal(JSON.stringify(shell.parameters).includes("environmentRevisionId"), false);
  assert.equal(JSON.stringify(shell.parameters).includes("kernelMode"), false);
});

test("workspace_transfer exposes explicit mappings and independent management operations", async () => {
  const calls: string[] = [];
  const record = {
    agentId: "agent-secret", createdAt: "2026-10-30T00:00:00.000Z", files: [{ sourcePath: "in", targetPath: "out" }],
    id: "transfer", progress: [{ bytes: 2, sha256: "hash-secret", size: 10, sourcePath: "in", state: "copying", targetPath: "out" }],
    sessionId: "session-secret", sourceSnapshotId: "snapshot-secret", sourceWorkspaceId: "own", state: "running", targetWorkspaceId: "remote",
  } as import("@sciencediscovery/schema").WorkspaceTransfer;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    workspaceTransfers: {
      workspaces: () => [{ id: "own", runnerId: "local", description: "Local" }],
      start: async (input) => { calls.push(JSON.stringify(input)); return record; },
      get: (id) => { calls.push(`status:${id}`); return record; },
      list: () => [record], cancel: async (id) => { calls.push(`cancel:${id}`); return record; },
    },
  });
  const tool = tools.find((tool) => tool.name === "workspace_transfer")!;
  assert.ok(tool);
  const listed = await tool.execute("list", { operation: "workspaces" });
  assert.match((listed.content[0] as { text: string }).text, /own/);
  await tool.execute("copy", { operation: "start", source_workspace_id: "own", target_workspace_id: "remote", files: [{ source_path: "in", target_path: "out" }] });
  assert.deepEqual(JSON.parse(calls[0]!), { sourceWorkspaceId: "own", targetWorkspaceId: "remote", files: [{ sourcePath: "in", targetPath: "out" }], conflict: "reject" });
  const status = await tool.execute("status", { operation: "status", transfer_id: "transfer" });
  const statusText = (status.content[0] as { text: string }).text;
  assert.match(statusText, /transferId.*transfer/);
  assert.doesNotMatch(statusText, /agent-secret|session-secret|snapshot-secret|hash-secret|"files"/);
  await tool.execute("cancel", { operation: "cancel", transfer_id: "transfer" });
  assert.deepEqual(calls.slice(1), ["status:transfer", "cancel:transfer"]);
  await assert.rejects(tool.execute("missing", { operation: "start" }), /explicit file mappings/);
});

test("Shell background mode and management tools do not start additional Shells", async () => {
  const calls: string[] = [];
  const job = {
    accepted: true, agentId: "agent", id: "job", provenance: "committed" as const,
    queuedAt: "2026-10-30T09:20:40.636Z", runnerId: "remote", sessionId: "session",
    state: "running" as const, turnId: "turn", workspaceId: "workspace",
    result: {
      cgroupMode: "none" as const, createdFiles: [], environmentRevisionId: "environment",
      environmentVariables: { SCIENCE_AGENT_RUNNER_TOKEN: "runner-secret" },
      executionId: "job", exitCode: 0, finishedAt: "2026-10-30T09:20:41.285Z",
      kernelId: "ephemeral:job", kernelMode: "ephemeral" as const, language: "shell" as const,
      modifiedFiles: [], networkPolicy: "none" as const, runnerVersion: "test",
      sandbox: "bubblewrap" as const, startedAt: "2026-10-30T09:20:40.755Z",
      stderr: "large stderr", stdout: "large stdout", workingDirectory: "/workspace",
    },
  } satisfies import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("legacy endpoint must not run"); },
    shellExecutions: {
      start: async (code, input, _signal, call, runner) => { calls.push(JSON.stringify({ code, input, call, runner })); return job; },
      wait: async (id, ms) => { calls.push(`wait:${id}:${ms}`); return job; },
      get: async () => job, list: () => [job],
      logs: async (id, cursor) => { calls.push(`logs:${id}:${cursor}`); return { chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }; },
      cancel: async (id) => { calls.push(`cancel:${id}`); return job; },
    },
  });
  const shell = tools.find((tool) => tool.name === "run_shell")!;
  const background = await shell.execute("background", { command: "python -m sample", background: true, runner_id: "remote", environment_id: "env", cwd: "input" });
  assert.equal(calls.length, 1, "background returns on acceptance without waiting");
  assert.deepEqual(JSON.parse(calls[0]!), { code: "python -m sample", input: { background: true, environmentId: "env", cwd: "input" }, call: "background", runner: "remote" });
  assert.match((background.content[0] as { text: string }).text, /still running/);
  assert.match((background.content[0] as { text: string }).text, /execution_id=\\"job\\"/);
  assert.match((background.content[0] as { text: string }).text, /Never run sleep, tail, sed/);
  await shell.execute("background-with-wait", { command: "python -m sample", background: true, wait_ms: 25 });
  assert.equal(calls.at(-1), "wait:job:25");
  await shell.execute("foreground", { command: "echo next", wait_ms: 5 });
  assert.equal(JSON.parse(calls[3]!).input.background, false);
  assert.equal(calls.at(-1), "wait:job:5");
  // A8 moved the bound out of the structural schema into execute: the model
  // still sees it in the description, and the union no longer carries `maximum`
  // (a structural maximum would reject before execute again). The expected text
  // is built from the constant, not written as a literal, so a change to the
  // bound cannot leave this assertion describing an older one.
  assert.match((shell.parameters as { properties?: { wait_ms?: { description?: string } } }).properties?.wait_ms?.description ?? "",
    new RegExp(`0\\.\\.${MAX_SHELL_FOREGROUND_WAIT_MS}`, "u"));
  await shell.execute("foreground-default-wait", { command: "echo next" });
  assert.equal(calls.at(-1), "wait:job:30000");
  const statusTool = tools.find((tool) => tool.name === "execution_status")!;
  assert.equal((statusTool.parameters as { properties?: { wait_ms?: { maximum?: number } } }).properties?.wait_ms?.maximum, 300_000);
  const badStatusKey = await statusTool.execute("bad-key", { executionId: "job" } as never);
  assert.equal(badStatusKey.isError, true);
  assert.match((badStatusKey.content[0] as { text: string }).text, /execution_id/);
  const status = await statusTool.execute("status", { execution_id: "job", wait_ms: 0 });
  const statusText = (status.content[0] as { text: string }).text;
  assert.doesNotMatch(statusText, /runner-secret|large stdout|large stderr|environmentVariables/);
  const statusView = JSON.parse(statusText) as Record<string, unknown>;
  assert.equal(statusView.startedAt, "2026-10-30T09:20:40.755Z");
  assert.equal(statusView.finishedAt, "2026-10-30T09:20:41.285Z");
  assert.equal(statusView.durationMs, 530);
  const listedResponse = await statusTool.execute("list", {});
  const listedView = (JSON.parse((listedResponse.content[0] as { text: string }).text) as { executions: Record<string, unknown>[] }).executions[0]!;
  assert.equal(listedView.startedAt, "2026-10-30T09:20:40.755Z");
  assert.equal(listedView.finishedAt, "2026-10-30T09:20:41.285Z");
  assert.equal(listedView.durationMs, 530);
  await statusTool.execute("status-default-wait", { execution_id: "job" });
  await statusTool.execute("status-long-wait", { execution_id: "job", wait_ms: 300_000 });
  await tools.find((tool) => tool.name === "execution_logs")!.execute("logs", { execution_id: "job", cursor: 3 });
  await tools.find((tool) => tool.name === "execution_cancel")!.execute("cancel", { execution_id: "job" });
  assert.deepEqual(calls.slice(-5), ["wait:job:0", "wait:job:60000", "wait:job:300000", "logs:job:3", "cancel:job"]);
});

test("execution_status reports timing only when it is known", async () => {
  const started = { id: "job", state: "running", queuedAt: "2026-10-30T09:20:40.000Z", startedAt: "2026-10-30T09:20:40.755Z", accepted: true, provenance: "committed" } as import("@sciencediscovery/schema").AgentShellExecution;
  const queued = { id: "queued", state: "queued", queuedAt: "2026-10-30T09:20:40.000Z", accepted: false, provenance: "pending" } as import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => started, wait: async () => started, get: async () => started, list: () => [started, queued],
      logs: async () => { throw new Error("unused"); }, cancel: async () => started,
    },
  });
  const statusTool = tools.find((tool) => tool.name === "execution_status")!;
  const running = JSON.parse((await statusTool.execute("status", { execution_id: "job", wait_ms: 0 })).content[0]!.text) as Record<string, unknown>;
  assert.equal(running.startedAt, "2026-10-30T09:20:40.755Z");
  assert.equal("finishedAt" in running, false);
  assert.equal("durationMs" in running, false);
  const listed = JSON.parse((await statusTool.execute("list", {})).content[0]!.text) as { executions: Record<string, unknown>[] };
  assert.equal("startedAt" in listed.executions[1]!, false);
  assert.equal("finishedAt" in listed.executions[1]!, false);
  assert.equal("durationMs" in listed.executions[1]!, false);
});

test("run_shell exposes a compact model result without execution internals or environment secrets", async () => {
  const result = {
    cgroupMode: "none" as const,
    createdFiles: ["report.txt"],
    environmentRevisionId: "revision-secret",
    environmentVariables: {
      SCIENCE_AGENT_RUNNER_TOKEN: "runner-secret",
      HTTP_PROXY: "http://proxy-secret",
      PATH: "/internal/path",
    },
    executionId: "duplicate-inner-id",
    exitCode: 127,
    finishedAt: "2026-10-30T09:20:41.285Z",
    kernelId: "ephemeral:execution",
    kernelMode: "ephemeral" as const,
    language: "shell" as const,
    modifiedFiles: ["notes.txt"],
    networkDeniedHosts: ["blocked.example:443"],
    networkPermission: {
      authorizationId: "spent-network-token",
      blockedHosts: [{ host: "blocked.example:443", reason: "not approved" }],
      hosts: ["blocked.example:443"],
      instruction: "Request the complete host set before a new execution",
      state: "blocked" as const,
    },
    networkPolicy: "domain-allowlist" as const,
    runnerVersion: "runner-internal",
    sandbox: "bubblewrap" as const,
    startedAt: "2026-10-30T09:20:40.755Z",
    stderr: "head: command not found\n",
    stdout: "shell-test:\nbash\n",
    workingDirectory: "/internal/workspace",
    workspaceSnapshot: { pool: "agent-state" as const, digest: `sha256:${"a".repeat(64)}` as const, size: 1, mediaType: "record" },
  };
  const execution = {
    accepted: true,
    agentId: "agent-internal",
    finalization: "committed" as const,
    finishedAt: "2026-10-30T09:20:41.285Z",
    id: "execution-visible",
    provenance: "committed" as const,
    queuedAt: "2026-10-30T09:20:40.636Z",
    result,
    runnerId: "runner-internal",
    runnerVersionId: `sha256:${"b".repeat(64)}`,
    sessionId: "session-internal",
    startedAt: "2026-10-30T09:20:40.755Z",
    state: "failed" as const,
    turnId: "turn-internal",
    workspaceId: "workspace-internal",
  } satisfies import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("managed path only"); },
    shellExecutions: {
      start: async () => execution,
      wait: async () => execution,
      get: async () => execution,
      list: () => [execution],
      logs: async () => { throw new Error("unused"); },
      cancel: async () => execution,
    },
  });

  const response = await tools.find((tool) => tool.name === "run_shell")!
    .execute("shell", { command: "test command" });
  const text = response.content[0]!.text;
  const [metadata, stdout, stderr] = text.split("\nstdout:\n").flatMap((part, index) => index === 0 ? [part] : part.split("\nstderr:\n"));
  const modelResult = { ...JSON.parse(metadata!), stdout, stderr };
  assert.deepEqual(modelResult, {
    executionId: "execution-visible",
    state: "failed",
    // The mock keeps the pre-#2058 `state: "failed"` shape for a command that
    // exited 127; the outcome is derived from the exit code the same way.
    outcome: "command-failed",
    exitCode: 127,
    networkPolicy: "domain-allowlist",
    stdout: "shell-test:\nbash\n",
    stderr: "head: command not found\n",
    createdFiles: ["report.txt"],
    modifiedFiles: ["notes.txt"],
    networkDeniedHosts: ["blocked.example:443"],
    networkPermission: {
      state: "blocked",
      hosts: ["blocked.example:443"],
      blockedHosts: [{ host: "blocked.example:443", reason: "not approved" }],
      instruction: "Request the complete host set before a new execution",
    },
    instruction: "The command ran to completion and exited non-zero. That is the command's own result, not an execution failure: read exitCode, stdout and stderr before deciding what to do next, and do not retry the same command unchanged.",
  });
  assert.deepEqual(response.details, {
    ...modelResult, id: "execution-visible", agentId: "agent-internal", runnerId: "runner-internal",
    workspaceId: "workspace-internal", startedAt: "2026-10-30T09:20:40.755Z", finishedAt: "2026-10-30T09:20:41.285Z",
  });
  assert.doesNotMatch(JSON.stringify(response.details), /runner-secret|proxy-secret|spent-network-token|environmentVariables|workspaceSnapshot|session-internal/);
  assert.doesNotMatch(text, /runner-secret|proxy-secret|spent-network-token|environmentVariables|workspaceSnapshot|session-internal/);
});

test("run_shell reports the sandbox writable roots without internal secrets", async () => {
  const result = {
    cgroupMode: "none" as const, createdFiles: [], environmentRevisionId: "revision", environmentVariables: { TOKEN: "environment-secret" },
    executionId: "exec", exitCode: 0, finishedAt: "2026-10-30T09:20:41.285Z", kernelId: "ephemeral:exec",
    kernelMode: "ephemeral" as const, language: "shell" as const, modifiedFiles: [], networkPolicy: "none" as const,
    runnerVersion: "test", sandbox: "bubblewrap" as const, startedAt: "2026-10-30T09:20:40.755Z",
    stderr: "", stdout: "", workingDirectory: "/workspace", writableRoots: ["/workspace", "/tmp"],
  } satisfies import("@sciencediscovery/schema").ShellExecutionResult;
  const execution = {
    accepted: true, agentId: "agent", id: "exec", provenance: "committed" as const, queuedAt: "2026-10-30T09:20:40.000Z",
    result, runnerId: "runner", sessionId: "session", state: "completed" as const, turnId: "turn",
    workspaceId: "workspace",
  } satisfies import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => result,
    shellExecutions: {
      start: async () => execution, wait: async () => execution, get: async () => execution, list: () => [execution],
      logs: async () => { throw new Error("unused"); }, cancel: async () => execution,
    },
  });
  const direct = await tools.find((tool) => tool.name === "run_shell")!.execute("shell", { command: "echo ok" });
  const directText = direct.content[0]!.text;
  const directMeta = JSON.parse(directText.split("\nstdout:")[0]!) as Record<string, unknown>;
  assert.deepEqual(directMeta.writable_roots, ["/workspace", "/tmp"]);
  assert.doesNotMatch(directText, /environment-secret/);
  const status = await tools.find((tool) => tool.name === "execution_status")!.execute("status", { execution_id: "exec" });
  assert.deepEqual((JSON.parse(status.content[0]!.text) as Record<string, unknown>).writable_roots, ["/workspace", "/tmp"]);
});

test("run_shell compact output keeps pending and unknown recovery instructions", async () => {
  const states = ["running", "unknown"] as const;
  for (const state of states) {
    const execution = { id: `execution-${state}`, state } as import("@sciencediscovery/schema").AgentShellExecution;
    const tools = createWorkspaceTools(process.cwd(), {
      enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
      executeShell: async () => { throw new Error("managed path only"); },
      shellExecutions: { start: async () => execution, wait: async () => execution,
        get: async () => execution, list: () => [execution], logs: async () => { throw new Error("unused"); }, cancel: async () => execution },
    });
    const response = await tools.find((tool) => tool.name === "run_shell")!
      .execute("shell", { command: "long command", background: true });
    const modelResult = JSON.parse(response.content[0]!.text);
    assert.equal(modelResult.executionId, `execution-${state}`);
    assert.equal(modelResult.state, state);
    assert.match(modelResult.instruction, state === "unknown" ? /outcome is unconfirmed/ : /still running or queued/);
    assert.deepEqual(response.details, { ...modelResult, id: `execution-${state}` });
    assert.deepEqual(Object.keys(modelResult).sort(), ["executionId", "instruction", "state"]);
  }
});

test("sync_remote_workspace exposes only explicit list, push, and pull operations", async () => {
  const calls: string[] = [];
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    remoteRunners: [{
      runnerId: "runner-1",
      description: "GPU analysis",
      hostAlias: "linux-runner",
      list: async () => [{ modifiedAt: "2026-08-31T00:00:00.000Z", path: "results/report.md", size: 12 }],
      sync: async (input: { conflict: "overwrite" | "reject"; direction: "pull" | "push"; paths: string[] }) => {
        calls.push(`${input.direction}:${input.conflict}:${input.paths.join(",")}`);
        return {
          files: input.paths,
          record: {
            bytes: 12,
            createdAt: "2026-08-31T00:00:00.000Z",
            direction: input.direction,
            fileCount: 1,
            hostId: "host-1",
            id: "sync-1",
            paths: input.paths,
            sessionId: "session-1",
            status: "completed",
          },
        };
      },
    }],
  });
  const tool = tools.find((candidate) => candidate.name === "sync_remote_workspace");
  assert.ok(tool);
  assert.match(tool.description, /Nothing is mirrored automatically/);
  const listed = await tool.execute("list-call", { runner_id: "runner-1", operation: "list" });
  assert.match((listed.content[0] as { text: string }).text, /results\/report\.md/);
  await tool.execute("push-call", { runner_id: "runner-1", operation: "push", paths: ["inputs/data.csv"] });
  await tool.execute("pull-call", { conflict: "overwrite", runner_id: "runner-1", operation: "pull", paths: ["results"] });
  assert.deepEqual(calls, ["push:reject:inputs/data.csv", "pull:overwrite:results"]);
  // A machine this Session may not use is refused rather than silently routed.
  await assert.rejects(
    tool.execute("other-call", { runner_id: "someone-elses-box", operation: "list" }),
    /may not use someone-elses-box/,
  );
});

test("query_graph tool forwards the query and returns the memory-graph match", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    queryGraph: async (query) => {
      assert.equal(query, "TP53");
      return {
        hits: [{
          label: "Paper",
          id: "https://doi.org/10.1038/tp53",
          excerpt: "TP53 mutation frequency",
          extra: { title: "TP53 in lung cancer" },
          createdAt: "2026-07-27T00:00:00Z",
        }],
        total: 1,
        truncated: false,
      };
    },
  });
  const tool = tools.find((candidate) => candidate.name === "query_graph");
  assert.ok(tool, "query_graph tool should be registered when queryGraph is provided");
  // The tool only accepts a `query` parameter.
  const properties = (tool.parameters as unknown as { properties: Record<string, unknown> }).properties;
  assert.deepEqual(Object.keys(properties), ["query"]);
  const result = await tool.execute("query-call", { query: "TP53" });
  const details = result.details as { total: number; hits: Array<{ id: string }> };
  assert.equal(details.total, 1);
  assert.equal(details.hits[0]!.id, "https://doi.org/10.1038/tp53");
  // The text content is the JSON-serialised match response for the LLM.
  const text = (result.content[0] as { text: string }).text;
  assert.ok(text.includes("TP53 mutation frequency"));
});

test("query_graph tool is absent when no queryGraph callback is wired", () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
  });
  const tool = tools.find((candidate) => candidate.name === "query_graph");
  assert.equal(tool, undefined);
});

test("review_checkpoint exposes only versions and reason to its callback", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    reviewCheckpoint: async (input, _signal, toolCallId) => {
      assert.deepEqual(input, {
        artifactVersionIds: ["version-1"],
        reason: "Stage complete",
      });
      assert.equal(toolCallId, "review-call");
      return {
        checkpoint: {
          candidateArtifactVersionIds: ["version-1"],
          createdAt: "2026-07-29T00:00:00.000Z",
          id: "checkpoint-1",
          kind: "explicit",
          reason: input.reason,
          reviewedArtifactVersionIds: ["version-1"],
          sessionId: "session-1",
          skippedArtifactVersionIds: [],
          status: "completed",
        },
        reviews: [],
      };
    },
  });
  const tool = tools.find((candidate) => candidate.name === "review_checkpoint");
  assert.ok(tool);
  const result = await tool.execute("review-call", {
    artifactVersionIds: ["version-1"],
    reason: "Stage complete",
  });
  assert.equal((result.details as { checkpoint: { status: string } }).checkpoint.status, "completed");
});


test("foreground Shell forwards incremental logs before completion without losing final output", async () => {
  const job = { id: "job", state: "running" } as import("@sciencediscovery/schema").AgentShellExecution;
  const chunks: string[] = [];
  const cursors: number[] = [];
  let waits = 0;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => job,
      wait: async (_id, ms) => {
        assert.ok(typeof ms === "number" && ms <= 250);
        waits++;
        if (waits === 2) {
          assert.deepEqual(chunks, ["Searching PubMed\nError: source unavailable\n"]);
          return { ...job, state: "failed" };
        }
        return job;
      },
      logs: async (_id, cursor) => {
        cursors.push(cursor!);
        return { chunks: waits === 1 ? [
          { cursor: 0, stream: "stdout" as const, text: "Searching PubMed\n" },
          { cursor: 1, stream: "stderr" as const, text: "Error: source unavailable\n" },
        ] : [], nextCursor: 2, retentionTruncated: false, truncated: false };
      },
      get: async () => job, list: () => [job], cancel: async () => job,
    },
  });
  const result = await tools.find(tool => tool.name === "run_shell")!.execute("shell", { command: "search", wait_ms: 5000 }, undefined, chunk => chunks.push(chunk));
  assert.equal(result.isError, true);
  assert.deepEqual(cursors, [0, 2]);
  assert.match(result.content[0]!.text, /failed/);
});

test("Shell progress observation failures and aborts preserve execution semantics", async () => {
  const job = { id: "job", state: "running" } as import("@sciencediscovery/schema").AgentShellExecution;
  let logs = 0;
  let waits = 0;
  const controller = new AbortController();
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => job,
      wait: async () => { waits++; return { ...job, state: "completed" }; },
      logs: async () => { logs++; throw new Error("observation unavailable"); },
      get: async () => job, list: () => [job], cancel: async () => job,
    },
  });
  const tool = tools.find(tool => tool.name === "run_shell")!;
  const result = await tool.execute("shell", { command: "search" }, controller.signal, () => { throw new Error("observer"); });
  assert.equal(result.isError, false);
  assert.equal(logs, 1);
  controller.abort(new Error("cancel requested"));
  await assert.rejects(tool.execute("cancel", { command: "search" }, controller.signal, () => {}), /cancel requested/);
  assert.equal(waits, 1, "an aborted foreground call never polls");
  const withoutObserver = await tool.execute("plain", { command: "search" });
  assert.equal(withoutObserver.isError, false);
  assert.equal(logs, 1, "ordinary calls do not read live logs");
});

test("a command's own non-zero exit is reported as a result, not as a tool error", async () => {
  // #2058: `find` returning 1 for an unreadable directory used to arrive as
  // `isError: true` with an empty stderr, which reads exactly like a sandbox
  // that never started. The exit code now travels as the command's verdict.
  const failed = {
    id: "exit-1", state: "completed", outcome: "command-failed",
    result: { exitCode: 1, stdout: "", stderr: "" },
  } as unknown as import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => failed, wait: async () => failed,
      logs: async () => ({ chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }),
      get: async () => failed, list: () => [failed], cancel: async () => failed,
    },
  });
  const result = await tools.find((tool) => tool.name === "run_shell")!.execute("exit-1", { command: "find . -iname '*.csv'" });
  assert.equal(result.isError, false, "the runner did its job; only the command said no");
  assert.equal((result.details as { exitCode?: number }).exitCode, 1, "the exit code is still reported truthfully");
  assert.equal((result.details as { outcome?: string }).outcome, "command-failed");
  assert.match(JSON.stringify(result.content), /not an execution failure/);
});

test("an execution that never produced a result is still a tool error", async () => {
  const broken = {
    id: "no-result", state: "failed", outcome: "infrastructure-failed", error: "sandbox setup failed",
  } as unknown as import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => broken, wait: async () => broken,
      logs: async () => ({ chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }),
      get: async () => broken, list: () => [broken], cancel: async () => broken,
    },
  });
  const result = await tools.find((tool) => tool.name === "run_shell")!.execute("no-result", { command: "find . -iname '*.csv'" });
  assert.equal(result.isError, true, "nothing ran to completion, so this is a failure");
  assert.equal((result.details as { outcome?: string }).outcome, "infrastructure-failed");
});

test("run_shell foreground wait preserves the full wait_ms budget across a clock tick before the first wait", async () => {
  const job = { id: "job", state: "running" } as import("@sciencediscovery/schema").AgentShellExecution;
  const completed = { id: "job", state: "completed" } as import("@sciencediscovery/schema").AgentShellExecution;
  const waits: number[] = [];
  let waitResult = job;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => job,
      wait: async (_id, ms) => {
        assert.ok(typeof ms === "number");
        waits.push(ms);
        return waitResult;
      },
      logs: async () => ({ chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }),
      get: async () => waitResult, list: () => [waitResult], cancel: async () => waitResult,
    },
  });
  const shell = tools.find((tool) => tool.name === "run_shell")!;
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now++;
  try {
    await shell.execute("foreground-plain", { command: "echo next", wait_ms: 5 });
    assert.deepEqual(waits, [5]);

    waits.length = 0;
    waitResult = completed;
    await shell.execute("foreground-progress", { command: "echo next", wait_ms: 5 }, undefined, () => {});
    assert.deepEqual(waits, [5]);

    waits.length = 0;
    waitResult = job;
    await shell.execute("foreground-zero-plain", { command: "echo next", wait_ms: 0 });
    assert.deepEqual(waits, [0]);

    waits.length = 0;
    await shell.execute("foreground-zero-progress", { command: "echo next", wait_ms: 0 }, undefined, () => {});
    assert.deepEqual(waits, [0]);
  } finally {
    Date.now = originalNow;
  }
});

test("run_shell foreground progress polling clamps waits to 250 ms and decrements remaining budget deterministically", async () => {
  const job = { id: "job", state: "running" } as import("@sciencediscovery/schema").AgentShellExecution;
  const waits: number[] = [];
  let now = 10_000;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => { throw new Error("unused"); },
    shellExecutions: {
      start: async () => job,
      wait: async (_id, ms) => {
        assert.ok(typeof ms === "number");
        waits.push(ms);
        now += ms;
        return job;
      },
      logs: async () => ({ chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }),
      get: async () => job, list: () => [job], cancel: async () => job,
    },
  });
  const shell = tools.find((tool) => tool.name === "run_shell")!;
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    await shell.execute("clamped", { command: "echo poll", wait_ms: 600 }, undefined, () => {});
    assert.deepEqual(waits, [250, 250, 100]);

    waits.length = 0;
    now = 20_000;
    let readsAfterFirstWait = 0;
    Date.now = () => {
      const current = now;
      if (waits.length >= 1) {
        readsAfterFirstWait += 1;
        // Tick past the deadline after the first boundary check so a redundant
        // second Date.now() read before wait #2 would pass 0 instead of 1.
        if (readsAfterFirstWait === 1) now += 1;
      }
      return current;
    };
    await shell.execute("boundary", { command: "echo boundary", wait_ms: 251 }, undefined, () => {});
    assert.deepEqual(waits, [250, 1]);
  } finally {
    Date.now = originalNow;
  }
});

test("the workspace scan skips tooling directories so its budget goes to the Agent's own files", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-scan-${process.pid}-${Date.now()}`);
  context.after(() => rm(root, { force: true, recursive: true }));
  for (const directory of [".venv/lib/site-packages", "node_modules/pkg", "__pycache__", ".git", "results"]) {
    await mkdir(resolve(root, directory), { recursive: true });
  }
  for (const file of [
    ".venv/lib/site-packages/numpy.py",
    "node_modules/pkg/index.js",
    "__pycache__/module.pyc",
    ".git/config",
    "results/figure.png",
  ]) {
    await writeFile(resolve(root, file), "x", "utf8");
  }

  const scan = await scanWorkspaceWithStatus(root);
  assert.deepEqual(scan.files.map((file) => file.path), ["results/figure.png"]);
  assert.equal(scan.truncated, false);
});

test("the workspace scan structurally skips Python package-target and virtualenv directories", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-scan-python-${process.pid}-${Date.now()}`);
  context.after(() => rm(root, { force: true, recursive: true }));
  for (const directory of [
    "pylib/python_pptx-0.6.21.dist-info",
    "pylib/pptx",
    "pylibs/pkg.egg-info",
    ".deps/pylib/dep.dist-info",
    "env/bin",
    "myproject.egg-info",
    "results",
  ]) {
    await mkdir(resolve(root, directory), { recursive: true });
  }
  for (const file of [
    "pylib/python_pptx-0.6.21.dist-info/METADATA",
    "pylib/pptx/__init__.py",
    "pylibs/pkg.egg-info/PKG-INFO",
    ".deps/pylib/dep.dist-info/METADATA",
    "env/pyvenv.cfg",
    "myproject.egg-info/PKG-INFO",
    "results/figure.png",
    "report.md",
  ]) {
    await writeFile(resolve(root, file), "x", "utf8");
  }

  const scan = await scanWorkspaceWithStatus(root);
  const paths = scan.files.map((file) => file.path);
  assert.ok(paths.includes("results/figure.png"), paths.join(","));
  assert.ok(paths.includes("report.md"), "a root-level project egg-info must not hide root deliverables");
  assert.equal(paths.some((path) => path.startsWith("pylib/")), false, paths.join(","));
  assert.equal(paths.some((path) => path.startsWith("pylibs/")), false, paths.join(","));
  assert.equal(paths.some((path) => path.startsWith(".deps/pylib/")), false, paths.join(","));
  assert.equal(paths.some((path) => path.startsWith("env/")), false, paths.join(","));
});

test("the workspace scan keeps a nested source project whose egg-info is project metadata", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-scan-project-${process.pid}-${Date.now()}`);
  context.after(() => rm(root, { force: true, recursive: true }));
  for (const directory of ["project/pkg", "project/pkg.egg-info", "project/results", "pylib/pkg.egg-info"]) {
    await mkdir(resolve(root, directory), { recursive: true });
  }
  for (const file of [
    "project/setup.py",
    "project/pkg/__init__.py",
    "project/pkg.egg-info/PKG-INFO",
    "project/results/report.md",
    "pylib/pkg.egg-info/PKG-INFO",
    "pylib/vendor.py",
  ]) {
    await writeFile(resolve(root, file), "x", "utf8");
  }

  const scan = await scanWorkspaceWithStatus(root);
  const paths = scan.files.map((file) => file.path);
  for (const expected of [
    "project/pkg.egg-info/PKG-INFO",
    "project/pkg/__init__.py",
    "project/results/report.md",
    "project/setup.py",
  ]) {
    assert.ok(paths.includes(expected), `${expected} must remain visible: ${paths.join(",")}`);
  }
  assert.equal(paths.some((path) => path.startsWith("pylib/")), false, paths.join(","));
});

test("vendored Python target files do not consume the workspace scan file cap", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `workspace-scan-cap-${process.pid}-${Date.now()}`);
  context.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(resolve(root, "pylib", "python_pptx-0.6.21.dist-info"), { recursive: true });
  await mkdir(resolve(root, "results"), { recursive: true });
  await writeFile(resolve(root, "pylib", "python_pptx-0.6.21.dist-info", "METADATA"), "x", "utf8");
  await Promise.all(Array.from({ length: 520 }, (_, index) =>
    writeFile(resolve(root, "pylib", `vendored-${index}.py`), "x", "utf8")));
  await writeFile(resolve(root, "results", "figure.png"), "x", "utf8");
  await writeFile(resolve(root, "report.md"), "x", "utf8");

  const scan = await scanWorkspaceWithStatus(root);
  assert.deepEqual(scan.files.map((file) => file.path), ["report.md", "results/figure.png"]);
  assert.equal(scan.truncated, false);
});

test("isWindowsReservedDeviceName names the devices and nothing else", () => {
  // Windows resolves these in every directory with any extension, so a file with
  // that name is never created there, whatever the platform that asks.
  for (const segment of [
    "CON", "con.csv", "nul.txt", "AUX", "PRN.dat", "COM1.log", "lpt9.dat", "conin$.txt", "conout$",
    "CON .csv", "nul.", "COM\u00b9.txt", "com\u00b2.csv", "LPT\u00b3.log", "nul:stream", "con:$DATA",
  ]) {
    assert.equal(isWindowsReservedDeviceName(segment), true, segment);
  }
  // A stem that merely begins with a reserved word, a two-digit port, and a colon
  // in front of an ordinary stem are ordinary names on every platform.
  for (const segment of [
    "conifer.csv", "console.log", "auxiliary.csv", "com10.csv", "lpt0.csv", "report:2024.csv",
  ]) {
    assert.equal(isWindowsReservedDeviceName(segment), false, segment);
  }
});

test("findWindowsReservedDeviceSegment walks a path on both separators", () => {
  const root = resolve("./ws-device-" + Date.now());
  const at = (relativePath: string): string => resolve(root, relativePath);
  // A backslash is a separator on Windows and an ordinary character on POSIX, so a
  // path written that way is one segment there and a nested device path on Windows.
  assert.equal(findWindowsReservedDeviceSegment(root, at("CON\\notes.txt")), "CON");
  assert.equal(findWindowsReservedDeviceSegment(root, at("notes\\CON.txt")), "CON.txt");
  assert.equal(findWindowsReservedDeviceSegment(root, at("CON/notes.txt")), "CON");
  assert.equal(findWindowsReservedDeviceSegment(root, at("nul.dir/x.csv")), "nul.dir");
  assert.equal(findWindowsReservedDeviceSegment(root, at("notes/conifer.csv")), undefined);
});

test("a wall-clock timeout reports a reason distinct from its status (#1893)", async () => {
  const timestamp = new Date().toISOString();
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    runSubagent: async (input): Promise<Subagent> => ({
      createdAt: timestamp,
      error: "Subagent exceeded its 1200 second wall-clock timeout",
      effectiveMaxTurns: 128,
      id: "subagent-wall-clock",
      input,
      maxTurns: 300,
      parentTurnId: "turn-1",
      sessionId: "session-1",
      status: "timed_out",
      steps: [],
      timeoutSeconds: 1200,
      turnCount: 6,
    }),
  });
  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);

  const result = await task.execute("task-call", { description: "Slow", prompt: "Take your time." });
  const summary = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;

  assert.equal(summary.status, "timed_out");
  assert.equal(summary.stopReason, "wall_clock_capped");
  assert.notEqual(summary.stopReason, summary.status);
  // Emitted for every stop, so a consumer that reads only this field has it.
  assert.equal(summary.subagent_stop_reason, "wall_clock_capped");
});

test("an idle-watchdog stop reports gateway_idle, not a wall-clock cap (#2702)", async () => {
  const timestamp = new Date().toISOString();
  const base = {
    createdAt: timestamp,
    effectiveMaxTurns: 80,
    maxTurns: 80,
    parentTurnId: "turn-1",
    sessionId: "session-1",
    status: "timed_out" as const,
    steps: [],
    timeoutSeconds: 7200,
    turnCount: 45,
  };
  const idle: Subagent = {
    ...base,
    error: "Agent run stalled: no gateway progress for 900000 ms",
    id: "subagent-idle",
    input: { description: "Idle", prompt: "Wait." },
  };
  assert.equal(subagentStopReason(idle), "gateway_idle");

  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    runSubagent: async (input): Promise<Subagent> => ({ ...idle, input }),
  });
  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);
  const result = await task.execute("task-call", { description: "Idle", prompt: "Wait." });
  const summary = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(summary.status, "timed_out");
  assert.equal(summary.stopReason, "gateway_idle");
  assert.equal(summary.subagent_stop_reason, "gateway_idle");

  // A ceiling stop is still reported as the budget cap, and a provider failure
  // stays a failure, so the new branch does not swallow either (#1893).
  assert.equal(subagentStopReason({ ...idle, error: "Agent exceeded maxTurns=80", turnCount: 80 }), "turn_capped");
  assert.equal(subagentStopReason({ ...idle, error: "Provider rejected request", status: "failed" }), "failed");
});

test("a task summary prefers the persisted stopReason over re-deriving it (#2702)", async () => {
  const timestamp = new Date().toISOString();
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); },
    runSubagent: async (input): Promise<Subagent> => ({
      createdAt: timestamp,
      effectiveMaxTurns: 80,
      error: "Subagent exceeded its 1200 second wall-clock timeout",
      id: "subagent-persisted",
      input,
      maxTurns: 80,
      parentTurnId: "turn-1",
      sessionId: "session-1",
      status: "timed_out",
      stopReason: "gateway_idle",
      steps: [],
      timeoutSeconds: 1200,
      turnCount: 6,
    }),
  });
  const task = tools.find((candidate) => candidate.name === "task");
  assert.ok(task);
  const result = await task.execute("task-call", { description: "Persisted", prompt: "Take your time." });
  const summary = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(summary.stopReason, "gateway_idle");
  assert.equal(summary.subagent_stop_reason, "gateway_idle");
});

test("a child that stopped on its turn budget says so even when it reports completed (#1893)", async () => {
  const timestamp = new Date().toISOString();
  const summarize = async (turnCount: number): Promise<Record<string, unknown>> => {
    const tools = createWorkspaceTools(process.cwd(), {
      enabledConnectorIds: [],
      executePython: async () => { throw new Error("not used"); },
      runSubagent: async (input): Promise<Subagent> => ({
        createdAt: timestamp,
        effectiveMaxTurns: 9,
        id: `subagent-${turnCount}`,
        input,
        maxTurns: 9,
        parentTurnId: "turn-1",
        sessionId: "session-1",
        status: "completed",
        steps: [],
        timeoutSeconds: DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
        turnCount,
      }),
    });
    const task = tools.find((candidate) => candidate.name === "task");
    assert.ok(task);
    const result = await task.execute("task-call", { description: "Work", prompt: "Do the work." });
    return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
  };

  const onCeiling = await summarize(9);
  assert.equal(onCeiling.status, "completed");
  assert.equal(onCeiling.stopReason, "turn_capped");
  assert.equal(onCeiling.subagent_stop_reason, "turn_capped");
  assert.deepEqual(onCeiling.subagent_turn_budget, { configured: 9, effective: 9 });

  // Below the ceiling the same status stays `completed`, so the distinction is
  // the budget comparison rather than the status (#1893).
  const belowCeiling = await summarize(6);
  assert.equal(belowCeiling.status, "completed");
  assert.equal(belowCeiling.stopReason, "completed");
  assert.equal(belowCeiling.subagent_stop_reason, "completed");
});

test("task forwards retained file sources and reports the child's workspace identity", async () => {
  const paths = ["analysis.py", "results.json", "summary.md"];
  const inputSources = [{ subagentId: "previous-analysis", snapshotFromTaskId: "evaluator", paths }];
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    runSubagent: async (input): Promise<Subagent> => {
      assert.deepEqual(input.inputSources, inputSources);
      return { id: "successor", sessionId: "session", parentTurnId: "run", createdAt: new Date().toISOString(),
        input, status: "completed", steps: [], maxTurns: 10, turnCount: 2, timeoutSeconds: 60,
        handoff: { workspaceId: "retained-workspace", inputPaths: [], manifestPath: "handoff.json", privateWorkspacePath: "subagents/successor",
          sourceSnapshots: [{ subagentId: "previous-analysis", workspaceId: "source-workspace", paths,
            snapshotFromTaskId: "evaluator", snapshot: { pool: "agent-state", digest: `sha256:${"a".repeat(64)}`, size: 10, mediaType: "application/json" } }] } };
    },
  });
  const task = tools.find(tool => tool.name === "task");
  assert.ok(task);
  const result = await task.execute("recover", { description: "Repair and publish", prompt: "Reuse the delivered files.", inputSources });
  const summary = JSON.parse((result.content[0] as { text: string }).text);
  assert.equal(summary.workspace_id, "retained-workspace");
  assert.deepEqual(summary.input_snapshots, [{ subagent_id: "previous-analysis", snapshot_id: `sha256:${"a".repeat(64)}`,
    paths, snapshot_from_task_id: "evaluator" }]);
  assert.match(task.description, /inputSources/);
});

test("edit_file batches ordered corrections and leaves files unchanged on a failed edit", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "batch-edit-file-"));
  try {
    const tool = createWorkspaceTools(root, {
      enabledConnectorIds: [],
      executePython: async () => { throw new Error("not used"); },
    }).find((candidate) => candidate.name === "edit_file");
    assert.ok(tool);
    assert.equal(tool.isConcurrencySafe, undefined);
    const path = "analysis.py";
    const original = "alpha = 1\nbeta = 2\nbeta = 2\n";
    await writeFile(resolve(root, path), original);
    const first = { path, old_text: "alpha = 1", new_text: "alpha = 10" };

    await assert.rejects(() => tool.execute("missing", {
      ...first, additional_edits: [{ old_text: "missing", new_text: "changed" }],
    }), /Edit 2: old_text was not found/);
    assert.equal(await readFile(resolve(root, path), "utf8"), original);

    await assert.rejects(() => tool.execute("ambiguous", {
      ...first, additional_edits: [{ old_text: "beta = 2", new_text: "beta = 20" }],
    }), /Edit 2: old_text matched 2 times/);
    assert.equal(await readFile(resolve(root, path), "utf8"), original);

    for (const edit of [
      { old_text: "beta = 2", new_text: "beta = 2" },
      { old_text: "", new_text: "changed" },
    ]) {
      const result = await tool.execute("invalid", { ...first, additional_edits: [edit] });
      assert.equal(result.isError, true);
      assert.equal(await readFile(resolve(root, path), "utf8"), original);
    }

    const result = await tool.execute("batch", {
      ...first,
      additional_edits: [
        { old_text: "alpha = 10", new_text: "alpha = 100" },
        { old_text: "beta = 2", new_text: "beta = $1", replace_all: true },
      ],
    });
    assert.equal(await readFile(resolve(root, path), "utf8"), "alpha = 100\nbeta = $1\nbeta = $1\n");
    assert.deepEqual(result.details, { path, replacements: 4 });
    assert.ok(Check(tool.parameters, first), "existing callers retain the same schema");
    assert.equal(Check(tool.parameters, {
      ...first, additional_edits: Array.from({ length: 50 }, () => ({ old_text: "a", new_text: "b" })),
    }), false);
    await assert.rejects(() => tool.execute("escape", {
      ...first, path: "../outside.py", additional_edits: [{ old_text: "x", new_text: "y" }],
    }), /escapes the workspace/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("write_file and edit_file manage workspace scripts safely without run_shell", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "write-edit-file-"));
  const outside = await mkdtemp(resolve(tmpdir(), "write-edit-outside-"));
  try {
    await writeFile(resolve(outside, "secret.txt"), "outside\n", "utf8");
    await symlink(resolve(outside, "secret.txt"), resolve(root, "escape.txt"));
    const tools = createWorkspaceTools(root, {
      enabledConnectorIds: [],
      executePython: async () => { throw new Error("not used"); },
    });
    const writeTool = tools.find((candidate) => candidate.name === "write_file");
    const editTool = tools.find((candidate) => candidate.name === "edit_file");
    assert.ok(writeTool);
    assert.ok(editTool);
    assert.equal(writeTool.isConcurrencySafe, undefined);
    assert.equal(editTool.isConcurrencySafe, undefined);

    await writeTool.execute("write-1", {
      content: "alpha = 1\nbeta = 2\nalpha = 1\n",
      path: "scripts/analyze.py",
    });
    assert.equal(await readFile(resolve(root, "scripts/analyze.py"), "utf8"), "alpha = 1\nbeta = 2\nalpha = 1\n");

    await assert.rejects(
      () => editTool.execute("edit-ambiguous", { new_text: "alpha = 3", old_text: "alpha = 1", path: "scripts/analyze.py" }),
      /matched 2 times/,
    );
    await editTool.execute("edit-unique", {
      new_text: "beta = 20",
      old_text: "alpha = 1\nbeta = 2",
      path: "scripts/analyze.py",
    });
    assert.equal(await readFile(resolve(root, "scripts/analyze.py"), "utf8"), "beta = 20\nalpha = 1\n");

    await editTool.execute("edit-all", {
      new_text: "gamma = $1",
      old_text: "alpha = 1",
      path: "scripts/analyze.py",
      replace_all: true,
    });
    assert.equal(await readFile(resolve(root, "scripts/analyze.py"), "utf8"), "beta = 20\ngamma = $1\n");

    const sameText = await editTool.execute("edit-noop", { new_text: "x", old_text: "x", path: "scripts/analyze.py" });
    assert.equal(sameText.isError, true);

    await assert.rejects(
      () => editTool.execute("edit-missing", { new_text: "b", old_text: "a", path: "scripts/missing.py" }),
      /File does not exist/,
    );
    await assert.rejects(
      () => writeTool.execute("write-escape", { content: "nope", path: "../outside.txt" }),
      /escapes the workspace/,
    );
    await assert.rejects(
      () => writeTool.execute("write-symlink-escape", { content: "nope", path: "escape.txt" }),
      /escapes the workspace/,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
    await rm(outside, { force: true, recursive: true });
  }
});


test("analysis handoffs provide exact implementation arguments and keep full evaluation repairs in the implementation phase", async () => {
  const checks = Object.fromEntries(["measure", "exposure", "population", "time_horizon", "units", "useful_statistics", "independence"].map(key => [key, "PASS"]));
  let current: Subagent = { id: "review-exact-id", sessionId: "session", parentTurnId: "request", createdAt: new Date().toISOString(),
    status: "completed", turnCount: 1, maxTurns: 10, timeoutSeconds: 60, steps: [],
    input: { description: "Review", prompt: "Check plan", analysisPhase: "review-plan", planTaskId: "plan-exact-id" },
    structuredResult: { verdict: "ACCEPT", checks }, resultValidation: { status: "passed", errors: [], validatedAt: new Date().toISOString() } };
  const task = createWorkspaceTools(process.cwd(), { analysisPreflightEnabled: true, enabledConnectorIds: [],
    executePython: async () => { throw new Error("not used"); }, runSubagent: async () => current }).find(tool => tool.name === "task");
  assert.ok(task);
  const handoff = async () => {
    const result = await task.execute("call", { description: "Task", prompt: "Complete task" });
    assert.equal(result.content[0]?.type, "text");
    return JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}").analysis_handoff;
  };
  assert.deepEqual((await handoff()).implementation_arguments, { analysisPhase: "implement", planReviewTaskId: "review-exact-id", planTaskId: "plan-exact-id" });
  current = { ...current, structuredResult: { verdict: "REVISE", checks: { ...checks, exposure: "FAIL" } } };
  assert.equal((await handoff()).implementation_arguments, undefined);
  current = { ...current, id: "evaluation-task", input: { description: "Evaluate", prompt: "Check actual outputs", planReviewTaskId: "review-exact-id" },
    handoff: { workspaceId: "evaluation", privateWorkspacePath: "subagents/evaluation", manifestPath: "handoff.json", inputPaths: ["inputs/results.csv"],
      sourceSnapshots: [{ subagentId: "implementation", workspaceId: "impl", paths: ["results.csv"],
        snapshot: { pool: "agent-state", digest: `sha256:${"a".repeat(64)}`, size: 1, mediaType: "application/json" } }] } };
  const full = await handoff();
  assert.equal(full.phase, "evaluate");
  const receipts = current.handoff?.sourceSnapshots;
  const source = receipts?.[0];
  assert.ok(receipts && source);
  source.checkpointId = "sealed";
  receipts.push({ ...source, subagentId: "extract", checkpointId: undefined, paths: ["evidence.json"] });
  for (const [disposition, hint] of Object.entries({ ACCEPT: /writer/, REPAIR: /repair only/, REPLAN: /scientific plan/, BLOCKED: /missing prerequisite/ })) {
    current = { ...current, structuredResult: { disposition } };
    const routing = await handoff();
    assert.equal(routing.disposition, disposition);
    assert.deepEqual(routing.implementation_sources, full.implementation_sources);
    assert.match(routing.next_step, hint);
  }
  assert.match(full.next_step, /repair the existing implementation package/);
  assert.deepEqual(full.implementation_sources, [{ subagentId: "implementation", paths: ["results.csv"], snapshotFromTaskId: "evaluation-task" }]);
});

test("gh status reports terminal credential failures without suggesting replays or overriding network results", async () => {
  let state: "completed" | "unknown" = "completed";
  let stderr = "GraphQL: Resource not accessible by personal access token (repository)";
  let githubCredentialSource: "host" | "settings" = "settings";
  let networkPolicy: "host" | "none" = "none";
  let denied: string[] = [];
  const current = () => ({ id: "job", state, runnerId: "local", result: {
    exitCode: 1, stderr, githubCredentialSource, networkPolicy, networkDeniedHosts: denied,
  } }) as import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unexpected"); },
    executeShell: async () => { throw new Error("unexpected"); },
    directExecution: {
      request: async () => { throw new Error("unexpected consent"); },
      start: async () => { throw new Error("unexpected replay"); },
    },
    shellExecutions: {
      start: async () => { throw new Error("unexpected dispatch"); },
      wait: async () => current(), get: async () => current(), list: () => [current()],
      logs: async () => ({ chunks: [], nextCursor: 0, retentionTruncated: false, truncated: false }), cancel: async () => current(),
    },
  });
  const tool = tools.find(item => item.name === "execution_status");
  assert.ok(tool);
  const status = async () => JSON.stringify((await tool.execute("status", { execution_id: "job" })).details);
  assert.match(await status(), /GITHUB_TOKEN_PERMISSION_DENIED.*Verify any write.*request_direct_execution.*run_direct_shell/);
  stderr = "HTTP 403: API rate limit exceeded";
  assert.match(await status(), /GITHUB_RATE_LIMITED/);
  stderr = "HTTP 401: Bad credentials";
  assert.match(await status(), /GITHUB_CREDENTIAL_INVALID/);
  networkPolicy = "host";
  assert.match(await status(), /Check GitHub access in Settings.*Omit github_credentials/);
  githubCredentialSource = "host";
  assert.doesNotMatch(await status(), /request_direct_execution|run_direct_shell/);
  stderr = "You are not logged into any GitHub hosts.";
  assert.match(await status(), /GITHUB_AUTH_REQUIRED.*gh auth status/);
  denied = ["api.github.com"];
  assert.doesNotMatch(await status(), /GITHUB_/);
  denied = [];
  state = "unknown";
  assert.doesNotMatch(await status(), /GITHUB_/);
  assert.match(await status(), /Do not create a replacement/);
});

test("direct submission waits once for the approved execution and never replays on observation failure", async () => {
  let submissions = 0;
  let waits = 0;
  const execution = {
    accepted: true, agentId: "agent", id: "approved", provenance: "committed", queuedAt: "2026-10-30T09:20:40.000Z",
    result: { exitCode: 0, stdout: "PR 42", stderr: "", networkPolicy: "host" },
    runnerId: "local", sessionId: "session", state: "completed", turnId: "turn", workspaceId: "workspace",
  } as import("@sciencediscovery/schema").AgentShellExecution;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    directExecution: {
      request: async () => { throw new Error("consent already supplied"); },
      start: async () => { submissions++; return { id: execution.id, state: "queued" }; },
    },
    shellExecutions: {
      start: async () => { throw new Error("unexpected ordinary shell"); },
      wait: async (id, ms) => {
        assert.equal(id, execution.id);
        assert.ok(ms > 0);
        if (++waits === 2) throw new Error("offline");
        return execution;
      },
      get: async () => execution, list: () => [], logs: async () => { throw new Error("unused"); }, cancel: async () => execution,
    },
  });
  const tool = tools.find(item => item.name === "run_direct_shell");
  assert.ok(tool);
  const scope = { command: "gh pr list", cwd: ".", target: "instance", account: "user" };
  const done = await tool.execute("first", { ...scope, authorization_id: "one" });
  assert.match(JSON.stringify(done.content), /PR 42/);
  const pending = await tool.execute("second", { ...scope, authorization_id: "two" });
  assert.match(JSON.stringify(pending.details), /approved.*execution_status.*Do not resubmit/);
  assert.equal(submissions, 2);
  assert.equal(waits, 2);
});
