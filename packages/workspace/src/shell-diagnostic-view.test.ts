// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { AgentShellExecution, ShellExecutionResult } from "@sciencediscovery/schema";
import { createWorkspaceTools } from "./workspace.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "arch:amd64", "arch:arm64"] });
const diagnostic = {
  code: "COMMAND_NOT_FOUND" as const, command: "missing_probe",
  instruction: "Inspect check_runner shell.utilities and use an available command or Python equivalent; do not retry the same command unchanged.",
};

for (const entry of ["synchronous", "managed immediate", "managed wait", "status", "status list", "cancel"] as const) {
  test(`Shell diagnostic reaches the model through ${entry} without exposing extra fields`, async () => {
    const result = {
      executionId: "probe", exitCode: 127, stdout: "", stderr: "bash: missing_probe: command not found\n",
      diagnostic: { ...diagnostic, authorization: "diagnostic-secret" },
      environmentVariables: { TOKEN: "environment-secret" },
    } as unknown as ShellExecutionResult;
    const execution = { id: "probe", state: "failed", result } as AgentShellExecution;
    const pending = { ...execution, state: "running", result: undefined } as AgentShellExecution;
    const tools = createWorkspaceTools(process.cwd(), {
      enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
      executeShell: async () => result,
      ...(entry !== "synchronous" ? { shellExecutions: {
        start: async () => entry === "managed wait" ? pending : execution,
        wait: async () => execution, get: async () => execution, list: () => [execution],
        logs: async () => { throw new Error("unused"); }, cancel: async () => execution,
      } } : {}),
    });
    const name = entry.startsWith("status") ? "execution_status" : entry === "cancel" ? "execution_cancel" : "run_shell";
    const params = name === "run_shell" ? { command: "missing_probe", wait_ms: entry === "managed wait" ? 1 : undefined }
      : entry === "status list" ? {} : { execution_id: "probe" };
    const response = await tools.find(tool => tool.name === name)!.execute("call", params);
    const text = response.content[0]!.text;
    const metadata = JSON.parse(text.split("\n")[0]!);
    const view = entry === "status list" ? metadata.executions[0] : metadata;
    assert.deepEqual(view.diagnostic, diagnostic);
    assert.doesNotMatch(JSON.stringify(response), /diagnostic-secret|environment-secret|environmentVariables/);
    if (name === "run_shell") assert.match(text, /bash: missing_probe: command not found/);
    else assert.doesNotMatch(text, /"stdout"|"stderr"/);
  });
}

test("Shell model view projects a neutral sandbox path denial through the same fields", async () => {
  const pathDiagnostic = {
    code: "SANDBOX_PATH_DENIED" as const,
    path: "/Applications",
    instruction: "The sandbox refused access to \"/Applications\" (Operation not permitted); call request_directory_access with the exact absolute path.",
  };
  const result = {
    executionId: "probe", exitCode: 1, stdout: "", stderr: "ls: /Applications: Operation not permitted\n",
    diagnostic: pathDiagnostic,
  } as unknown as ShellExecutionResult;
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => result,
  });
  const response = await tools.find(tool => tool.name === "run_shell")!.execute("call", { command: "ls /Applications" });
  const metadata = JSON.parse(response.content[0]!.text.split("\n")[0]!);
  assert.deepEqual(metadata.diagnostic, pathDiagnostic);
  assert.match(response.content[0]!.text, /ls: \/Applications: Operation not permitted/);
});

test("Shell model view does not invent a diagnostic for an arbitrary exit 127", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => ({ executionId: "probe", exitCode: 127, stdout: "command not found", stderr: "" }) as ShellExecutionResult,
  });
  const response = await tools.find(tool => tool.name === "run_shell")!.execute("call", { command: "exit 127" });
  assert.equal(JSON.parse(response.content[0]!.text.split("\n")[0]!).diagnostic, undefined);
});

