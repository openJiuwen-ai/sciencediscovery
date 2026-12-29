// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { DEFERRED_TOOL_NAMES, DEFERRED_TOOL_PREFIXES, isDeferredTool, isDeferredToolName, toolDeferral } from "./tool-visibility.js";

test("an Agent keeps the tools it names on its first turn while the shared policy stays as it is", () => {
  const report = toolDeferral(new Set(["query_graph", "declare_evidence", "declare_claim"]));
  for (const name of ["query_graph", "declare_evidence", "declare_claim"]) {
    assert.equal(report(name), false, `${name} is offered to this Agent on its first turn`);
    // Every other Agent still discovers it: the shared policy is not edited per Agent.
    assert.equal(isDeferredToolName(name), true, name);
    assert.equal(DEFERRED_TOOL_NAMES.has(name), true, name);
    assert.equal(toolDeferral()(name), true, `an Agent without a list defers ${name}`);
    assert.equal(toolDeferral(new Set())(name), true, `an empty list defers ${name}`);
  }
  // Only the listed tools move; the rest of this Agent's catalog stays behind discovery.
  for (const name of ["review_checkpoint", "trace_provenance", "read_skill", "timer_create", "environment_list"]) {
    assert.equal(report(name), true, name);
  }
  // Listing a name the policy keeps eager changes nothing.
  assert.equal(report("list_artifacts"), false);
});

test("the shared policy defers everyday-on-demand capabilities", () => {
  for (const name of [
    "read_skill", "read_skill_resource", "create_skill",
    "request_sandbox_network", "request_directory_access", "request_direct_execution", "run_direct_shell",
    "check_runner", "wait_for_runner", "declare_artifact", "edit_file", "read_project_artifact", "read_artifact",
    "update_plan", "configuration", "materialize_artifact", "artifact_download",
    "workspace_transfer", "subagent_files", "get_file_provenance", "query_graph", "declare_claim",
    "declare_claims_batch",
    "declare_evidence", "review_checkpoint", "trace_provenance",
    "sync_remote_workspace", "run_npu_job", "mcp_readiness", "mcp_recovered_call",
  ]) {
    assert.equal(isDeferredToolName(name), true, name);
  }
});

test("a tool the system prompt names by name is never deferred", () => {
  // The prompt tells the model to "use the platform task tool" and to reach for
  // read_tool_output on a tool-output ref. Hiding either one makes the model
  // call a name it was never offered, pay a rejection, then retry — the schema
  // it saves costs more than the round trip.
  for (const name of ["task", "read_tool_output"]) {
    assert.equal(DEFERRED_TOOL_NAMES.has(name), false, name);
    assert.equal(isDeferredToolName(name), false, name);
  }
});

test("the shared policy defers whole tool families", () => {
  for (const name of [
    "environment_list", "environment_install", "timer_create", "schedule_create", "execution_logs",
    "paper_extract_pdf", "get_evolve_run", "create_idea_tree", "configure_specialist_x",
  ]) {
    assert.equal(isDeferredToolName(name), true, name);
  }
});

test("core execution and file tools stay on the first turn", () => {
  for (const name of [
    "run_shell", "read_file", "write_file", "list_files", "list_artifacts",
  ]) {
    assert.equal(isDeferredToolName(name), false, name);
  }
});

test("a tool's own deferred flag still hides it, including session-mounted MCP tools", () => {
  assert.equal(isDeferredTool({ name: "create_skill", deferred: true }), true);
  assert.equal(isDeferredTool({ name: "mcp__biomed__search", deferred: true }), true);
  assert.equal(isDeferredTool({ name: "mcp__biomed__search" }), false);
  assert.equal(isDeferredTool({ name: "brand_new_helper" }), false);
});

test("every listed name and prefix is honoured by the predicate", () => {
  for (const name of DEFERRED_TOOL_NAMES) assert.equal(isDeferredToolName(name), true, name);
  for (const prefix of DEFERRED_TOOL_PREFIXES) assert.equal(isDeferredToolName(`${prefix}x`), true, prefix);
});
