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

/**
 * Per-run main-Agent limits (#3168): validation at enqueue time, application to
 * the run profile, and the executor-capability refusal.
 *
 * Kept in their own module so the rules can be unit-tested without loading the
 * whole run executor graph.
 */
import { MAX_RUN_MODEL_TURNS } from "@sciencediscovery/schema";
import type { SendMessageRequest } from "@sciencediscovery/schema";

import { ApiStatusError } from "../http/api-status-error.js";

type AgentLimits = NonNullable<SendMessageRequest["agentLimits"]>;

/** Tools that spawning a subagent needs; disabling subagents denies all three. */
export const SUBAGENT_TOOL_NAMES = ["task", "list_specialists", "propose_remote_job"] as const;

/**
 * Validate and normalize the per-run main-Agent limits.
 *
 * Absent means "no limits": a run without them keeps exactly today's behavior.
 * Any supplied field is checked here, at enqueue time, so a malformed request
 * fails with 400 before a run row is written rather than halfway through a run.
 */
export function normalizeAgentLimits(value: unknown): AgentLimits | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ApiStatusError(400, "agentLimits must be an object");
  }
  const input = value as Record<string, unknown>;
  const known = new Set(["maxModelTurns", "allowedToolNames", "disableSubagents", "disableHumanInput"]);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) throw new ApiStatusError(400, `agentLimits.${key} is not supported`);
  }
  const limits: AgentLimits = {};
  if (input.maxModelTurns !== undefined) {
    const turns = input.maxModelTurns;
    if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 1 || turns > MAX_RUN_MODEL_TURNS) {
      throw new ApiStatusError(400, `agentLimits.maxModelTurns must be an integer between 1 and ${MAX_RUN_MODEL_TURNS}`);
    }
    limits.maxModelTurns = turns;
  }
  if (input.allowedToolNames !== undefined) {
    if (!Array.isArray(input.allowedToolNames)) {
      throw new ApiStatusError(400, "agentLimits.allowedToolNames must be an array of tool names");
    }
    const names: string[] = [];
    for (const name of input.allowedToolNames) {
      if (typeof name !== "string" || !name.trim()) {
        throw new ApiStatusError(400, "agentLimits.allowedToolNames entries must be non-empty tool names");
      }
      names.push(name.trim());
    }
    limits.allowedToolNames = [...new Set(names)];
  }
  for (const flag of ["disableSubagents", "disableHumanInput"] as const) {
    if (input[flag] !== undefined) {
      if (typeof input[flag] !== "boolean") {
        throw new ApiStatusError(400, `agentLimits.${flag} must be a boolean`);
      }
      limits[flag] = input[flag] as boolean;
    }
  }
  return Object.keys(limits).length ? limits : undefined;
}

/**
 * Apply a run's frozen `agentLimits` to its main-Agent profile.
 *
 * The profile is also what `createAgentRun` forwards to whichever executor the
 * run picked (`maxModelTurns` + `toolPolicy`), so setting it here reaches the
 * native loop, JiuwenSwarm's gateway and Hyperbot's gateway the same way. The
 * capability check (rejecting an executor that cannot honor a requested limit)
 * runs earlier, when the run is created.
 */
export function applyRunAgentLimits(
  profile: { budget: { maxModelTurns?: number }; toolPolicy: { allowedToolNames?: string[]; deniedToolNames: string[] } },
  limits: AgentLimits | undefined,
): void {
  if (!limits) return;
  if (limits.maxModelTurns !== undefined) profile.budget.maxModelTurns = limits.maxModelTurns;
  if (limits.allowedToolNames !== undefined) {
    // A run's own allowlist replaces (not intersects) the specialist set: a
    // caller asking for "only web_search" means exactly that.
    profile.toolPolicy.allowedToolNames = [...limits.allowedToolNames];
  }
  if (limits.disableSubagents) {
    profile.toolPolicy.deniedToolNames = [...new Set([...profile.toolPolicy.deniedToolNames, ...SUBAGENT_TOOL_NAMES])];
  }
}

/**
 * Refuse a request whose executor cannot honor a requested limit.
 *
 * "Reject before starting" is the contract: silently ignoring a turn cap or an
 * allowlist would let a training harness believe it was bounded when it was
 * not. Returns the first unsupported limit, or undefined when the selection
 * can honor everything the caller asked for.
 */
export function unsupportedAgentLimits(
  executorName: "native" | "jiuwenswarm" | "hyperbot",
  limits: AgentLimits | undefined,
  options: { hyperbotFixed?: boolean } = {},
): string | undefined {
  if (!limits) return undefined;
  if (limits.maxModelTurns !== undefined && executorName === "jiuwenswarm") {
    return "agentLimits.maxModelTurns is not supported by the JiuwenSwarm executor; use the native or Hyperbot gateway executor";
  }
  if (limits.allowedToolNames !== undefined && executorName === "hyperbot" && options.hyperbotFixed) {
    return "agentLimits.allowedToolNames is not supported by the Hyperbot fixed route; select the Hyperbot gateway route or the native executor";
  }
  return undefined;
}