test("Shell model view exposes the effective network policy and the none-mode policy diagnostic", async () => {
  // #1593: without the policy and the diagnostic the model only saw curl's
  // resolver wording and called the sandbox block an intermittent DNS outage.
  const instruction =
    "sandbox network access is disabled for this execution, so the DNS-style failure is the sandbox policy blocking outbound access, not a DNS problem. If the command needs network access, call request_sandbox_network with the exact hosts it requires and retry in a new run_shell call with the returned network_authorization_id.";
  const result = {
    executionId: "probe", exitCode: 6, stdout: "", stderr: "curl: (6) Could not resolve host: arxiv.org\n",
    networkPolicy: "none",
    diagnostic: { code: "SANDBOX_NETWORK_DISABLED", instruction },
  } as unknown as ShellExecutionResult;
  const execution = { id: "probe", state: "failed", result } as AgentShellExecution;
  for (const entry of ["synchronous", "managed"] as const) {
    const tools = createWorkspaceTools(process.cwd(), {
      enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
      executeShell: async () => result,
      ...(entry === "managed" ? { shellExecutions: {
        start: async () => execution, wait: async () => execution, get: async () => execution, list: () => [execution],
        logs: async () => { throw new Error("unused"); }, cancel: async () => execution,
      } } : {}),
    });
    const response = await tools.find(tool => tool.name === "run_shell")!.execute("call", { command: "curl https://arxiv.org" });
    const metadata = JSON.parse(response.content[0]!.text.split("\n")[0]!) as Record<string, unknown>;
    assert.equal(metadata.networkPolicy, "none", entry);
    assert.deepEqual(metadata.diagnostic, { code: "SANDBOX_NETWORK_DISABLED", instruction }, entry);
    // The host list stays absent: none mode has no gateway observation.
    assert.equal("networkDeniedHosts" in metadata, false, entry);
    assert.match(response.content[0]!.text, /curl: \(6\) Could not resolve host/, "stderr remains the source evidence");
    // The audit copy carries the same policy and diagnostic without extra internals.
    assert.equal((response.details as Record<string, unknown>).networkPolicy, "none", entry);
  }
});

test("Shell model view omits networkPolicy for a legacy result that does not carry one", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => ({ executionId: "probe", exitCode: 0, stdout: "ok", stderr: "" }) as ShellExecutionResult,
  });
  const response = await tools.find(tool => tool.name === "run_shell")!.execute("call", { command: "true" });
  const metadata = JSON.parse(response.content[0]!.text.split("\n")[0]!) as Record<string, unknown>;
  assert.equal("networkPolicy" in metadata, false);
});

test("Shell model view surfaces networkPolicyDowngraded when the runner adapted the epoch's policy (F31)", async () => {
  // F31: the AppContainer has no egress broker, so the runner downgrades a
  // non-none policy snapshot to none instead of failing closed. The model
  // needs the flag to tell a user-granted `none` apart from a runner-adapted
  // one — the run's output is trustworthy, its network assumptions are not.
  const result = {
    executionId: "probe", exitCode: 0, stdout: "offline result", stderr: "",
    networkPolicy: "none", networkPolicyDowngraded: true,
  } as unknown as ShellExecutionResult;
  const execution = { id: "probe", state: "completed", outcome: "succeeded", result } as AgentShellExecution;
  for (const entry of ["synchronous", "managed"] as const) {
    const tools = createWorkspaceTools(process.cwd(), {
      enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
      executeShell: async () => result,
      ...(entry === "managed" ? { shellExecutions: {
        start: async () => execution, wait: async () => execution, get: async () => execution, list: () => [execution],
        logs: async () => { throw new Error("unused"); }, cancel: async () => execution,
      } } : {}),
    });
    const response = await tools.find(tool => tool.name === "run_shell")!.execute("call", { command: "offline work" });
    const metadata = JSON.parse(response.content[0]!.text.split("\n")[0]!) as Record<string, unknown>;
    assert.equal(metadata.networkPolicy, "none", entry);
    assert.equal(metadata.networkPolicyDowngraded, true, `${entry}: the downgrade flag must reach the model`);
  }
});

test("Shell model view omits networkPolicyDowngraded when nothing was downgraded (F31)", async () => {
  const tools = createWorkspaceTools(process.cwd(), {
    enabledConnectorIds: [], executePython: async () => { throw new Error("unused"); },
    executeShell: async () => ({
      executionId: "probe", exitCode: 0, stdout: "ok", stderr: "", networkPolicy: "none",
    }) as ShellExecutionResult,
  });
  const response = await tools.find(tool => tool.name === "run_shell")!.execute("call", { command: "true" });
  const metadata = JSON.parse(response.content[0]!.text.split("\n")[0]!) as Record<string, unknown>;
  assert.equal(metadata.networkPolicy, "none");
  assert.equal("networkPolicyDowngraded" in metadata, false, "a user-granted none must not claim a downgrade");
});
