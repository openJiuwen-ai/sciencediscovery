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
 * Readiness of the LLM Wiki source.
 *
 * The connector talks to an LLM Wiki HTTP service — by default one the reader
 * runs on this machine at http://127.0.0.1:8100. When no origin is configured
 * (SCIENCE_AGENT_LLM_WIKI_URL unset), a service that is not answering is
 * reported as `waiting` ("start the local service") rather than `misconfigured`:
 * there is nothing for the reader to fix in a setting, only a service to start.
 * Once it answers, the probe returns no override and the source is `ready`.
 */

import type { McpTransportClient, SourceReadinessOverride } from "@sciencediscovery/data-source";
import type { McpSourceAdapter, ResolvedProxy } from "@sciencediscovery/schema";

/** Origin the bundled bridge also falls back to when the variable is empty. */
export const LOCAL_LLM_WIKI_ORIGIN = "http://127.0.0.1:8100";

export interface LlmWikiReadinessOptions {
  /** The registered llm-wiki source. */
  source: () => McpSourceAdapter;
  gateway: McpTransportClient;
  /** The proxy route resolved for the llm-wiki MCP server. */
  proxy: () => ResolvedProxy | undefined;
}

/** The failure kind of the structured envelope a bridge attaches to an error. */
function failureKind(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { failureKind?: unknown; ok?: unknown };
  return record.ok === false && typeof record.failureKind === "string" ? record.failureKind : undefined;
}

export function createLlmWikiReadiness(
  options: LlmWikiReadinessOptions,
): (sourceId: string) => Promise<SourceReadinessOverride | undefined> {
  return async (sourceId) => {
    if (sourceId !== "llm-wiki") return undefined;
    const configured = Boolean(process.env.SCIENCE_AGENT_LLM_WIKI_URL?.trim());
    try {
      const source = options.source();
      const tool = source.manifest.tools.search!;
      const proxy = options.proxy();
      const response = await options.gateway.invoke({
        arguments: { query: "health", limit: 1 },
        context: { projectId: "", sessionId: "", toolCallId: "readiness", turnId: "readiness" },
        execution: { maxResponseBytes: 2_000_000, retryPolicy: { ...tool.retryPolicy, maxAttempts: 1 }, timeoutMs: 5000 },
        ...(proxy ? { proxy } : {}),
        requestId: "llm-wiki-readiness", serverId: "llm-wiki", toolName: "search",
      });
      if (response.isError) {
        const text = response.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .filter(Boolean)
          .join("\n");
        throw Object.assign(new Error(text || "upstream request failed"), {
          upstreamKind: failureKind(response.structuredContent),
        });
      }
      await source.normalizeResult({ source: source.manifest, tool, retrievedAt: new Date().toISOString() }, {
        content: response.content, isError: response.isError,
        ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent } : {}),
      });
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const kind = (error as { upstreamKind?: string }).upstreamKind;
      const reason = /\b(401|403)\b/.test(message) ? "authentication failed"
        : /timeout|timed out|deadline/i.test(message) || kind === "timeout" ? "timed out"
          : /Invalid LLM Wiki|must contain pages|JSON/i.test(message) ? "invalid search response" : "request failed";
      // Nothing is configured, so the probe targets the bundled local default.
      // A service that is not answering there waits to be started; only an
      // answering service that rejects the probe (authentication, malformed
      // reply) is an upstream failure.
      if (!configured && reason !== "authentication failed" && reason !== "invalid search response") {
        return { status: "waiting" };
      }
      return { error: `LLM Wiki upstream check failed: ${reason}`, status: "unavailable" };
    }
  };
}
