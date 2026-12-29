// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * The product's tool-deferral policy: which tools stay behind discovery.
 *
 * One definition for every executor. `createToolRegistry` applies it through
 * its `deferTool` hook, so the registry's deferred state is the single source
 * of what the model may see: `visibleSpecs()` serves the built-in loop and the
 * JiuwenSwarm model gateway, `catalogSpecs()` serves Hyperbot's host catalog.
 * The executor that runs discovery may differ; what is deferred does not.
 *
 * A tool that flags `deferred: true` on its own definition stays deferred as
 * well. New tools default to eager unless listed or matched by a prefix.
 *
 * A tool the system prompt names explicitly must stay eager. Deferring `task`
 * or `read_tool_output` while the prompt says "use the task tool" teaches the
 * model to call an unoffered name, pay a rejection, and retry — which costs
 * more than the schema bytes it saved. Deferral is for capabilities the model
 * cannot know about on its own.
 *
 * The policy is one for every Agent, but a prompt that names a listed tool is
 * that Agent's own reason to offer it: `toolDeferral` narrows the policy by the
 * tools one Agent is told to use, and leaves the policy itself alone.
 */
export const DEFERRED_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  // Skills stay behind discovery: a run loads the ones it needs, and the rest
  // would only spend first-turn schema bytes.
  "read_skill",
  "read_skill_resource",
  "create_skill",
  // Execution control and consent: discovered when an execution needs them
  "request_sandbox_network",
  "request_directory_access",
  "request_direct_execution",
  "run_direct_shell",
  "check_runner",
  "wait_for_runner",
  // Artifact and workspace transfer helpers
  "declare_artifact",
  "edit_file",
  "read_project_artifact",
  "read_artifact",
  "materialize_artifact",
  "artifact_download",
  "workspace_transfer",
  "subagent_files",
  "get_file_provenance",
  // Planning and configuration extras
  "update_plan",
  "configuration",
  // Provenance and research-graph extras
  "query_graph",
  "declare_evidence",
  "declare_claim",
  "declare_claims_batch",
  "review_checkpoint",
  "trace_provenance",
  // Remote workspace sync, NPU jobs and MCP recovery helpers
  "sync_remote_workspace",
  "run_npu_job",
  "mcp_readiness",
  "mcp_recovered_call",
]);

/** Name families the product defers as a group. */
export const DEFERRED_TOOL_PREFIXES: readonly string[] = [
  "environment_",
  "timer_",
  "schedule_",
  "execution_",
  "paper_",
  "get_evolve_",
  "create_evolve_",
  "stop_evolve_",
  "create_idea_",
  "get_idea_",
  "propose_skill_",
  "publish_skill_",
  "configure_specialist_",
];

/** Whether the policy hides this tool name behind discovery. */
export function isDeferredToolName(name: string): boolean {
  return DEFERRED_TOOL_NAMES.has(name) || DEFERRED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * The `deferTool` hook of one Agent: the shared policy without the tools in
 * `eagerToolNames`, which are offered on that Agent's first turn. The shared
 * lists are not changed, so every other Agent still discovers those tools. A
 * tool that sets `deferred` on its own definition stays deferred.
 */
export function toolDeferral(eagerToolNames?: ReadonlySet<string>): (name: string) => boolean {
  if (!eagerToolNames?.size) return isDeferredToolName;
  return (name) => !eagerToolNames.has(name) && isDeferredToolName(name);
}

/** Whether this tool is deferred: the policy, or the tool's own `deferred` flag. */
export function isDeferredTool(tool: { deferred?: boolean; name: string }): boolean {
  return tool.deferred === true || isDeferredToolName(tool.name);
}
