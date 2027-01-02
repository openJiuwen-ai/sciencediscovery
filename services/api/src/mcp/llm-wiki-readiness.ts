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
 * (SCIENCE_AGENT_LLM_WIKI_URL unset), a service that does not answer at all
 * (the bridge's typed `unreachable` failure) is reported as `waiting` ("start
 * the local service") rather than `misconfigured`: there is nothing for the
 * reader to fix in a setting, only a service to start. An answering service
 * that rejects the probe stays `unavailable` with its reason, as does any
 * failure when an origin is configured.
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

/** The facts of the structured failure envelope a bridge attaches to an error. */
interface FailureFacts {
  failureKind?: string;
  kind?: string;
  statusCode?: number;
}

function failureFacts(value: unknown): FailureFacts {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as { failureKind?: unknown; kind?: unknown; ok?: unknown; statusCode?: unknown };
  if (record.ok !== false) return {};
  return {
    ...(typeof record.failureKind === "string" ? { failureKind: record.failureKind } : {}),
    ...(typeof record.kind === "string" ? { kind: record.kind } : {}),
    ...(typeof record.statusCode === "number" && Number.isInteger(record.statusCode) ? { statusCode: record.statusCode } : {}),
  };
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
          failure: failureFacts(response.structuredContent),
        });
      }
      await source.normalizeResult({ source: source.manifest, tool, retrievedAt: new Date().toISOString() }, {
        content: response.content, isError: response.isError,
        ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent } : {}),
      });
      return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failure = (error as { failure?: FailureFacts }).failure ?? {};
      const statusCode = failure.statusCode;
      const reason = /\b(401|403)\b/.test(message) || statusCode === 401 || statusCode === 403
        ? "authentication failed"
        : /timeout|timed out|deadline/i.test(message) || failure.failureKind === "timeout"
          ? "timed out"
          : /Invalid LLM Wiki|must contain pages|JSON/i.test(message) ? "invalid search response"
            : statusCode !== undefined ? `HTTP ${statusCode}` : "request failed";
      // With no origin configured the probe targets the local default. Only a
      // service that does not answer there at all waits to be started; an
      // answering service that rejects the probe (a bad reply, an HTTP error)
      // is an upstream failure with its reason, not "start the service".
      // Only a transport failure (nothing answered at the local origin) waits.
      // An HTTP failure that happens to carry failureKind "unreachable" (an
      // endpoint-scoped 406 from an answering service or proxy) is an upstream
      // error with its HTTP reason, not "start the service".
      if (!configured && failure.failureKind === "unreachable" && failure.kind !== "http" && failure.statusCode === undefined) {
        return { status: "waiting" };
      }
      return { error: `LLM Wiki upstream check failed: ${reason}`, status: "unavailable" };
    }
  };
}
