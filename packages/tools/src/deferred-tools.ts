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
 * Deferred-tool discovery for the Node-native loop.
 *
 * Tools flagged `deferred` (large-schema MCP tools) are withheld from model
 * binding until discovered: the model sees their names in
 * `<available-deferred-tools>`, fetches full schemas via the synthetic
 * `tool_search` tool (which promotes them for the rest of the run), and
 * operator routing hints can auto-promote keyword-matched tools up front.
 * Calls to a still-hidden tool are rejected with a retryable error result.
 */

import { createHash } from "node:crypto";

import type { AgentTool } from "./types.js";
import type { ToolSpec } from "./registry.js";

export const TOOL_SEARCH_NAME = "tool_search";
const MAX_RESULTS = 5;
const AUTO_PROMOTE_TOP_K = 3;

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function compileQueryRegex(pattern: string): RegExp {
  // Queries come from the model: an invalid regex degrades to a literal match.
  try {
    return new RegExp(pattern, "i");
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
}

function isRegexQuery(query: string): boolean {
  return /[.*+?^${}()|[\]\\]/u.test(query);
}

function keywordTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/u).filter(Boolean))];
}

function queryScore(query: string, tool: ToolSpec): number {
  // Keep existing regex queries, including malformed-pattern literal fallback.
  // Plain multiword queries are keywords, not a contiguous regular expression.
  if (isRegexQuery(query)) {
    const regex = compileQueryRegex(query);
    return regex.test(tool.name) ? 2 : regex.test(`${tool.name} ${tool.description}`) ? 1 : 0;
  }
  const terms = keywordTerms(query);
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let matched = 0;
  let nameMatches = 0;
  for (const term of terms) {
    if (name.includes(term)) { matched++; nameMatches++; }
    else if (description.includes(term)) matched++;
  }
  // Coverage outranks a single name hit; name hits break coverage ties.
  return matched * (terms.length + 1) + nameMatches;
}

function openAiFunctionSchema(tool: ToolSpec): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

export class DeferredToolCatalog {
  readonly names: ReadonlySet<string>;
  readonly hash: string;

  constructor(readonly tools: readonly ToolSpec[]) {
    this.names = new Set(tools.map((tool) => tool.name));
    const canonical = [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => ({ name: tool.name, schema: openAiFunctionSchema(tool) }));
    this.hash = createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
  }

  search(rawQuery: string): ToolSpec[] {
    const query = rawQuery.trim();
    if (!query) return [];

    if (query.startsWith("select:")) {
      // No cap: explicit selection must not silently drop requested schemas.
      const wanted = new Set(query.slice(7).split(",").map((name) => name.trim()));
      return this.tools.filter((tool) => wanted.has(tool.name));
    }

    if (query.startsWith("+")) {
      const parts = query.slice(1).split(/\s+/).filter(Boolean);
      if (!parts.length) return [];
      const required = (parts[0] ?? "").toLowerCase();
      const rest = parts.slice(1).join(" ");
      const candidates = this.tools.filter((tool) => tool.name.toLowerCase().includes(required));
      if (rest) {
        candidates.sort((a, b) => queryScore(rest, b) - queryScore(rest, a));
      }
      return candidates.slice(0, MAX_RESULTS);
    }

    const scored: Array<{ score: number; tool: ToolSpec }> = [];
    for (const tool of this.tools) {
      const score = queryScore(query, tool);
      if (score > 0) scored.push({ score, tool });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, MAX_RESULTS).map((entry) => entry.tool);
  }
}

export interface DeferredToolState {
  catalog: DeferredToolCatalog;
  promoted: Set<string>;
}

export function buildDeferredToolState(tools: Iterable<AgentTool>): DeferredToolState | undefined {
  const deferred = [...tools].filter((tool) => tool.deferred);
  if (!deferred.length) return undefined;
  return { catalog: new DeferredToolCatalog(deferred), promoted: new Set() };
}

export function hiddenDeferredNames(state: DeferredToolState | undefined): Set<string> {
  if (!state) return new Set();
  return new Set([...state.catalog.names].filter((name) => !state.promoted.has(name)));
}

