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

import { blockedWebContentReason } from "@sciencediscovery/data-source";
import type { WebKeyProvider, WebSettings } from "@sciencediscovery/schema";

import type { JiuwenSwarmAgentConfig } from "./jiuwenswarm-agent.js";

/**
 * The web settings as JiuwenSwarm's own configuration, for `config.set`.
 *
 * With the JiuwenSwarm backend web search is JiuwenSwarm's, so the settings page is where its search is
 * configured: its two free engines (DuckDuckGo, Bing) and the keys of its paid search (Jina, Bocha, Serper,
 * Perplexity), plus opt-in DeepSeek search/fetch. A key that is not saved is sent empty, which clears it there. Nothing else in the web settings
 * has a JiuwenSwarm counterpart except the DeepSeek enable/selection fields below.
 */
export function jiuwenSwarmWebConfig(settings: WebSettings, key: (provider: WebKeyProvider) => string | undefined): Record<string, string> {
  return {
    free_search_ddg_enabled: String(settings.freeSearchEngines.duckduckgo === true),
    free_search_bing_enabled: String(settings.freeSearchEngines.bing === true),
    deepseek_api_key: settings.deepseekEnabled ? key("deepseek")?.trim() ?? "" : "",
    deepseek_search_enabled: String(settings.deepseekEnabled === true && settings.paidSearchProviders.includes("deepseek")),
    deepseek_fetch_enabled: String(settings.deepseekEnabled === true && settings.fetchProvider === "deepseek"),
    jina_api_key: key("jina") ?? "",
    bocha_api_key: key("bocha") ?? "",
    serper_api_key: key("serper") ?? "",
    perplexity_api_key: key("perplexity") ?? "",
  };
}

/** Send the web settings to JiuwenSwarm through the adapter. Never throws: a failure is logged and returned. */
export async function syncWebSettingsToJiuwenSwarm(
  config: Pick<JiuwenSwarmAgentConfig, "adapterToken" | "adapterUrl" | "fetch">,
  settings: WebSettings,
  key: (provider: WebKeyProvider) => string | undefined,
  signal?: AbortSignal,
): Promise<{ ok: boolean; error?: string }> {
  // The adapter has received provider keys and can echo them in any failure.
  // Only application-owned diagnostics may cross into logs or public results.
  const failed = (message: string) => {
    console.warn(`[jiuwenswarm] could not apply the web settings to JiuwenSwarm: ${message}`);
    return { ok: false as const, error: message };
  };
  try {
    const response = await (config.fetch ?? fetch)(`${config.adapterUrl}/agent/jiuwenswarm-config`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.adapterToken ? { authorization: `Bearer ${config.adapterToken}` } : {}),
      },
      body: JSON.stringify({ values: jiuwenSwarmWebConfig(settings, key) }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return failed(`HTTP ${response.status}`);
    }
    return { ok: true };
  } catch {
    if (signal?.aborted) return { ok: false };
    return failed("Web settings synchronization failed");
  }
}

export type JiuwenSwarmWebResult =
  | { kind: "search"; toolName: string; rows: Array<{ url: string; title?: string; snippet?: string }> }
  | { kind: "fetch"; toolName: string; url: string; content: string };

/**
 * What JiuwenSwarm's own web tools returned, as a result to record in the memory graph like ours.
 *
 * `free_search` lists hits as "N. title / URL: ... / Snippet: ..."; `paid_search` gives an answer and then its
 * sources under "URLs:"; `fetch_webpage` returns the page, whose address is in the call's arguments. A failed
 * call ("[ERROR]: ...") or an empty one records nothing.
 */
export function jiuwenSwarmWebResult(toolName: string, args: Record<string, unknown>, output: string): JiuwenSwarmWebResult | undefined {
  const text = output.trim();
  if (!text || text.startsWith("[ERROR]")) return undefined;
  if (toolName === "free_search") {
    const rows: Array<{ url: string; title?: string; snippet?: string }> = [];
    let current: { url: string; title?: string; snippet?: string } | undefined;
    let title: string | undefined;
    for (const line of text.split("\n")) {
      const heading = line.match(/^\d+\.\s+(.*)$/);
      const url = line.match(/^\s+URL:\s*(\S+)/);
      const snippet = line.match(/^\s+Snippet:\s*(.*)$/);
      if (heading) { title = heading[1]!.trim(); current = undefined; }
      else if (url) { current = { url: url[1]!, ...(title ? { title } : {}) }; rows.push(current); }
      else if (snippet && current) current.snippet = snippet[1]!.trim();
    }
    return rows.length ? { kind: "search", toolName, rows } : undefined;
  }
  if (toolName === "paid_search") {
    const at = text.indexOf("URLs:");
    const urls = at < 0 ? [] : [...text.slice(at).matchAll(/^\d+\.\s+(\S+)/gm)].map((match) => match[1]!);
    return urls.length ? { kind: "search", toolName, rows: urls.map((url) => ({ url })) } : undefined;
  }
  if (toolName === "fetch_webpage") {
    if (blockedWebContentReason(output)) return undefined;
    const url = typeof args.url === "string" ? args.url : undefined;
    return url ? { kind: "fetch", toolName, url, content: output } : undefined;
  }
  return undefined;
}
