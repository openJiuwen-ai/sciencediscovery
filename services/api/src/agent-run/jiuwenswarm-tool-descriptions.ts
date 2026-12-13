// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { WireToolSpec } from "@sciencediscovery/model";

const GOAL_TOOLS = new Set([
  "free_search", "fetch_webpage", "skill_tool", "todo_create", "todo_modify", "todo_list", "todo_get",
  "memory_search", "memory_get", "write_memory", "edit_memory", "read_memory",
]);

const DESCRIPTIONS: Record<string, string> = {
  todo_create: "Replace the session task list. Use unique semantic task IDs, never UUIDs. First task becomes in_progress; others pending; at most one in_progress. Tasks must be concrete. Use todo_modify to append. Set selected_model_id only when available model information exists; then specify the model for each task.",
  todo_modify: "Modify tasks by semantic ID. update: todos with id and changed fields only; id is immutable. cancel/delete: ids. append: todos. insert_after/insert_before: todo_data with target_id and items; target must be pending for insert_before, pending or in_progress for insert_after. Batch simultaneous structure changes; update progress as it happens, never mark multiple pending tasks completed. At most one in_progress. Leave empty selected_model_id unchanged; when a nonempty model performs poorly, select a more capable available model and reset pending. Use todo_create to replace the whole list.",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copy only changed schema nodes; keep constraints and malformed or unknown fields intact. */
function describeAt(schema: unknown, path: readonly string[], description: string): unknown {
  if (!isRecord(schema)) return schema;
  const [key, ...rest] = path;
  if (key === undefined) {
    return typeof schema.description === "string" ? { ...schema, description } : schema;
  }
  if (!Object.hasOwn(schema, key)) return schema;
  const child = describeAt(schema[key], rest, description);
  return child === schema[key] ? schema : { ...schema, [key]: child };
}

/** Provider-facing SDK descriptions only; execution schemas stay owned by the SDK. */
export function compactNativeTool(tool: WireToolSpec): WireToolSpec {
  let parameters = tool.parameters;
  if (GOAL_TOOLS.has(tool.name)) {
    parameters = describeAt(parameters, ["properties", "call_goal"],
      "Brief Chinese call objective for UI display only; not just a tool name or bare URL.");
  }
  const itemPaths = tool.name === "todo_create" ? [["properties", "tasks", "items"]]
    : tool.name === "todo_modify" ? [["properties", "todos", "items"], ["properties", "todo_data", "properties", "items", "items"]] : [];
  for (const path of itemPaths) {
    parameters = describeAt(parameters, [...path, "properties", "id"], "Session-unique semantic task ID; never a UUID.");
    parameters = describeAt(parameters, [...path, "properties", "selected_model_id"], "Available model ID for this task; omit if no model information exists.");
  }
  if (tool.name === "todo_create") {
    parameters = describeAt(parameters, ["properties", "tasks"], "Tasks to replace the whole list; required fields are defined per item.");
  } else if (tool.name === "todo_modify") {
    parameters = describeAt(parameters, ["properties", "todos"], "Tasks for update or append; updates contain id and changed fields only.");
  }
  const description = (Object.hasOwn(DESCRIPTIONS, tool.name) ? DESCRIPTIONS[tool.name] : undefined) ?? tool.description;
  return description === tool.description && parameters === tool.parameters ? tool : { ...tool, description, parameters };
}