export interface ToolSearchRunResult {
  content: string;
  details: {
    catalogHash: string;
    matchedToolNames: string[];
    ok: true;
    /** Names newly exposed by this call, excluding schema reloads. */
    promotedToolNames: string[];
    query: string;
    alreadyVisibleToolNames?: string[];
    unmatchedQueryTerms?: string[];
    recovery?: { code: "NO_DEFERRED_TOOL_MATCH" | "NO_NEW_DEFERRED_TOOLS"; guidance: string };
  };
}

/** Discover new schemas; explicit selection can also reload already visible ones. */
export function runToolSearchDetailed(state: DeferredToolState, query: string): ToolSearchRunResult {
  const matched = state.catalog.search(query);
  const alreadyVisibleToolNames = matched.filter(tool => state.promoted.has(tool.name)).map(tool => tool.name);
  const discovered = matched.filter(tool => !state.promoted.has(tool.name));
  const promotedToolNames = discovered.map(tool => tool.name);
  const explicit = query.trim().startsWith("select:");
  const returned = explicit ? matched : discovered;
  const unmatchedQueryTerms = explicit || query.trim().startsWith("+") || isRegexQuery(query) ? []
    : keywordTerms(query).filter(term => !matched.some(tool => `${tool.name} ${tool.description}`.toLowerCase().includes(term)));
  for (const tool of matched) state.promoted.add(tool.name);
  const guidance =
    "This searches only the current run's allowed deferred tools; already visible tools do not need discovery. "
    + "Check <available-deferred-tools> and use select:<exact listed name> if a relevant tool exists. "
    + "If none is listed, do not keep broadening or rephrasing searches for the same missing integration. "
    + "Use an already visible, permitted alternative when it satisfies the task's source requirements; otherwise explain the capability gap. "
    + "Tool discovery cannot repair provider authentication, rate limits or network failures, and never authorizes changing configuration or bypassing permissions.";
  let recovery: ToolSearchRunResult["details"]["recovery"];
  if (!matched.length) recovery = { code: "NO_DEFERRED_TOOL_MATCH", guidance };
  else if (!returned.length) recovery = {
    code: "NO_NEW_DEFERRED_TOOLS",
    guidance: "All lexical matches are already visible; no new tool was discovered. "
      + (unmatchedQueryTerms.length ? `Terms absent from the matched names/descriptions: ${unmatchedQueryTerms.join(", ")}. ` : "")
      + "A generic keyword match does not establish the requested source or integration is available. "
      + "Do not repeat broad searches that only return these tools. Use select:<exact tool name> if you need to reload a known schema. "
      + guidance,
  };
  return {
    content: returned.length
      ? JSON.stringify(returned.map(openAiFunctionSchema), null, 2)
      : `${matched.length ? "No new deferred tools found" : "No tools found"} matching: ${query}\n`
        + (alreadyVisibleToolNames.length ? `Already visible matches: ${alreadyVisibleToolNames.join(", ")}.\n` : "")
        + recovery?.guidance,
    details: {
      catalogHash: state.catalog.hash,
      matchedToolNames: matched.map(tool => tool.name),
      ok: true,
      promotedToolNames,
      query,
      ...(alreadyVisibleToolNames.length ? { alreadyVisibleToolNames } : {}),
      ...(unmatchedQueryTerms.length ? { unmatchedQueryTerms } : {}),
      ...(recovery ? { recovery } : {}),
    },
  };
}

export function runToolSearch(state: DeferredToolState, query: string): string {
  return runToolSearchDetailed(state, query).content;
}

export function blockedDeferredToolResult(name: string): string {
  return `Error: Tool '${name}' is deferred and has not been promoted yet. Call tool_search first to expose and promote this tool's schema, then retry.`;
}

