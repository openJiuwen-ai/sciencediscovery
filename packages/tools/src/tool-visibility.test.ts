// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";

import { DEFERRED_TOOL_NAMES, DEFERRED_TOOL_PREFIXES, isDeferredTool, isDeferredToolName } from "./tool-visibility.js";

test("the shared policy defers everyday-on-demand capabilities", () => {
  for (const name of [
    "read_skill", "read_skill_resource", "create_skill",
    "request_sandbox_network", "request_direct_execution", "run_direct_shell",
    "check_runner", "wait_for_runner", "materialize_artifact", "artifact_download",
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
    "environment_list", "environment_install", "timer_create", "execution_logs",
    "paper_extract_pdf", "get_evolve_run", "create_idea_tree", "configure_specialist_x",
  ]) {
    assert.equal(isDeferredToolName(name), true, name);
  }
});

test("core execution and file tools stay on the first turn", () => {
  for (const name of [
    "run_shell", "read_file", "write_file", "list_files", "list_artifacts",
    "read_artifact", "declare_artifact", "update_plan",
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
