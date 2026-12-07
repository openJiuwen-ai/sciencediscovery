// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Hyperbot host-catalog visibility for ScienceDiscovery tools.
 *
 * `catalogSpecs()` submits every available tool. Tools marked here (or already
 * `deferred` for the Node-native loop) get `discover: true` and stay behind
 * Hyperbot's tool_search. Everything else omits `discover`, so Hyperbot marks
 * them discovery:"eager" and keeps them on the first turn.
 *
 * New tools default to eager unless listed here or flagged `deferred: true`.
 */
export const HYPERBOT_CATALOG_DEFERRED_TOOLS = new Set<string>([
  // Rare / large schemas
  "run_npu_job",
  "paper_extract_pdf",
  "propose_skill_library_update",
  "publish_skill_library_update",
  // Provenance and research-graph extras
  "get_file_provenance",
  "query_graph",
  "declare_evidence",
  "declare_claim",
  "review_checkpoint",
  "trace_provenance",
  // Environment setup / mutation (list stays eager for runner selection)
  "environment_setup",
  "environment_create",
  "environment_delete",
  "environment_install",
  "environment_uninstall",
  // Timers and remote workspace transfer
  "timer_create",
  "timer_list",
  "timer_cancel",
  "workspace_transfer",
  "sync_remote_workspace",
  // MCP recovery helpers (mounted mcp__* tools stay eager; see isHyperbotCatalogDeferred)
  "mcp_readiness",
  "mcp_recovered_call",
]);

export function isHyperbotCatalogDeferred(tool: { deferred?: boolean; name: string }): boolean {
  // Session-mounted MCP tools (mcp__*) stay first-turn visible: the user enabled
  // them as capabilities, and governed download / connector journeys need them
  // offered without a prior tool_search. create_skill and other deferred:true
  // non-MCP tools still hide behind tool_search, as do HYPERBOT_CATALOG_DEFERRED_TOOLS.
  if (HYPERBOT_CATALOG_DEFERRED_TOOLS.has(tool.name)) return true;
  if (tool.name.startsWith("mcp__")) return false;
  return tool.deferred === true;
}