/** Auto-promote operator-hinted tools whose keywords match the user request. */
export function autoPromoteFromRouting(state: DeferredToolState | undefined, tools: Iterable<AgentTool>, userText: string): string[] {
  if (!state || !userText) return [];
  const haystack = userText.toLowerCase();
  const matched: Array<{ name: string; priority: number }> = [];
  for (const tool of tools) {
    if (!state.catalog.names.has(tool.name)) continue;
    const routing = tool.routing;
    if (!routing || routing.mode !== "prefer" || !routing.keywords.length) continue;
    if (routing.keywords.some((keyword) => keyword && haystack.includes(keyword.toLowerCase()))) {
      matched.push({ name: tool.name, priority: routing.priority });
    }
  }
  matched.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
  const promoted = matched.slice(0, AUTO_PROMOTE_TOP_K).map((entry) => entry.name);
  for (const name of promoted) state.promoted.add(name);
  return promoted;
}

export const TOOL_SEARCH_SPEC = {
  description: [
    "Fetches full schema definitions for deferred tools so they can be called.",
    "Deferred tools appear by name in <available-deferred-tools> in the system prompt.",
    "Until fetched, only the name is known. This tool matches a query against the",
    "deferred tools and returns the matched tools complete schemas; once returned,",
    "a tool becomes callable.",
    "Use exact names from <available-deferred-tools> when known. Tools already visible do not need discovery.",
    "Query forms:",
    '  - "select:Read,Edit" -- fetch these exact tools by name',
    '  - "notebook jupyter" -- match either keyword in names/descriptions; rank by keyword coverage, return up to 5 tools',
    '  - "+slack send" -- require "slack" in the name, rank by remaining terms',
    'Regex patterns such as "paper.*search" remain supported; ordinary words are literal keywords.',
    "Keyword, prefix and regex searches return newly discovered schemas only; if all matches are already visible, the result reports no new capability. Use select:<exact tool name> to reload known schemas.",
    "Matches are lexical candidates, not proof of capability. Inspect descriptions; do not start a research workflow or repair configuration merely because it matched generic search words.",
    "After no match, inspect the listed names and select a relevant exact name rather than repeatedly guessing integration names.",
    "A schema search cannot fix an execution failure: inspect its cause. For authentication, rate-limit or network errors, use the tool's recovery guidance; do not repeat unchanged failures or search for unlisted replacement integrations.",
    "Use permitted alternatives only when they meet the task's requirements; otherwise report the blocker. Discovery never grants permission.",
  ].join("\n"),
  name: TOOL_SEARCH_NAME,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, description: "Tool name or keyword query. Use select:tool_a,tool_b for exact names." },
    },
    required: ["query"],
  },
} as const;

export function deferredToolsPromptSection(state: DeferredToolState | undefined): string {
  const hidden = hiddenDeferredNames(state);
  if (!hidden.size) return "";
  const names = [...hidden].sort().map((name) => escapeHtml(name)).join("\n");
  return `<available-deferred-tools>\n${names}\n</available-deferred-tools>`;
}

function formatKeywordList(keywords: string[]): string {
  if (keywords.length === 1) return keywords[0] ?? "";
  return `${keywords.slice(0, -1).join(", ")}, or ${keywords[keywords.length - 1] ?? ""}`;
}

export function routingHintsPromptSection(tools: Iterable<AgentTool>, deferredNames: ReadonlySet<string>): string {
  const hints: Array<{ keywords: string[]; name: string; priority: number }> = [];
  for (const tool of tools) {
    const routing = tool.routing;
    if (!routing || routing.mode !== "prefer" || !routing.keywords.length) continue;
    hints.push({
      keywords: routing.keywords.map((keyword) => escapeHtml(String(keyword))),
      name: tool.name,
      priority: routing.priority,
    });
  }
  if (!hints.length) return "";
  hints.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
  const lines = ["<mcp_routing_hints>"];
  for (const hint of hints) {
    const escapedName = escapeHtml(hint.name);
    lines.push(`When the user's request involves ${formatKeywordList(hint.keywords)}:`);
    lines.push(hint.name && deferredNames.has(hint.name)
      ? `  use \`tool_search\` to fetch \`${escapedName}\`, then prefer that MCP tool.`
      : `  prefer the \`${escapedName}\` tool.`);
  }
  lines.push("</mcp_routing_hints>");
  return lines.join("\n");
}
